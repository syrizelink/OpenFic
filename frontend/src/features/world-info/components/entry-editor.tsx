/**
 * Entry Editor Component
 *
 * 世界书条目编辑器，基于项目 Markdown 编辑器，支持自动保存与人机协同编辑。
 * 注意：父组件应使用 key={entry.id} 来确保 entry 变化时组件重新挂载。
 */

import { Box, Flex } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import { useMemo, useCallback, useDeferredValue, useRef, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  CollaborationErrorOverlay,
  MarkdownEditor,
  Spinner,
  type EditorScrollRequest,
} from "@/components";
import { toast } from "@/components/toast";
import { fetchSettings } from "@/features/settings/lib/settings-api";
import {
  useDocumentCollaboration,
  type DocumentCollaboration,
} from "@/hooks/use-document-collaboration";
import { useEditorDraft, type EditorDraft } from "@/hooks/use-editor-draft";
import { updateWorldInfoEntry } from "@/lib/api-client";
import {
  getEditorContentLimit,
  MAX_EDITOR_CONTENT_CHARACTERS,
  MAX_EDITOR_CONTENT_LINES,
} from "@/lib/editor-content-limits";
import { countTokens } from "@/lib/tiktoken-utils";
import type {
  WorldInfoEntry,
  WorldInfoEntryBrief,
  WorldInfoEntryBriefListResponse,
} from "@/lib/world-info.types";

const COLLAB_ENTRY_NAME_DRAFT_PREFIX = "openfic-collaboration:title-draft:world_entry:";
const NAME_AUTO_SAVE_DELAY_MS = 1500;

interface CollaborativeNameDraft {
  name: string;
  baseName: string;
}

function readCollaborativeNameDraft(entryId: string): CollaborativeNameDraft | null {
  try {
    const raw = window.localStorage.getItem(`${COLLAB_ENTRY_NAME_DRAFT_PREFIX}${entryId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CollaborativeNameDraft>;
    if (typeof parsed.name === "string" && typeof parsed.baseName === "string") {
      return { name: parsed.name, baseName: parsed.baseName };
    }
    return null;
  } catch {
    return null;
  }
}

function writeCollaborativeNameDraft(entryId: string, draft: CollaborativeNameDraft): void {
  try {
    window.localStorage.setItem(
      `${COLLAB_ENTRY_NAME_DRAFT_PREFIX}${entryId}`,
      JSON.stringify(draft),
    );
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function clearCollaborativeNameDraft(entryId: string): void {
  try {
    window.localStorage.removeItem(`${COLLAB_ENTRY_NAME_DRAFT_PREFIX}${entryId}`);
  } catch {
    // Ignore storage errors.
  }
}

interface EntryEditorProps {
  /** 条目数据 */
  entry: WorldInfoEntry;
  /** 世界书 ID（用于刷新缓存） */
  worldInfoId: string;
  projectId?: string;
  /** 同一世界书中的条目列表，用于名称唯一性校验 */
  entries: WorldInfoEntryBrief[];
  /** 滚动到指定行（1-based） */
  scrollToLine?: number | null;
  /** 滚动完成后回调 */
  onScrollComplete?: () => void;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
  /** Agent 运行时锁定编辑 */
  isAgentLocked?: boolean;
  canSave: () => boolean;
  onCloseTab?: () => void;
}

function useResolvedScrollRequest(
  scrollRequest: EditorScrollRequest | null | undefined,
  scrollToLine: number | null | undefined,
  onScrollComplete: (() => void) | undefined,
  onScrollRequestHandled: ((seq: number) => void) | undefined,
) {
  const seqRef = useRef(0);
  const lastLegacyLineRef = useRef<number | null>(null);
  const [legacyRequest, setLegacyRequest] = useState<EditorScrollRequest | null>(null);

  useEffect(() => {
    if (scrollToLine != null && scrollToLine >= 1) {
      if (lastLegacyLineRef.current !== scrollToLine) {
        lastLegacyLineRef.current = scrollToLine;
        seqRef.current -= 1;
        setLegacyRequest({ line: scrollToLine, seq: seqRef.current });
      }
    } else {
      lastLegacyLineRef.current = null;
    }
  }, [scrollToLine]);

  const effectiveScrollRequest = scrollRequest ?? legacyRequest;
  const handleHandled = useCallback(
    (seq: number) => {
      if (seq < 0) {
        setLegacyRequest((current) => (current?.seq === seq ? null : current));
        onScrollComplete?.();
        return;
      }
      onScrollRequestHandled?.(seq);
    },
    [onScrollComplete, onScrollRequestHandled],
  );

  return { effectiveScrollRequest, handleHandled };
}

function EntryEditorLoading() {
  return (
    <Flex
      align="center"
      justify="center"
      style={{ flex: 1, minHeight: 0, height: "100%" }}
    >
      <Spinner size={18} />
    </Flex>
  );
}

export function EntryEditor(props: EntryEditorProps) {
  const { data: editorSettings } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });

  if (!editorSettings) {
    return <EntryEditorLoading />;
  }

  if (editorSettings.humanAiCollaboration) {
    return (
      <CollaborativeEntryEditor
        key={`collaboration:${props.entry.id}`}
        {...props}
      />
    );
  }

  return (
    <StandardEntryEditor
      key={props.entry.id}
      {...props}
    />
  );
}

function StandardEntryEditor({
  entry,
  worldInfoId,
  projectId,
  entries,
  scrollToLine,
  onScrollComplete,
  scrollRequest,
  isActive = true,
  onScrollRequestHandled,
  isAgentLocked = false,
  canSave,
}: EntryEditorProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const editorRef = useRef<Editor | null>(null);
  const rejectedContentRef = useRef<string | null>(null);

  const showContentLimitToast = useCallback(
    (content: string) => {
      if (rejectedContentRef.current === content) return;
      rejectedContentRef.current = content;
      const { lineCount, characterCount } = getEditorContentLimit(content);
      toast.error(
        t("common.editorContentTooLarge", {
          lineCount,
          characterCount,
          maxLines: MAX_EDITOR_CONTENT_LINES,
          maxCharacters: MAX_EDITOR_CONTENT_CHARACTERS,
        }),
      );
    },
    [t],
  );

  const updateCaches = useCallback(
    async (updated: WorldInfoEntry) => {
      await queryClient.cancelQueries(
        { queryKey: ["world-info-entry-detail", entry.id], exact: true },
        { revert: false },
      );
      queryClient.setQueryData(["world-info-entry-detail", entry.id], updated);
      queryClient.setQueryData(
        ["world-info-entries", worldInfoId],
        (old: WorldInfoEntryBriefListResponse | undefined) => {
          if (!old) return old;
          return {
            ...old,
            items: old.items.map((item) =>
              item.id === updated.id
                ? {
                    ...item,
                    name: updated.name,
                    tokenCount: updated.tokenCount,
                  }
                : item,
            ),
          };
        },
      );
    },
    [entry.id, queryClient, worldInfoId],
  );

  const saveDraft = useCallback(
    async ({ title, content }: EditorDraft): Promise<EditorDraft | null> => {
      if (!getEditorContentLimit(content).isWithinLimit) {
        showContentLimitToast(content);
        return null;
      }
      rejectedContentRef.current = null;
      const newName = title.trim();
      if (entries.some((item) => item.id !== entry.id && item.name === newName)) {
        toast.error(t("worldInfo.duplicateEntryName"));
        return null;
      }
      const updated = await updateWorldInfoEntry(entry.id, {
        name: newName,
        content,
        tokenCount: countTokens(content),
      });
      await updateCaches(updated);
      return { title: updated.name, content: updated.content };
    },
    [entries, entry.id, showContentLimitToast, t, updateCaches],
  );
  const {
    title: name,
    content,
    hasChanges,
    isSaving,
    isSaveBlocked,
    handleTitleChange,
    handleContentChange,
    handleSave,
  } = useEditorDraft({
    key: `world-info:${entry.id}`,
    value: { title: entry.name, content: entry.content },
    isLocked: isAgentLocked,
    canSave,
    onSave: saveDraft,
    onError: () => toast.error(t("worldInfo.updateFailed")),
  });
  const deferredContent = useDeferredValue(content);
  const tokenCount = useMemo(() => countTokens(deferredContent), [deferredContent]);

  const { effectiveScrollRequest, handleHandled } = useResolvedScrollRequest(
    scrollRequest,
    scrollToLine,
    onScrollComplete,
    onScrollRequestHandled,
  );

  return (
    <MarkdownEditor
      scope="world-info"
      selectionSource={{ kind: "world-info", id: entry.id, projectId }}
      title={name}
      onTitleChange={handleTitleChange}
      content={content}
      onContentChange={handleContentChange}
      onSave={handleSave}
      isSaving={isSaving}
      isSaveBlocked={isSaveBlocked}
      hasChanges={hasChanges}
      placeholder={t("worldInfo.contentPlaceholder")}
      titlePlaceholder={t("worldInfo.entryNamePlaceholder")}
      wordCount={tokenCount}
      wordCountLabel={t("worldInfo.tokenCount")}
      editorRef={editorRef}
      isLocked={isAgentLocked}
      scrollRequest={effectiveScrollRequest}
      isActive={isActive}
      onScrollRequestHandled={handleHandled}
    />
  );
}

function CollaborativeEntryEditor(props: EntryEditorProps) {
  const { t } = useTranslation();
  const collaboration = useDocumentCollaboration("world_entry", props.entry.id);
  const { document } = collaboration;

  if (!document) {
    if (collaboration.status !== "offline") return <EntryEditorLoading />;
    return (
      <Box className="chapter-editor-shell">
        <CollaborationErrorOverlay
          message={collaboration.error ?? t("writing.collaborationUnavailable")}
          onReconnect={collaboration.reconnect}
          onCloseTab={props.onCloseTab}
        />
      </Box>
    );
  }

  return (
    <CollaborativeEntryEditorContent
      {...props}
      collaboration={{ ...collaboration, document }}
    />
  );
}

function CollaborativeEntryEditorContent({
  entry,
  worldInfoId,
  projectId,
  entries,
  scrollToLine,
  onScrollComplete,
  scrollRequest,
  isActive = true,
  onScrollRequestHandled,
  onCloseTab,
  collaboration,
}: EntryEditorProps & { collaboration: DocumentCollaboration }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const editorRef = useRef<Editor | null>(null);
  const rejectedContentRef = useRef<string | null>(null);
  const hasCollaborationError = Boolean(collaboration.error);
  const isCollaborationReadOnly = Boolean(collaboration.isReadOnly);

  const initialName = useMemo(() => {
    const recovered = readCollaborativeNameDraft(entry.id);
    if (!recovered) return entry.name;
    if (recovered.baseName === entry.name && recovered.name !== entry.name) {
      return recovered.name;
    }
    clearCollaborativeNameDraft(entry.id);
    return entry.name;
  }, [entry.id, entry.name]);

  const [name, setName] = useState(initialName);
  const nameRef = useRef(initialName);
  const lastSavedNameRef = useRef(entry.name);
  const [hasNameChanges, setHasNameChanges] = useState(initialName.trim() !== entry.name.trim());
  const hasNameChangesRef = useRef(initialName.trim() !== entry.name.trim());
  const [isSaving, setIsSaving] = useState(false);
  const [isSaveBlocked, setIsSaveBlocked] = useState(false);
  const savingNameRef = useRef(false);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;

  const [liveContent, setLiveContent] = useState(() =>
    collaboration.document.getText("markdown").toString(),
  );
  const deferredLiveContent = useDeferredValue(liveContent);
  const tokenCount = useMemo(() => countTokens(deferredLiveContent), [deferredLiveContent]);

  const showContentLimitToast = useCallback(
    (content: string) => {
      if (rejectedContentRef.current === content) return;
      rejectedContentRef.current = content;
      const { lineCount, characterCount } = getEditorContentLimit(content);
      toast.error(
        t("common.editorContentTooLarge", {
          lineCount,
          characterCount,
          maxLines: MAX_EDITOR_CONTENT_LINES,
          maxCharacters: MAX_EDITOR_CONTENT_CHARACTERS,
        }),
      );
    },
    [t],
  );

  const updateCaches = useCallback(
    async (updated: WorldInfoEntry) => {
      await queryClient.cancelQueries(
        { queryKey: ["world-info-entry-detail", entry.id], exact: true },
        { revert: false },
      );
      queryClient.setQueryData(["world-info-entry-detail", entry.id], updated);
      queryClient.setQueryData(
        ["world-info-entries", worldInfoId],
        (old: WorldInfoEntryBriefListResponse | undefined) => {
          if (!old) return old;
          return {
            ...old,
            items: old.items.map((item) =>
              item.id === updated.id
                ? {
                    ...item,
                    name: updated.name,
                    tokenCount: updated.tokenCount,
                  }
                : item,
            ),
          };
        },
      );
    },
    [entry.id, queryClient, worldInfoId],
  );

  const handleSave = useCallback(async () => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    collaboration.flush();
    const newName = nameRef.current.trim();
    if (newName === lastSavedNameRef.current.trim() || savingNameRef.current) return;
    if (entriesRef.current.some((item) => item.id !== entry.id && item.name === newName)) {
      toast.error(t("worldInfo.duplicateEntryName"));
      setIsSaveBlocked(true);
      return;
    }

    savingNameRef.current = true;
    setIsSaving(true);
    setIsSaveBlocked(false);
    try {
      const updated = await updateWorldInfoEntry(entry.id, { name: newName });
      lastSavedNameRef.current = updated.name;
      await updateCaches(updated);
      if (nameRef.current.trim() === updated.name.trim()) {
        clearCollaborativeNameDraft(entry.id);
      } else {
        writeCollaborativeNameDraft(entry.id, {
          name: nameRef.current,
          baseName: updated.name,
        });
      }
      const dirty = nameRef.current.trim() !== lastSavedNameRef.current.trim();
      hasNameChangesRef.current = dirty;
      setHasNameChanges(dirty);
    } catch {
      setIsSaveBlocked(true);
      toast.error(t("worldInfo.updateFailed"));
    } finally {
      savingNameRef.current = false;
      setIsSaving(false);
    }
  }, [collaboration, entry.id, hasCollaborationError, isCollaborationReadOnly, t, updateCaches]);

  const handleTitleChange = useCallback(
    (nextName: string) => {
      if (hasCollaborationError || isCollaborationReadOnly) return;
      setName(nextName);
      nameRef.current = nextName;
      setIsSaveBlocked(false);
      const dirty = nextName.trim() !== lastSavedNameRef.current.trim();
      hasNameChangesRef.current = dirty;
      setHasNameChanges(dirty);
      if (dirty) {
        writeCollaborativeNameDraft(entry.id, {
          name: nextName,
          baseName: lastSavedNameRef.current,
        });
      } else {
        clearCollaborativeNameDraft(entry.id);
      }
    },
    [entry.id, hasCollaborationError, isCollaborationReadOnly],
  );

  const handleContentChange = useCallback((markdown: string) => {
    rejectedContentRef.current = null;
    setLiveContent(markdown);
  }, []);

  useEffect(() => {
    if (hasNameChangesRef.current || entry.name === lastSavedNameRef.current) return;
    lastSavedNameRef.current = entry.name;
    nameRef.current = entry.name;
    setName(entry.name);
  }, [entry.name]);

  useEffect(() => {
    if (
      !hasNameChanges ||
      isSaving ||
      isSaveBlocked ||
      hasCollaborationError ||
      isCollaborationReadOnly
    ) {
      return;
    }
    const timer = setTimeout(() => {
      void handleSave();
    }, NAME_AUTO_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [
    handleSave,
    hasCollaborationError,
    hasNameChanges,
    isCollaborationReadOnly,
    isSaveBlocked,
    isSaving,
  ]);

  useEffect(() => {
    return () => {
      const nextName = nameRef.current.trim();
      const baseName = lastSavedNameRef.current;
      if (nextName === baseName.trim() || savingNameRef.current) return;
      if (entriesRef.current.some((item) => item.id !== entry.id && item.name === nextName)) return;
      writeCollaborativeNameDraft(entry.id, { name: nameRef.current, baseName });
      void updateWorldInfoEntry(entry.id, { name: nextName })
        .then((updated) => {
          const latest = readCollaborativeNameDraft(entry.id);
          if (latest && latest.name.trim() === updated.name.trim()) {
            clearCollaborativeNameDraft(entry.id);
          }
          void queryClient.invalidateQueries({ queryKey: ["world-info-entries", worldInfoId] });
          void queryClient.invalidateQueries({ queryKey: ["world-info-entry-detail", entry.id] });
        })
        .catch(() => {
          // Keep draft for recovery when reopened.
        });
    };
  }, [entry.id, queryClient, worldInfoId]);

  const collaborationSyncVersion = collaboration.syncVersion;
  const lastInvalidatedSyncVersionRef = useRef(collaborationSyncVersion);
  const pendingInvalidationRef = useRef(false);

  const invalidateSyncedEntry = useCallback(() => {
    if (!pendingInvalidationRef.current) return;
    pendingInvalidationRef.current = false;
    void queryClient.invalidateQueries({ queryKey: ["world-info-entries", worldInfoId] });
    void queryClient.invalidateQueries({ queryKey: ["world-info-entry-detail", entry.id] });
  }, [entry.id, queryClient, worldInfoId]);

  useEffect(() => {
    if (collaborationSyncVersion === lastInvalidatedSyncVersionRef.current) return;
    lastInvalidatedSyncVersionRef.current = collaborationSyncVersion;
    pendingInvalidationRef.current = true;
    const timer = setTimeout(invalidateSyncedEntry, 1500);
    return () => clearTimeout(timer);
  }, [collaborationSyncVersion, invalidateSyncedEntry]);

  useEffect(() => {
    return invalidateSyncedEntry;
  }, [invalidateSyncedEntry]);

  const { effectiveScrollRequest, handleHandled } = useResolvedScrollRequest(
    scrollRequest,
    scrollToLine,
    onScrollComplete,
    onScrollRequestHandled,
  );

  return (
    <MarkdownEditor
      scope="world-info"
      selectionSource={{ kind: "world-info", id: entry.id, projectId }}
      title={name}
      onTitleChange={handleTitleChange}
      content={liveContent}
      onContentChange={handleContentChange}
      onSave={handleSave}
      isSaving={isSaving}
      isSaveBlocked={isSaveBlocked}
      hasChanges={hasNameChanges}
      collaboration={collaboration}
      onCloseTab={onCloseTab}
      onContentLimitExceeded={showContentLimitToast}
      placeholder={t("worldInfo.contentPlaceholder")}
      titlePlaceholder={t("worldInfo.entryNamePlaceholder")}
      wordCount={tokenCount}
      wordCountLabel={t("worldInfo.tokenCount")}
      editorRef={editorRef}
      isLocked={false}
      scrollRequest={effectiveScrollRequest}
      isActive={isActive}
      onScrollRequestHandled={handleHandled}
    />
  );
}
