import type { QueryClient } from "@tanstack/react-query";

import {
  formatChapterDisplayName,
  getChapterDiffBodySection,
  getChapterDiffPreview,
} from "@/features/assistant/lib/chapter-tool-preview";
import type { AgentMessage } from "@/lib/agent.types";
import {
  fetchChapters,
  fetchCharactersByProject,
  fetchNoteTree,
  fetchWorldInfoByProject,
  fetchWorldInfoEntries,
} from "@/lib/api-client";
import type { NoteCategoryItem, NoteListItem } from "@/lib/note.types";

import {
  asNumber,
  asString,
  formatChapterRefLabel,
  formatNoteRefLabel,
  getChapterPayload,
  getCharacterPayload,
  getNotePayload,
  getToolRef,
  getToolResultData,
  getWorldEntryPayload,
  isRecord,
} from "../components/agent/message-blocks/tools/shared/tool-message-utils";

export type ToolJumpEntityKind = "chapter" | "note" | "world_info_entry" | "character";

export interface ToolJumpTarget {
  kind: ToolJumpEntityKind;
  entityId?: string;
  title?: string;
  chapterOrder?: number;
  volumeRef?: { type?: string; value?: string | number };
  scrollToLine: number | null;
}

export interface ResolvedToolJumpTarget {
  kind: ToolJumpEntityKind;
  entityId: string;
  title: string;
  scrollToLine: number | null;
}

function getMetadataRecord(message: AgentMessage): Record<string, unknown> | null {
  const resultData = getToolResultData(message);
  if (isRecord(resultData) && isRecord(resultData.metadata)) {
    return resultData.metadata;
  }
  const toolResult = message.toolResult;
  if (isRecord(toolResult) && isRecord(toolResult.metadata)) {
    return toolResult.metadata;
  }
  return null;
}

function isApprovalPreviewMessage(message: AgentMessage): boolean {
  const resultData = getToolResultData(message);
  if (isRecord(resultData) && resultData.reason === "approval_preview") return true;
  if (isRecord(message.toolResult) && message.toolResult.reason === "approval_preview") return true;
  return false;
}

function getFirstDiffLineNumberFromSections(rawSections: unknown): number | null {
  if (!Array.isArray(rawSections)) return null;
  const contentSection = rawSections.filter(isRecord).find((section) => section.type === "content");
  if (!contentSection || !Array.isArray(contentSection.lines)) return null;

  for (const line of contentSection.lines) {
    if (!isRecord(line)) continue;
    if (line.type !== "added" && line.type !== "removed") continue;
    const afterLine = asNumber(line.after_line_number);
    if (afterLine !== undefined && afterLine >= 1) return afterLine;
    const beforeLine = asNumber(line.before_line_number);
    if (beforeLine !== undefined && beforeLine >= 1) return beforeLine;
  }
  return null;
}

function parseVolumeRef(rawRef: Record<string, unknown> | null) {
  if (!rawRef) return undefined;
  const type = asString(rawRef.type);
  const rawValue = rawRef.value;
  const value =
    typeof rawValue === "number" && Number.isFinite(rawValue) ? rawValue : asString(rawValue);
  if (!type && value === undefined) return undefined;
  return { type, value };
}

export function getToolJumpTarget(message: AgentMessage): ToolJumpTarget | null {
  if (
    message.isStreaming ||
    message.status === "error" ||
    message.status === "running" ||
    message.status === "pending"
  ) {
    return null;
  }
  if (isApprovalPreviewMessage(message)) return null;

  const toolName = message.toolName;
  if (!toolName) return null;
  const metadata = getMetadataRecord(message);

  if (toolName === "read_chapter" || toolName === "write_chapter" || toolName === "edit_chapter") {
    const chapter = getChapterPayload(message);
    const diffPreview = getChapterDiffPreview(message);
    const chapterRef = getToolRef(message, "chapter_ref");
    const volumeRef = parseVolumeRef(getToolRef(message, "volume_ref"));
    const entityId =
      asString(metadata?.chapter_id) ?? diffPreview?.chapter_id ?? chapter.chapter_id ?? chapter.id;

    if (toolName !== "read_chapter" && !entityId) return null;

    const title =
      formatChapterDisplayName({
        order: diffPreview?.order ?? chapter.order,
        title: diffPreview?.chapter_title ?? chapter.title,
        chapterId: entityId,
      }) ?? formatChapterRefLabel(chapterRef);

    if (!entityId && !title && chapter.order === undefined) return null;

    let scrollToLine: number | null = null;
    if (toolName === "edit_chapter") {
      const bodySection = getChapterDiffBodySection(diffPreview);
      const firstChanged = bodySection?.lines.find(
        (line) => line.type === "added" || line.type === "removed",
      );
      const lineNumber =
        firstChanged?.after_line_number ?? firstChanged?.before_line_number ?? null;
      scrollToLine = lineNumber !== null && lineNumber >= 1 ? lineNumber : null;
    }

    return {
      kind: "chapter",
      entityId,
      title,
      chapterOrder: diffPreview?.order ?? chapter.order,
      volumeRef,
      scrollToLine,
    };
  }

  if (toolName === "read_note" || toolName === "write_note" || toolName === "edit_note") {
    const note = getNotePayload(message);
    const noteRef = getToolRef(message, "note_ref");
    const noteDiff = isRecord(metadata?.note_diff) ? metadata.note_diff : null;
    const entityId = asString(noteDiff?.note_id) ?? note.id ?? asString(noteRef?.id);
    if (toolName !== "read_note" && !entityId) return null;

    const title = asString(noteDiff?.note_title) ?? note.title ?? formatNoteRefLabel(noteRef);
    if (!entityId && !title) return null;

    const scrollToLine =
      toolName === "edit_note" ? getFirstDiffLineNumberFromSections(noteDiff?.sections) : null;

    return {
      kind: "note",
      entityId,
      title,
      scrollToLine,
    };
  }

  if (
    toolName === "read_world_entry" ||
    toolName === "create_world_entry" ||
    toolName === "edit_world_entry"
  ) {
    const entry = getWorldEntryPayload(message);
    const worldEntryDiff = isRecord(metadata?.world_entry_diff) ? metadata.world_entry_diff : null;
    const entityId = asString(metadata?.entry_id) ?? asString(worldEntryDiff?.entry_id);
    if (toolName !== "read_world_entry" && !entityId) return null;

    const title = asString(worldEntryDiff?.entry_title) ?? entry.title;
    if (!entityId && !title) return null;

    const scrollToLine =
      toolName === "edit_world_entry"
        ? getFirstDiffLineNumberFromSections(worldEntryDiff?.sections)
        : null;

    return {
      kind: "world_info_entry",
      entityId,
      title,
      scrollToLine,
    };
  }

  if (
    toolName === "read_character" ||
    toolName === "create_character" ||
    toolName === "edit_character"
  ) {
    const character = getCharacterPayload(message);
    const characterDiff = isRecord(metadata?.character_diff) ? metadata.character_diff : null;
    const entityId = asString(metadata?.character_id) ?? asString(characterDiff?.character_id);
    if (toolName !== "read_character" && !entityId) return null;

    const title = asString(characterDiff?.character_name) ?? character.name;
    if (!entityId && !title) return null;

    const scrollToLine =
      toolName === "edit_character"
        ? getFirstDiffLineNumberFromSections(characterDiff?.sections)
        : null;

    return {
      kind: "character",
      entityId,
      title,
      scrollToLine,
    };
  }

  return null;
}

function flattenNotes(categories: NoteCategoryItem[], rootNotes: NoteListItem[]): NoteListItem[] {
  const result: NoteListItem[] = [];
  const walk = (items: NoteCategoryItem[]) => {
    for (const category of items) {
      result.push(...category.notes);
      walk(category.categories);
    }
  };
  walk(categories);
  result.push(...rootNotes);
  return result;
}

function findChapterInList(
  chapters: { id: string; title: string; order: number }[],
  target: ToolJumpTarget,
  requireUnique = false,
) {
  const pick = (candidates: { id: string; title: string; order: number }[]) => {
    if (candidates.length === 0) return undefined;
    if (requireUnique && candidates.length > 1) return null;
    return candidates[0];
  };

  if (target.chapterOrder !== undefined && target.title) {
    const exact = pick(
      chapters.filter(
        (chapter) => chapter.order === target.chapterOrder && chapter.title === target.title,
      ),
    );
    if (exact !== undefined) return exact;
  }

  if (target.title) {
    const byTitle = pick(chapters.filter((chapter) => chapter.title === target.title));
    if (byTitle !== undefined) return byTitle;
  }

  if (target.chapterOrder !== undefined) {
    const byOrder = pick(chapters.filter((chapter) => chapter.order === target.chapterOrder));
    if (byOrder !== undefined) return byOrder;
  }

  return undefined;
}

function matchChapterTarget(
  volumes: {
    order: number;
    title: string;
    chapters: { id: string; title: string; order: number }[];
  }[],
  target: ToolJumpTarget,
) {
  if (!target.volumeRef) {
    return findChapterInList(
      volumes.flatMap((volume) => volume.chapters),
      target,
    );
  }

  const candidateVolumes = volumes.filter((volume) => {
    if (target.volumeRef?.type === "order") {
      return volume.order === Number(target.volumeRef.value);
    }
    if (target.volumeRef?.type === "title" && typeof target.volumeRef.value === "string") {
      return volume.title === target.volumeRef.value;
    }
    return true;
  });

  if (candidateVolumes.length > 0) {
    return findChapterInList(
      candidateVolumes.flatMap((volume) => volume.chapters),
      target,
    );
  }

  // If the referenced volume was renamed or removed, only fall back when a single project chapter matches unambiguously.
  return findChapterInList(
    volumes.flatMap((volume) => volume.chapters),
    target,
    true,
  );
}

export async function resolveToolJumpTarget(
  projectId: string,
  target: ToolJumpTarget,
  queryClient: QueryClient,
): Promise<ResolvedToolJumpTarget | null> {
  if (target.entityId) {
    return {
      kind: target.kind,
      entityId: target.entityId,
      title: target.title ?? "",
      scrollToLine: target.scrollToLine,
    };
  }

  if (target.kind === "chapter") {
    const queryOptions = {
      queryKey: ["volume-tree", projectId] as const,
      queryFn: () => fetchChapters(projectId),
    };
    const cachedTree = await queryClient.ensureQueryData(queryOptions);
    let matched = matchChapterTarget(cachedTree.volumes, target);
    if (matched === undefined) {
      const freshTree = await queryClient.fetchQuery(queryOptions);
      matched = matchChapterTarget(freshTree.volumes, target);
    }
    if (!matched) return null;
    return {
      kind: "chapter",
      entityId: matched.id,
      title: matched.title,
      scrollToLine: target.scrollToLine,
    };
  }

  if (target.kind === "note") {
    const queryOptions = {
      queryKey: ["note-tree", projectId] as const,
      queryFn: () => fetchNoteTree(projectId),
    };
    const cachedTree = await queryClient.ensureQueryData(queryOptions);
    let matched = target.title
      ? flattenNotes(cachedTree.categories, cachedTree.rootNotes).find(
          (note) => note.title === target.title,
        )
      : undefined;
    if (!matched && target.title) {
      const freshTree = await queryClient.fetchQuery(queryOptions);
      matched = flattenNotes(freshTree.categories, freshTree.rootNotes).find(
        (note) => note.title === target.title,
      );
    }
    if (!matched) return null;
    return {
      kind: "note",
      entityId: matched.id,
      title: matched.title,
      scrollToLine: target.scrollToLine,
    };
  }

  if (target.kind === "world_info_entry") {
    const worldInfoOptions = {
      queryKey: ["world-info-by-project", projectId] as const,
      queryFn: () => fetchWorldInfoByProject(projectId),
    };
    const worldInfo = await queryClient.ensureQueryData(worldInfoOptions);
    const entriesOptions = {
      queryKey: ["world-info-entries", worldInfo.id] as const,
      queryFn: () => fetchWorldInfoEntries(worldInfo.id),
    };
    const cachedEntries = await queryClient.ensureQueryData(entriesOptions);
    let matched = target.title
      ? cachedEntries.items.find((entry) => entry.name === target.title)
      : undefined;
    if (!matched && target.title) {
      const freshEntries = await queryClient.fetchQuery(entriesOptions);
      matched = freshEntries.items.find((entry) => entry.name === target.title);
    }
    if (!matched) return null;
    return {
      kind: "world_info_entry",
      entityId: matched.id,
      title: matched.name,
      scrollToLine: target.scrollToLine,
    };
  }

  const charactersOptions = {
    queryKey: ["characters", projectId] as const,
    queryFn: () => fetchCharactersByProject(projectId),
  };
  const cachedCharacters = await queryClient.ensureQueryData(charactersOptions);
  let matched = target.title
    ? cachedCharacters.items.find((character) => character.name === target.title)
    : undefined;
  if (!matched && target.title) {
    const freshCharacters = await queryClient.fetchQuery(charactersOptions);
    matched = freshCharacters.items.find((character) => character.name === target.title);
  }
  if (!matched) return null;
  return {
    kind: "character",
    entityId: matched.id,
    title: matched.name,
    scrollToLine: target.scrollToLine,
  };
}
