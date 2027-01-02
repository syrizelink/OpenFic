import {
  BookOpen,
  Bot,
  BotMessageSquare,
  BotOff,
  BookSearch,
  BookMarked,
  UserRoundPen,
  UserRoundX,
  FilePenLine,
  FileText,
  FileXCorner,
  FolderPen,
  FolderX,
  Globe,
  Summary,
  ListOrdered,
  MessageCircleQuestionMark,
  NotebookPen,
  Notebook,
  Network,
  PenOff,
  ListTodo,
  PenLine,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
/* oxlint-disable react-refresh/only-export-components */
import type { ReactNode } from "react";

import { formatChapterDisplayName } from "@/features/assistant/lib/chapter-tool-preview";
import i18n from "@/i18n";
import type { AgentMessage } from "@/lib/agent.types";

import { AskUserToolMessage } from "../ask-user/ask-user-tool-message";
import { ChapterDiffCard, ChapterToolMessage } from "../chapter/chapter-tool-message";
import {
  CharacterRelationshipToolMessage,
  CharacterToolMessage,
} from "../character/character-tool-message";
import { EditNoteToolMessage, WriteNoteToolMessage } from "../note/note-tool-message";
import {
  getSubagentDispatchDetail,
  getSubagentDispatchTitle,
} from "../orchestration/dispatch-subagent-tool-message";
import { DispatchSubagentToolMessageBody } from "../orchestration/dispatch-subagent-tool-message-body";
import { NotifySubagentToolMessage } from "../orchestration/notify-subagent-tool-message";
import {
  getNotifySubagentDetail,
  getNotifySubagentTitle,
} from "../orchestration/notify-subagent-tool-message-utils";
import {
  getRecycleSubagentDetail,
  getRecycleSubagentTitle,
} from "../orchestration/recycle-subagent-tool-message";
import { PlanToolMessage } from "../plan/plan-tool-message";
import { WebSearchToolIcon, WebSearchToolMessage } from "../web-search/web-search-tool-message";
import { normalizeWebSearchData } from "../web-search/web-search-tool-message.utils";
import { WorldEntryToolMessage } from "../world-entry/world-entry-tool-message";
import {
  getExploreToolNames as getCatalogExploreToolNames,
  REGISTERED_TOOL_NAMES,
  isExploreToolName,
  type RegisteredToolName,
  type ToolContentMode,
  type ToolGroup,
} from "./tool-message-catalog";
import { ToolBody, ToolTextBlock } from "./tool-message-shared";
import {
  asString,
  formatCategoryRefLabel,
  formatChapterRefLabel,
  formatChapterSummaryQuery,
  formatNoteRefLabel,
  formatRangeSummaryQuery,
  formatVolumeRefLabel,
  getAskUserQuestionCountDetail,
  getAskUserTitle,
  getChapterList,
  getChapterPayload,
  getChapterSummaryList,
  getCharacterList,
  getFileList,
  getCharacterPayload,
  getNoteItemList,
  getNotePayload,
  getRangeSummaryList,
  getReadChapterDetail,
  getReadFileDetail,
  getSkillDiffCards,
  getSkillDisplayName,
  getStreamingData,
  getSubagentList,
  getToolRef,
  getToolResultData,
  getVolumeList,
  getVolumePayload,
  getWorldEntryList,
  getWorldEntryPayload,
  isRecord,
} from "./tool-message-utils";

export { REGISTERED_TOOL_NAMES };

export interface ToolDescriptor {
  toolName: RegisteredToolName;
  group: ToolGroup;
  tag: string;
  isExplore: boolean;
  contentMode: ToolContentMode;
  icon: LucideIcon;
  getIconUrl?: (message: AgentMessage) => string | undefined;
  renderIcon?: (message: AgentMessage, className: string) => ReactNode;
  getTitle: (message: AgentMessage) => string;
  getDetail?: (message: AgentMessage) => string | undefined;
  render?: (message: AgentMessage) => ReactNode;
}

function getVolumeRefLabel(message: AgentMessage, key: string): string | undefined {
  const ref = getToolRef(message, key);
  return asString(ref?.title) ?? formatVolumeRefLabel(ref);
}

function getSkillArg(message: AgentMessage, key: string): string | undefined {
  return asString(getStreamingData(message)[key]) ?? undefined;
}

function SkillManagementToolMessage({ message }: { message: AgentMessage }) {
  const cards = getSkillDiffCards(message);
  if (cards) {
    return (
      <ToolBody>
        {cards.map((card, index) => (
          <ChapterDiffCard
            key={`${index}-${card.title}`}
            title={card.title ?? i18n.t("assistant.tools.skill")}
            section={card.section}
          />
        ))}
      </ToolBody>
    );
  }
  return (
    <ToolBody>
      <ToolTextBlock
        label={i18n.t("assistant.tools.skill")}
        value={getSkillArg(message, "skill_id")}
      />
      <ToolTextBlock
        label={i18n.t("assistant.tools.skillName")}
        value={getSkillArg(message, "name")}
      />
      <ToolTextBlock
        label={i18n.t("assistant.tools.skillReferenceTitle")}
        value={getSkillArg(message, "title")}
      />
      <ToolTextBlock
        label={i18n.t("assistant.tools.skillReferenceId")}
        value={getSkillArg(message, "doc_id")}
      />
      <ToolTextBlock
        label={i18n.t("assistant.tools.skillSummary")}
        value={getSkillArg(message, "summary")}
      />
      <ToolTextBlock
        label={i18n.t("assistant.tools.content")}
        value={getSkillArg(message, "content")}
      />
    </ToolBody>
  );
}

function getRelationshipDetail(message: AgentMessage): string | undefined {
  const args = getStreamingData(message);
  const names = [
    asString(args.source_name) ?? asString(args.name),
    asString(args.target_name),
  ].filter(Boolean);
  return names.length ? names.join(" ↔ ") : undefined;
}

const TOOL_REGISTRY = {
  dispatch_subagent: {
    toolName: "dispatch_subagent",
    group: "orchestration",
    tag: "dispatch",
    isExplore: false,
    contentMode: "expandable",
    icon: Bot,
    getTitle: (message) => getSubagentDispatchTitle(message),
    getDetail: (message) => getSubagentDispatchDetail(message),
    render: (message) => <DispatchSubagentToolMessageBody message={message} />,
  },
  list_subagents: {
    toolName: "list_subagents",
    group: "orchestration",
    tag: "list",
    isExplore: true,
    contentMode: "hidden",
    icon: ListOrdered,
    getTitle: () => i18n.t("assistant.tools.listSubagents"),
    getDetail: (message) =>
      i18n.t("assistant.tools.subagentCount", { count: getSubagentList(message).length }),
  },
  notify_subagent: {
    toolName: "notify_subagent",
    group: "orchestration",
    tag: "notify",
    isExplore: false,
    contentMode: "expandable",
    icon: BotMessageSquare,
    getTitle: () => getNotifySubagentTitle(),
    getDetail: (message) => getNotifySubagentDetail(message),
    render: (message) => <NotifySubagentToolMessage message={message} />,
  },
  recycle_subagent: {
    toolName: "recycle_subagent",
    group: "orchestration",
    tag: "recycle",
    isExplore: false,
    contentMode: "hidden",
    icon: BotOff,
    getTitle: () => getRecycleSubagentTitle(),
    getDetail: (message) => getRecycleSubagentDetail(message),
  },
  ask_user: {
    toolName: "ask_user",
    group: "interaction",
    tag: "clarification",
    isExplore: false,
    contentMode: "expandable",
    icon: MessageCircleQuestionMark,
    getTitle: (message) => getAskUserTitle(message),
    getDetail: (message) => getAskUserQuestionCountDetail(message),
    render: (message) => <AskUserToolMessage message={message} />,
  },
  list_file: {
    toolName: "list_file",
    group: "file",
    tag: "list",
    isExplore: true,
    contentMode: "hidden",
    icon: FileText,
    getTitle: () => i18n.t("assistant.tools.listFile"),
    getDetail: (message) => {
      const files = getFileList(message);
      return files.length > 0
        ? i18n.t("assistant.tools.fileCount", { count: files.length })
        : undefined;
    },
  },
  read_file: {
    toolName: "read_file",
    group: "file",
    tag: "read",
    isExplore: true,
    contentMode: "hidden",
    icon: FileText,
    getTitle: () => i18n.t("assistant.tools.readFile"),
    getDetail: (message) => getReadFileDetail(message),
  },
  read_chapter: {
    toolName: "read_chapter",
    group: "chapter",
    tag: "read",
    isExplore: true,
    contentMode: "hidden",
    icon: BookOpen,
    getTitle: () => i18n.t("assistant.tools.readChapter"),
    getDetail: (message) => getReadChapterDetail(message),
  },
  write_chapter: {
    toolName: "write_chapter",
    group: "chapter",
    tag: "write",
    isExplore: false,
    contentMode: "expandable",
    icon: FilePenLine,
    getTitle: () => i18n.t("assistant.tools.writeChapter"),
    getDetail: (message) => getChapterPayload(message).title,
    render: (message) => <ChapterToolMessage message={message} />,
  },
  edit_chapter: {
    toolName: "edit_chapter",
    group: "chapter",
    tag: "edit",
    isExplore: false,
    contentMode: "expandable",
    icon: FilePenLine,
    getTitle: () => i18n.t("assistant.tools.editChapter"),
    getDetail: (message) =>
      getChapterPayload(message).title ?? formatChapterRefLabel(getToolRef(message, "chapter_ref")),
    render: (message) => <ChapterToolMessage message={message} />,
  },
  delete_chapter: {
    toolName: "delete_chapter",
    group: "chapter",
    tag: "delete",
    isExplore: false,
    contentMode: "hidden",
    icon: FileXCorner,
    getTitle: () => i18n.t("assistant.tools.deleteChapter"),
    getDetail: (message) => {
      const chapter = getChapterPayload(message);
      return (
        formatChapterDisplayName({
          order: chapter.order,
          title: chapter.title,
          chapterId: chapter.chapter_id,
        }) ?? formatChapterRefLabel(getToolRef(message, "chapter_ref"))
      );
    },
  },
  list_notes: {
    toolName: "list_notes",
    group: "note",
    tag: "list",
    isExplore: true,
    contentMode: "hidden",
    icon: ListOrdered,
    getTitle: () => i18n.t("assistant.tools.listNotes"),
    getDetail: (message) => {
      const items = getNoteItemList(message);
      return items.length > 0
        ? i18n.t("assistant.tools.itemCount", { count: items.length })
        : undefined;
    },
  },
  read_note: {
    toolName: "read_note",
    group: "note",
    tag: "read",
    isExplore: true,
    contentMode: "hidden",
    icon: Notebook,
    getTitle: () => i18n.t("assistant.tools.readNote"),
    getDetail: (message) =>
      getNotePayload(message).title ?? formatNoteRefLabel(getToolRef(message, "note_ref")),
  },
  write_note: {
    toolName: "write_note",
    group: "note",
    tag: "write",
    isExplore: false,
    contentMode: "expandable",
    icon: NotebookPen,
    getTitle: () => i18n.t("assistant.tools.writeNote"),
    getDetail: (message) => getNotePayload(message).title,
    render: (message) => <WriteNoteToolMessage message={message} />,
  },
  edit_note: {
    toolName: "edit_note",
    group: "note",
    tag: "edit",
    isExplore: false,
    contentMode: "expandable",
    icon: NotebookPen,
    getTitle: () => i18n.t("assistant.tools.editNote"),
    getDetail: (message) =>
      getNotePayload(message).title ?? formatNoteRefLabel(getToolRef(message, "note_ref")),
    render: (message) => <EditNoteToolMessage message={message} />,
  },
  delete_note: {
    toolName: "delete_note",
    group: "note",
    tag: "delete",
    isExplore: false,
    contentMode: "hidden",
    icon: Trash2,
    getTitle: () => i18n.t("assistant.tools.deleteNote"),
    getDetail: (message) =>
      getNotePayload(message).title ?? formatNoteRefLabel(getToolRef(message, "note_ref")),
  },
  move_note: {
    toolName: "move_note",
    group: "note",
    tag: "move",
    isExplore: false,
    contentMode: "hidden",
    icon: FilePenLine,
    getTitle: () => i18n.t("assistant.tools.moveNote"),
    getDetail: (message) => {
      const note = getNotePayload(message);
      const noteLabel = note.title ?? formatNoteRefLabel(getToolRef(message, "note_ref"));
      const data = getToolResultData(message);
      const metadata = isRecord(data) && isRecord(data.metadata) ? data.metadata : null;
      const noteDiff = isRecord(metadata?.note_diff) ? metadata.note_diff : null;
      const target = isRecord(data) && isRecord(data.target_category) ? data.target_category : null;
      const targetLabel =
        asString(noteDiff?.target_category_title) ??
        asString(target?.title) ??
        formatCategoryRefLabel(getToolRef(message, "target_category_ref")) ??
        i18n.t("assistant.tools.rootLevel");
      if (!noteLabel) return undefined;
      return `${noteLabel} \u2192 ${targetLabel}`;
    },
  },
  create_note_category: {
    toolName: "create_note_category",
    group: "note",
    tag: "write",
    isExplore: false,
    contentMode: "hidden",
    icon: FolderPen,
    getTitle: () => i18n.t("assistant.tools.createCategory"),
    getDetail: (message) => {
      const data = getToolResultData(message);
      if (isRecord(data) && isRecord(data.category)) {
        return asString(data.category.title);
      }
      if (isRecord(data) && isRecord(data.metadata) && isRecord(data.metadata.category)) {
        return asString(data.metadata.category.title);
      }
      return asString(getStreamingData(message).title);
    },
  },
  edit_note_category: {
    toolName: "edit_note_category",
    group: "note",
    tag: "edit",
    isExplore: false,
    contentMode: "hidden",
    icon: FolderPen,
    getTitle: () => i18n.t("assistant.tools.editCategory"),
    getDetail: (message) => {
      const sourceLabel = formatCategoryRefLabel(getToolRef(message, "category_ref"));
      const data = getToolResultData(message);
      const metadata = isRecord(data) && isRecord(data.metadata) ? data.metadata : null;
      const category = isRecord(metadata?.category) ? metadata.category : null;
      const targetLabel =
        asString(category?.title) ?? asString(getStreamingData(message).new_title);
      if (sourceLabel && targetLabel) return `${sourceLabel} \u2192 ${targetLabel}`;
      return targetLabel ?? sourceLabel;
    },
  },
  delete_note_category: {
    toolName: "delete_note_category",
    group: "note",
    tag: "delete",
    isExplore: false,
    contentMode: "hidden",
    icon: FolderX,
    getTitle: () => i18n.t("assistant.tools.deleteCategory"),
    getDetail: (message) => {
      const data = getToolResultData(message);
      const metadata = isRecord(data) && isRecord(data.metadata) ? data.metadata : null;
      const category = isRecord(metadata?.category) ? metadata.category : null;
      return (
        asString(category?.title) ?? formatCategoryRefLabel(getToolRef(message, "category_ref"))
      );
    },
  },
  list_chapters: {
    toolName: "list_chapters",
    group: "chapter",
    tag: "list",
    isExplore: true,
    contentMode: "hidden",
    icon: ListOrdered,
    getTitle: () => i18n.t("assistant.tools.listChapters"),
    getDetail: (message) => {
      const chapters = getChapterList(message);
      return chapters.length > 0
        ? i18n.t("assistant.tools.chapterCount", { count: chapters.length })
        : undefined;
    },
  },
  search_chapters: {
    toolName: "search_chapters",
    group: "chapter",
    tag: "search",
    isExplore: true,
    contentMode: "hidden",
    icon: BookSearch,
    getTitle: () => i18n.t("assistant.tools.searchChapters"),
    getDetail: (message) => {
      const data = getToolResultData(message);
      if (!isRecord(data)) return undefined;
      const results = Array.isArray(data.results) ? data.results : [];
      if (results.length === 0) return undefined;
      const query = typeof data.query === "string" && data.query ? data.query : undefined;
      return query
        ? `${query} · ${i18n.t("assistant.tools.matchCount", { count: results.length })}`
        : i18n.t("assistant.tools.matchedChapters", { count: results.length });
    },
  },
  web_search: {
    toolName: "web_search",
    group: "context",
    tag: "web-search",
    isExplore: true,
    contentMode: "expandable",
    icon: Globe,
    renderIcon: (message, className) => (
      <WebSearchToolIcon
        message={message}
        className={className}
      />
    ),
    getTitle: () => i18n.t("assistant.tools.webSearch"),
    getDetail: (message) => {
      const data = normalizeWebSearchData(getToolResultData(message) ?? getStreamingData(message));
      if (data.query && data.results.length > 0) {
        return `${i18n.t("assistant.tools.webSearchResultCount", { count: data.results.length })} · ${data.query}`;
      }
      if (data.results.length > 0) {
        return i18n.t("assistant.tools.webSearchResultCount", { count: data.results.length });
      }
      return data.query;
    },
    render: (message) => <WebSearchToolMessage message={message} />,
  },
  web_fetch: {
    toolName: "web_fetch",
    group: "context",
    tag: "web-fetch",
    isExplore: true,
    contentMode: "hidden",
    icon: Globe,
    getIconUrl: (message) => {
      const data = getToolResultData(message) ?? getStreamingData(message);
      if (!isRecord(data)) return undefined;
      const iconUrl = asString(data.icon_url);
      if (!iconUrl) return undefined;
      try {
        const parsed = new URL(iconUrl);
        return parsed.protocol === "http:" || parsed.protocol === "https:"
          ? parsed.href
          : undefined;
      } catch {
        return undefined;
      }
    },
    getTitle: () => i18n.t("assistant.tools.webFetch"),
    getDetail: (message) => {
      const data = getToolResultData(message) ?? getStreamingData(message);
      if (!isRecord(data)) return undefined;
      return asString(data.title) ?? asString(data.final_url) ?? asString(data.url);
    },
  },
  search_openfic_docs: {
    toolName: "search_openfic_docs",
    group: "context",
    tag: "search",
    isExplore: true,
    contentMode: "hidden",
    icon: BookSearch,
    getTitle: () => i18n.t("assistant.tools.searchOpenficDocs"),
    getDetail: (message) => {
      const data = getToolResultData(message) ?? getStreamingData(message);
      if (!isRecord(data)) return undefined;
      const query = asString(data.query);
      const results = Array.isArray(data.results) ? data.results : [];
      if (query && results.length > 0) {
        return `${query} · ${i18n.t("assistant.tools.matchCount", { count: results.length })}`;
      }
      if (results.length > 0) {
        return i18n.t("assistant.tools.matchCount", { count: results.length });
      }
      return query;
    },
  },
  read_openfic_doc: {
    toolName: "read_openfic_doc",
    group: "context",
    tag: "read",
    isExplore: true,
    contentMode: "hidden",
    icon: BookOpen,
    getTitle: () => i18n.t("assistant.tools.readOpenficDoc"),
    getDetail: (message) => {
      const data = getToolResultData(message) ?? getStreamingData(message);
      if (!isRecord(data)) return undefined;
      return asString(data.title) ?? asString(data.path);
    },
  },
  update_index: {
    toolName: "update_index",
    group: "chapter",
    tag: "update-index",
    isExplore: false,
    contentMode: "hidden",
    icon: Network,
    getTitle: () => i18n.t("assistant.tools.updateIndex"),
  },
  list_volumes: {
    toolName: "list_volumes",
    group: "volume",
    tag: "list",
    isExplore: true,
    contentMode: "hidden",
    icon: ListOrdered,
    getTitle: () => i18n.t("assistant.tools.listVolumes"),
    getDetail: (message) => {
      const volumes = getVolumeList(message);
      return volumes.length > 0
        ? i18n.t("assistant.tools.volumeCount", { count: volumes.length })
        : undefined;
    },
  },
  create_volume: {
    toolName: "create_volume",
    group: "volume",
    tag: "create",
    isExplore: false,
    contentMode: "hidden",
    icon: FolderPen,
    getTitle: () => i18n.t("assistant.tools.createVolume"),
    getDetail: (message) =>
      getVolumePayload(message)?.title ?? asString(getStreamingData(message).title),
  },
  edit_volume: {
    toolName: "edit_volume",
    group: "volume",
    tag: "edit",
    isExplore: false,
    contentMode: "hidden",
    icon: FolderPen,
    getTitle: () => i18n.t("assistant.tools.editVolume"),
    getDetail: (message) => {
      const sourceLabel = getVolumeRefLabel(message, "volume_ref");
      const targetLabel =
        getVolumePayload(message)?.title ?? asString(getStreamingData(message).new_title);
      if (sourceLabel && targetLabel) return `${sourceLabel} \u2192 ${targetLabel}`;
      return targetLabel ?? sourceLabel;
    },
  },
  delete_volume: {
    toolName: "delete_volume",
    group: "volume",
    tag: "delete",
    isExplore: false,
    contentMode: "hidden",
    icon: FolderX,
    getTitle: () => i18n.t("assistant.tools.deleteVolume"),
    getDetail: (message) => getVolumeRefLabel(message, "volume_ref"),
  },
  move_chapter_to_volume: {
    toolName: "move_chapter_to_volume",
    group: "volume",
    tag: "move",
    isExplore: false,
    contentMode: "hidden",
    icon: FilePenLine,
    getTitle: () => i18n.t("assistant.tools.moveChapterToVolume"),
    getDetail: (message) => {
      const chapterLabel =
        getChapterPayload(message).title ??
        formatChapterRefLabel(getToolRef(message, "chapter_ref"));
      const targetLabel = getVolumeRefLabel(message, "target_volume_ref");
      if (chapterLabel && targetLabel) return `${chapterLabel} \u2192 ${targetLabel}`;
      return chapterLabel ?? targetLabel;
    },
  },
  read_chapter_summaries: {
    toolName: "read_chapter_summaries",
    group: "context",
    tag: "chapter-summary",
    isExplore: true,
    contentMode: "hidden",
    icon: Summary,
    getTitle: () => i18n.t("assistant.tools.chapterSummaries"),
    getDetail: (message) => {
      const summaries = getChapterSummaryList(message);
      return summaries.length > 0
        ? i18n.t("assistant.tools.summaryCount", { count: summaries.length })
        : formatChapterSummaryQuery(message);
    },
  },
  read_range_summaries: {
    toolName: "read_range_summaries",
    group: "context",
    tag: "range-summary",
    isExplore: true,
    contentMode: "hidden",
    icon: Summary,
    getTitle: () => i18n.t("assistant.tools.rangeSummaries"),
    getDetail: (message) => {
      const summaries = getRangeSummaryList(message);
      return summaries.length > 0
        ? i18n.t("assistant.tools.summaryCount", { count: summaries.length })
        : formatRangeSummaryQuery(message);
    },
  },
  list_characters: {
    toolName: "list_characters",
    group: "context",
    tag: "character-list",
    isExplore: true,
    contentMode: "hidden",
    icon: ListOrdered,
    getTitle: () => i18n.t("assistant.tools.listCharacters"),
    getDetail: (message) => {
      const characters = getCharacterList(message);
      return characters.length > 0
        ? i18n.t("assistant.tools.characterCount", { count: characters.length })
        : undefined;
    },
  },
  read_character: {
    toolName: "read_character",
    group: "context",
    tag: "character-read",
    isExplore: true,
    contentMode: "hidden",
    icon: BookOpen,
    getTitle: () => i18n.t("assistant.tools.readCharacter"),
    getDetail: (message) => getCharacterPayload(message).name,
  },
  query_character_relationships: {
    toolName: "query_character_relationships",
    group: "context",
    tag: "character-relationship-query",
    isExplore: true,
    contentMode: "hidden",
    icon: Network,
    getTitle: () => i18n.t("assistant.tools.queryCharacterRelationships"),
    getDetail: getRelationshipDetail,
    render: (message) => <CharacterRelationshipToolMessage message={message} />,
  },
  list_world_entries: {
    toolName: "list_world_entries",
    group: "context",
    tag: "world-entry-list",
    isExplore: true,
    contentMode: "hidden",
    icon: ListOrdered,
    getTitle: () => i18n.t("assistant.tools.listWorldEntries"),
    getDetail: (message) => {
      const entries = getWorldEntryList(message);
      return entries.length > 0
        ? i18n.t("assistant.tools.worldEntryCount", { count: entries.length })
        : undefined;
    },
  },
  read_world_entry: {
    toolName: "read_world_entry",
    group: "context",
    tag: "world-entry-read",
    isExplore: true,
    contentMode: "hidden",
    icon: BookOpen,
    getTitle: () => i18n.t("assistant.tools.readWorldEntry"),
    getDetail: (message) => getWorldEntryPayload(message).title,
  },
  create_world_entry: {
    toolName: "create_world_entry",
    group: "context",
    tag: "world-entry-create",
    isExplore: false,
    contentMode: "expandable",
    icon: PenLine,
    getTitle: () => i18n.t("assistant.tools.createWorldEntry"),
    getDetail: (message) => getWorldEntryPayload(message).title,
    render: (message) => <WorldEntryToolMessage message={message} />,
  },
  edit_world_entry: {
    toolName: "edit_world_entry",
    group: "context",
    tag: "world-entry-edit",
    isExplore: false,
    contentMode: "expandable",
    icon: PenLine,
    getTitle: () => i18n.t("assistant.tools.editWorldEntry"),
    getDetail: (message) => getWorldEntryPayload(message).title,
    render: (message) => <WorldEntryToolMessage message={message} />,
  },
  delete_world_entry: {
    toolName: "delete_world_entry",
    group: "context",
    tag: "world-entry-delete",
    isExplore: false,
    contentMode: "hidden",
    icon: PenOff,
    getTitle: () => i18n.t("assistant.tools.deleteWorldEntry"),
    getDetail: (message) => getWorldEntryPayload(message).title,
  },
  create_character: {
    toolName: "create_character",
    group: "context",
    tag: "character-create",
    isExplore: false,
    contentMode: "expandable",
    icon: UserRoundPen,
    getTitle: () => i18n.t("assistant.tools.createCharacter"),
    getDetail: (message) => getCharacterPayload(message).name,
    render: (message) => <CharacterToolMessage message={message} />,
  },
  edit_character: {
    toolName: "edit_character",
    group: "context",
    tag: "character-edit",
    isExplore: false,
    contentMode: "expandable",
    icon: UserRoundPen,
    getTitle: () => i18n.t("assistant.tools.editCharacter"),
    getDetail: (message) => getCharacterPayload(message).name,
    render: (message) => <CharacterToolMessage message={message} />,
  },
  delete_character: {
    toolName: "delete_character",
    group: "context",
    tag: "character-delete",
    isExplore: false,
    contentMode: "hidden",
    icon: UserRoundX,
    getTitle: () => i18n.t("assistant.tools.deleteCharacter"),
    getDetail: (message) => getCharacterPayload(message).name,
  },
  create_character_relationship: {
    toolName: "create_character_relationship",
    group: "context",
    tag: "character-relationship-create",
    isExplore: false,
    contentMode: "hidden",
    icon: Network,
    getTitle: () => i18n.t("assistant.tools.createCharacterRelationship"),
    getDetail: getRelationshipDetail,
    render: (message) => <CharacterRelationshipToolMessage message={message} />,
  },
  edit_character_relationship: {
    toolName: "edit_character_relationship",
    group: "context",
    tag: "character-relationship-edit",
    isExplore: false,
    contentMode: "hidden",
    icon: UserRoundPen,
    getTitle: () => i18n.t("assistant.tools.editCharacterRelationship"),
    getDetail: getRelationshipDetail,
    render: (message) => <CharacterRelationshipToolMessage message={message} />,
  },
  delete_character_relationship: {
    toolName: "delete_character_relationship",
    group: "context",
    tag: "character-relationship-delete",
    isExplore: false,
    contentMode: "hidden",
    icon: UserRoundX,
    getTitle: () => i18n.t("assistant.tools.deleteCharacterRelationship"),
    getDetail: getRelationshipDetail,
  },
  write_plan: {
    toolName: "write_plan",
    group: "plan",
    tag: "write",
    isExplore: false,
    contentMode: "expandable",
    icon: ListTodo,
    getTitle: () => i18n.t("assistant.tools.writePlan"),
    render: (message) => <PlanToolMessage message={message} />,
  },
  activate_skill: {
    toolName: "activate_skill",
    group: "skill",
    tag: "activate",
    isExplore: false,
    contentMode: "hidden",
    icon: Sparkles,
    getTitle: () => i18n.t("assistant.tools.activateSkill"),
    getDetail: (message) =>
      getSkillArg(message, "skill_name") ?? i18n.t("assistant.tools.skillNotFound"),
  },
  reference_skill: {
    toolName: "reference_skill",
    group: "skill",
    tag: "reference",
    isExplore: false,
    contentMode: "hidden",
    icon: BookMarked,
    getTitle: () => i18n.t("assistant.tools.referenceSkill"),
    getDetail: (message) => {
      const skillName = getSkillArg(message, "skill_name");
      const refName = getSkillArg(message, "reference_name");
      if (skillName && refName) return `${skillName}/${refName}`;
      return skillName ?? refName;
    },
  },
  list_skills: {
    toolName: "list_skills",
    group: "skill",
    tag: "list",
    isExplore: true,
    contentMode: "hidden",
    icon: ListOrdered,
    getTitle: () => i18n.t("assistant.tools.listSkills"),
  },
  get_skill: {
    toolName: "get_skill",
    group: "skill",
    tag: "get",
    isExplore: true,
    contentMode: "hidden",
    icon: Sparkles,
    getTitle: () => i18n.t("assistant.tools.getSkill"),
    getDetail: getSkillDisplayName,
  },
  get_skill_reference_doc: {
    toolName: "get_skill_reference_doc",
    group: "skill",
    tag: "get-reference",
    isExplore: true,
    contentMode: "hidden",
    icon: BookMarked,
    getTitle: () => i18n.t("assistant.tools.getSkillReferenceDoc"),
    getDetail: getSkillDisplayName,
  },
  create_skill: {
    toolName: "create_skill",
    group: "skill",
    tag: "create",
    isExplore: false,
    contentMode: "expandable",
    icon: Sparkles,
    getTitle: () => i18n.t("assistant.tools.createSkill"),
    getDetail: getSkillDisplayName,
    render: (message) => <SkillManagementToolMessage message={message} />,
  },
  edit_skill: {
    toolName: "edit_skill",
    group: "skill",
    tag: "edit",
    isExplore: false,
    contentMode: "expandable",
    icon: PenLine,
    getTitle: () => i18n.t("assistant.tools.editSkill"),
    getDetail: getSkillDisplayName,
    render: (message) => <SkillManagementToolMessage message={message} />,
  },
  create_skill_reference_doc: {
    toolName: "create_skill_reference_doc",
    group: "skill",
    tag: "create-reference",
    isExplore: false,
    contentMode: "expandable",
    icon: BookMarked,
    getTitle: () => i18n.t("assistant.tools.createSkillReferenceDoc"),
    getDetail: getSkillDisplayName,
    render: (message) => <SkillManagementToolMessage message={message} />,
  },
  edit_skill_reference_doc: {
    toolName: "edit_skill_reference_doc",
    group: "skill",
    tag: "edit-reference",
    isExplore: false,
    contentMode: "expandable",
    icon: FilePenLine,
    getTitle: () => i18n.t("assistant.tools.editSkillReferenceDoc"),
    getDetail: getSkillDisplayName,
    render: (message) => <SkillManagementToolMessage message={message} />,
  },
  delete_skill: {
    toolName: "delete_skill",
    group: "skill",
    tag: "delete",
    isExplore: false,
    contentMode: "expandable",
    icon: Trash2,
    getTitle: () => i18n.t("assistant.tools.deleteSkill"),
    getDetail: getSkillDisplayName,
    render: (message) => <SkillManagementToolMessage message={message} />,
  },
  delete_skill_reference_doc: {
    toolName: "delete_skill_reference_doc",
    group: "skill",
    tag: "delete-reference",
    isExplore: false,
    contentMode: "expandable",
    icon: Trash2,
    getTitle: () => i18n.t("assistant.tools.deleteSkillReferenceDoc"),
    getDetail: getSkillDisplayName,
    render: (message) => <SkillManagementToolMessage message={message} />,
  },
} satisfies Record<RegisteredToolName, ToolDescriptor>;

export function getToolDescriptor(toolName?: string): ToolDescriptor | null {
  if (!toolName) return null;
  const descriptor = TOOL_REGISTRY[toolName as RegisteredToolName] ?? null;
  if (!descriptor) return null;
  const isExplore = isExploreToolName(toolName);
  return descriptor.isExplore === isExplore ? descriptor : { ...descriptor, isExplore };
}

export function getRegisteredToolNames(): readonly RegisteredToolName[] {
  return REGISTERED_TOOL_NAMES;
}

export function getExploreToolNames(): RegisteredToolName[] {
  return getCatalogExploreToolNames();
}
