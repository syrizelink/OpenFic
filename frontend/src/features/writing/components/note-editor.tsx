import { Box, Flex, Text } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import { Lock } from "lucide-react";
import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";

import {
  CollaborationErrorOverlay,
  MarkdownEditor,
  MarkdownEditorLoading,
  type EditorScrollRequest,
  type MarkdownEditorController,
  type MarkdownEditorSelection,
} from "@/components";
import { toast } from "@/components/toast";
import { EditorPluginActions } from "@/features/plugins/editor-plugin-actions";
import {
  hasEditorEventConsumers,
  publishLocalEvent,
  registerPluginEditor,
} from "@/features/plugins/frontend-host";
import { fetchSettings } from "@/features/settings/lib/settings-api";
import {
  useDocumentCollaboration,
  type DocumentCollaboration,
} from "@/hooks/use-document-collaboration";
import { fetchNote } from "@/lib/api-client";
import {
  getEditorContentLimit,
  MAX_EDITOR_CONTENT_CHARACTERS,
  MAX_EDITOR_CONTENT_LINES,
} from "@/lib/editor-content-limits";
import { computeProseMirrorTextSelectionRange } from "@/lib/editor-selection-range";
import type { Note } from "@/lib/note.types";
import { createToastThrottler } from "@/lib/ui-utils";
import type { MarkdownEditorMode } from "@/stores";

import { useAutoSave } from "../hooks/use-auto-save";
import { useUpdateNote } from "../hooks/use-notes";
import {
  shouldShowWritingEditorLoading,
  useWritingEditorEntity,
} from "../hooks/use-writing-editor-entity";
import {
  useWritingWorkingCopy,
  type WritingDraft,
  type WritingWorkingCopyController,
} from "../hooks/use-writing-working-copy";
import {
  areWritingWorkingCopyDraftsEqual,
  getNextWritingWorkingCopyTimestamp,
  isRemoteWritingEntityNewer,
} from "../lib/writing-working-copy";
import { useTabsStore } from "../store/use-tabs-store";

const COLLAB_NOTE_TITLE_DRAFT_PREFIX = "openfic-collaboration:title-draft:note:";

interface CollaborativeTitleDraft {
  title: string;
  baseTitle: string;
}

function readCollaborativeTitleDraft(noteId: string): CollaborativeTitleDraft | null {
  try {
    const raw = window.localStorage.getItem(`${COLLAB_NOTE_TITLE_DRAFT_PREFIX}${noteId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CollaborativeTitleDraft>;
    if (typeof parsed.title === "string" && typeof parsed.baseTitle === "string") {
      return { title: parsed.title, baseTitle: parsed.baseTitle };
    }
    return null;
  } catch {
    return null;
  }
}

function writeCollaborativeTitleDraft(noteId: string, draft: CollaborativeTitleDraft): void {
  try {
    window.localStorage.setItem(
      `${COLLAB_NOTE_TITLE_DRAFT_PREFIX}${noteId}`,
      JSON.stringify(draft),
    );
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function clearCollaborativeTitleDraft(noteId: string): void {
  try {
    window.localStorage.removeItem(`${COLLAB_NOTE_TITLE_DRAFT_PREFIX}${noteId}`);
  } catch {
    // Ignore storage errors.
  }
}

interface NoteEditorProps {
  noteId: string | null;
  onCloseTab?: () => void;
  scrollTop?: number;
  projectId?: string;
  isAgentLocked?: boolean;
  onScrollPositionChange?: (noteId: string, scrollTop: number) => void;
  onNoteUpdate?: (note: Note) => void;
  onAddToConversation?: (markup: string) => void;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}

interface NoteEditorContentProps {
  collaboration?: DocumentCollaboration;
  note: Note;
  scrollTop: number;
  initialDraft: WritingDraft;
  initialDraftUpdatedAt: Date;
  workingCopy: WritingWorkingCopyController;
  onCloseTab?: () => void;
  isAgentLocked?: boolean;
  onScrollPositionChange?: (noteId: string, scrollTop: number) => void;
  onNoteUpdate?: (note: Note) => void;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}

function NoteEditorContent({
  collaboration,
  note,
  scrollTop,
  initialDraft,
  initialDraftUpdatedAt,
  workingCopy,
  onCloseTab,
  isAgentLocked: agentLocked = false,
  onScrollPositionChange,
  onNoteUpdate,
  scrollRequest = null,
  isActive = true,
  onScrollRequestHandled,
}: NoteEditorContentProps) {
  const isCollaborative = collaboration !== undefined;
  const hasCollaborationError = Boolean(collaboration?.error);
  const isCollaborationReadOnly = Boolean(collaboration?.isReadOnly);
  const isAgentLocked = !isCollaborative && agentLocked;
  const isEditorLocked = isAgentLocked || hasCollaborationError || isCollaborationReadOnly;
  const flushCollaboration = collaboration?.flush;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { mutateAsync: updateNote } = useUpdateNote(note.projectId);
  const updateTabTitle = useTabsStore((state) => state.updateTabTitle);
  const { clearWorkingCopy, persistWorkingCopy } = workingCopy;

  const showLockedToast = useMemo(
    () => createToastThrottler(t("writing.agentLockedNoteEdit")),
    [t],
  );

  const initialTitle = useMemo(() => {
    if (!isCollaborative) return initialDraft.title;
    const recovered = readCollaborativeTitleDraft(note.id);
    if (!recovered) return initialDraft.title;
    if (recovered.baseTitle === note.title && recovered.title !== note.title) {
      return recovered.title;
    }
    clearCollaborativeTitleDraft(note.id);
    return initialDraft.title;
  }, [initialDraft.title, isCollaborative, note.id, note.title]);

  const initialContent = useMemo(
    () =>
      collaboration ? collaboration.document.getText("markdown").toString() : initialDraft.content,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [collaboration?.document, initialDraft.content],
  );

  const [title, setTitle] = useState(initialTitle);
  const titleRef = useRef(initialTitle);
  const lastSavedDraftRef = useRef<WritingDraft>({
    title: note.title,
    content: note.content,
  });
  const initialHasChanges = isCollaborative
    ? lastSavedDraftRef.current.title !== initialTitle
    : !areWritingWorkingCopyDraftsEqual(initialDraft, {
        title: note.title,
        content: note.content,
      });
  const [hasChanges, setHasChanges] = useState(initialHasChanges);
  const [isSaving, setIsSaving] = useState(false);
  const savingTitleRef = useRef(false);
  const [editorContent, setEditorContent] = useState(initialContent);
  const [editor, setEditor] = useState<Editor | null>(null);
  const controllerRef = useRef<MarkdownEditorController | null>(null);
  const savedContentRef = useRef(initialContent);
  const latestDraftRef = useRef<WritingDraft>({ title: initialTitle, content: initialContent });
  const latestDraftUpdatedAtRef = useRef(initialDraftUpdatedAt);
  const hasChangesRef = useRef(initialHasChanges);
  const baseUpdatedAtRef = useRef(note.updatedAt);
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

  const persistDraft = useCallback(
    (draft: WritingDraft) => {
      latestDraftUpdatedAtRef.current = getNextWritingWorkingCopyTimestamp(
        latestDraftUpdatedAtRef.current,
      );
      if (!isCollaborative) {
        persistWorkingCopy(draft, baseUpdatedAtRef.current, latestDraftUpdatedAtRef.current);
      }
    },
    [isCollaborative, persistWorkingCopy],
  );

  const handleSave = useCallback(async () => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    if (isAgentLocked) {
      showLockedToast();
      return;
    }

    if (flushCollaboration) {
      flushCollaboration();
      const titleToSave = titleRef.current;
      if (titleToSave === lastSavedDraftRef.current.title || savingTitleRef.current) return;
      savingTitleRef.current = true;
      setIsSaving(true);
      try {
        const updatedNote = await updateNote({
          noteId: note.id,
          data: { title: titleToSave },
        });
        lastSavedDraftRef.current = {
          ...lastSavedDraftRef.current,
          title: updatedNote.title,
        };
        baseUpdatedAtRef.current = updatedNote.updatedAt;
        if (titleRef.current === updatedNote.title) {
          clearCollaborativeTitleDraft(note.id);
        } else {
          writeCollaborativeTitleDraft(note.id, {
            title: titleRef.current,
            baseTitle: updatedNote.title,
          });
        }
        updateTabTitle(`note:${updatedNote.id}`, titleRef.current);
        const isDirty = titleRef.current !== lastSavedDraftRef.current.title;
        hasChangesRef.current = isDirty;
        setHasChanges(isDirty);
      } catch {
        const isDirty = titleRef.current !== lastSavedDraftRef.current.title;
        hasChangesRef.current = isDirty;
        setHasChanges(isDirty);
      } finally {
        savingTitleRef.current = false;
        setIsSaving(false);
      }
      return;
    }

    const draftToSave = latestDraftRef.current;
    const draftUpdatedAt = latestDraftUpdatedAtRef.current;
    const titleChanged = draftToSave.title !== lastSavedDraftRef.current.title;
    const contentLimit = getEditorContentLimit(draftToSave.content);
    if (!contentLimit.isWithinLimit) {
      persistWorkingCopy(draftToSave, baseUpdatedAtRef.current, draftUpdatedAt);
      hasChangesRef.current = true;
      setHasChanges(true);
      showContentLimitToast(draftToSave.content);
      return;
    }
    rejectedContentRef.current = null;

    setIsSaving(true);
    try {
      persistWorkingCopy(draftToSave, baseUpdatedAtRef.current, draftUpdatedAt);
      const updatedNote = await updateNote({
        noteId: note.id,
        data: {
          title: draftToSave.title,
          content: draftToSave.content,
        },
      });
      lastSavedDraftRef.current = {
        title: updatedNote.title,
        content: updatedNote.content,
      };
      baseUpdatedAtRef.current = updatedNote.updatedAt;
      void clearWorkingCopy(draftToSave, draftUpdatedAt);
      updateTabTitle(`note:${updatedNote.id}`, latestDraftRef.current.title, {
        preserveCustomTitle: !titleChanged,
      });
      onNoteUpdate?.(updatedNote);
      const isDirty = !areWritingWorkingCopyDraftsEqual(
        latestDraftRef.current,
        lastSavedDraftRef.current,
      );
      hasChangesRef.current = isDirty;
      setHasChanges(isDirty);
    } catch {
      hasChangesRef.current = true;
      setHasChanges(true);
    } finally {
      setIsSaving(false);
    }
  }, [
    clearWorkingCopy,
    flushCollaboration,
    hasCollaborationError,
    isAgentLocked,
    isCollaborationReadOnly,
    note.id,
    onNoteUpdate,
    persistWorkingCopy,
    showContentLimitToast,
    showLockedToast,
    updateNote,
    updateTabTitle,
  ]);

  useEffect(() => {
    titleRef.current = title;
  }, [title]);

  useEffect(() => {
    if (
      isCollaborative ||
      hasChanges ||
      !isRemoteWritingEntityNewer(note.updatedAt, baseUpdatedAtRef.current)
    ) {
      return;
    }

    const draft = { title: note.title, content: note.content ?? "" };
    latestDraftRef.current = draft;
    savedContentRef.current = draft.content;
    setEditorContent(draft.content);
    lastSavedDraftRef.current = draft;
    baseUpdatedAtRef.current = note.updatedAt;
    latestDraftUpdatedAtRef.current = new Date(note.updatedAt);

    if (title !== draft.title) {
      titleRef.current = note.title;
      queueMicrotask(() => {
        setTitle(draft.title);
        updateTabTitle(`note:${note.id}`, note.title, { preserveCustomTitle: true });
        onNoteUpdate?.(note);
      });
    }
  }, [
    isCollaborative,
    note,
    note.title,
    note.content,
    note.id,
    note.updatedAt,
    hasChanges,
    onNoteUpdate,
    title,
    updateTabTitle,
  ]);

  useEffect(() => {
    if (!isCollaborative || titleRef.current !== lastSavedDraftRef.current.title) return;
    if (isRemoteWritingEntityNewer(note.updatedAt, baseUpdatedAtRef.current)) {
      titleRef.current = note.title;
      lastSavedDraftRef.current = { ...lastSavedDraftRef.current, title: note.title };
      baseUpdatedAtRef.current = note.updatedAt;
      setTitle(note.title);
      updateTabTitle(`note:${note.id}`, note.title, { preserveCustomTitle: true });
    }
  }, [isCollaborative, note.id, note.title, note.updatedAt, updateTabTitle]);

  const collaborationSyncVersion = collaboration?.syncVersion ?? 0;
  const lastInvalidatedSyncVersionRef = useRef(collaborationSyncVersion);
  const pendingNoteInvalidationRef = useRef(false);

  const invalidateSyncedNote = useCallback(() => {
    if (!pendingNoteInvalidationRef.current) return;
    pendingNoteInvalidationRef.current = false;
    void queryClient.invalidateQueries({ queryKey: ["notes", note.projectId] });
    void queryClient.invalidateQueries({ queryKey: ["note", note.id] });
  }, [note.id, note.projectId, queryClient]);

  useEffect(() => {
    if (!isCollaborative || collaborationSyncVersion === lastInvalidatedSyncVersionRef.current) {
      return;
    }
    lastInvalidatedSyncVersionRef.current = collaborationSyncVersion;
    pendingNoteInvalidationRef.current = true;
    const timer = setTimeout(invalidateSyncedNote, 1500);
    return () => clearTimeout(timer);
  }, [collaborationSyncVersion, invalidateSyncedNote, isCollaborative]);

  useEffect(() => {
    return invalidateSyncedNote;
  }, [invalidateSyncedNote]);

  useEffect(() => {
    return () => {
      if (!hasChangesRef.current) return;
      if (!isCollaborative) {
        persistWorkingCopy(
          latestDraftRef.current,
          baseUpdatedAtRef.current,
          latestDraftUpdatedAtRef.current,
        );
        return;
      }
      const titleToSave = titleRef.current;
      const baseTitle = lastSavedDraftRef.current.title;
      if (titleToSave !== baseTitle) {
        writeCollaborativeTitleDraft(note.id, { title: titleToSave, baseTitle });
        if (!savingTitleRef.current && titleToSave.trim()) {
          savingTitleRef.current = true;
          void updateNote({ noteId: note.id, data: { title: titleToSave } })
            .then((updatedNote) => {
              const latest = readCollaborativeTitleDraft(note.id);
              if (latest && latest.title === updatedNote.title) {
                clearCollaborativeTitleDraft(note.id);
              }
            })
            .catch(() => {
              // Keep local title draft for recovery when reopened.
            })
            .finally(() => {
              savingTitleRef.current = false;
            });
        }
      }
    };
  }, [isCollaborative, note.id, persistWorkingCopy, updateNote]);

  const hasUnsavedChanges = hasChanges || (collaboration?.hasPendingChanges ?? false);
  useAutoSave({
    onSave: handleSave,
    hasChanges: hasUnsavedChanges,
    enabled: !isEditorLocked,
    interval: 3000,
  });

  const handleTitleChange = (newTitle: string) => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    if (isAgentLocked) {
      showLockedToast();
      return;
    }
    setTitle(newTitle);
    titleRef.current = newTitle;
    const draft = { title: newTitle, content: savedContentRef.current };
    latestDraftRef.current = draft;
    const isDirty = isCollaborative
      ? draft.title !== lastSavedDraftRef.current.title
      : !areWritingWorkingCopyDraftsEqual(draft, lastSavedDraftRef.current);
    hasChangesRef.current = isDirty;
    setHasChanges(isDirty);
    if (isCollaborative) {
      if (isDirty) {
        writeCollaborativeTitleDraft(note.id, {
          title: draft.title,
          baseTitle: lastSavedDraftRef.current.title,
        });
      } else {
        clearCollaborativeTitleDraft(note.id);
      }
    } else if (isDirty) {
      persistDraft(draft);
    }
    updateTabTitle(`note:${note.id}`, newTitle);
  };

  const handleContentChange = useCallback(
    (markdown: string) => {
      rejectedContentRef.current = null;
      savedContentRef.current = markdown;
      setEditorContent(markdown);
      const draft = { title: titleRef.current, content: markdown };
      latestDraftRef.current = draft;
      if (isCollaborative) return;
      const isDirty = !areWritingWorkingCopyDraftsEqual(draft, lastSavedDraftRef.current);
      hasChangesRef.current = isDirty;
      setHasChanges(isDirty);
      if (isDirty) {
        persistDraft(draft);
      }
    },
    [isCollaborative, persistDraft],
  );

  const handleScrollPositionChange = useCallback(
    (nextScrollTop: number) => {
      onScrollPositionChange?.(note.id, nextScrollTop);
    },
    [note.id, onScrollPositionChange],
  );

  const handlePluginSelectionChange = useCallback((selection: MarkdownEditorSelection) => {
    if (hasEditorEventConsumers()) publishLocalEvent("editor.selection", selection);
  }, []);

  useEffect(() => {
    const read = () => {
      const controller = controllerRef.current;
      const mode = controller?.getMode() ?? "edit";
      const selection =
        controller?.getSelection() ??
        (editor
          ? {
              from: editor.state.selection.from,
              to: editor.state.selection.to,
              text: editor.state.doc.textBetween(
                editor.state.selection.from,
                editor.state.selection.to,
                "\n",
              ),
              ...computeProseMirrorTextSelectionRange(
                editor.state.doc,
                editor.state.selection.from,
                editor.state.selection.to,
              ),
            }
          : {
              from: 0,
              to: 0,
              text: "",
              start: { line: 1, column: 1 },
              end: { line: 1, column: 1 },
              characterCount: 0,
            });
      return {
        kind: "note",
        id: note.id,
        projectId: note.projectId,
        title: titleRef.current,
        content: controller?.getContent() ?? savedContentRef.current,
        locked: isEditorLocked || note.isLocked || mode === "read",
        mode,
        selection,
      } as const;
    };
    const dispose = registerPluginEditor({
      read,
      run: async (action, params) => {
        if (action === "setMode") {
          const nextMode = String(params.mode ?? "");
          if (nextMode !== "edit" && nextMode !== "source" && nextMode !== "read") {
            throw new Error(`Invalid markdown editor mode: ${nextMode}`);
          }
          controllerRef.current?.setMode(nextMode as MarkdownEditorMode);
          return null;
        }
        const mode = controllerRef.current?.getMode() ?? "edit";
        if (isEditorLocked || note.isLocked || mode === "read") {
          throw new Error(mode === "read" ? "Note is in read-only mode" : "Note is locked");
        }
        if (action === "save") {
          controllerRef.current?.flush();
          await handleSave();
          return null;
        }
        if (action === "setContent") {
          const text = String(params.text ?? "");
          if (controllerRef.current) {
            controllerRef.current.setContent(text);
          } else if (isCollaborative && editor) {
            editor.commands.setContent(text, { contentType: "markdown" });
          } else {
            handleContentChange(text);
          }
        } else if (action === "insert") {
          const text = String(params.text ?? "");
          if (controllerRef.current) {
            controllerRef.current.insertText(text);
          } else if (isCollaborative && editor) {
            editor.commands.setContent(savedContentRef.current + text, {
              contentType: "markdown",
            });
          } else {
            handleContentChange(savedContentRef.current + text);
          }
        } else {
          throw new Error(`Note editor does not support ${action}`);
        }
        return null;
      },
    });
    return () => {
      dispose();
    };
  }, [
    editor,
    note.id,
    note.projectId,
    note.isLocked,
    isCollaborative,
    isEditorLocked,
    handleSave,
    handleContentChange,
  ]);

  const lockedBanner = note.isLocked ? (
    <Flex
      px="4"
      py="2"
      align="center"
      gap="2"
      style={{
        background: "var(--yellow-a3)",
        borderBottom: "1px solid var(--yellow-a5)",
      }}
    >
      <Lock
        size={14}
        style={{ color: "var(--yellow-10)" }}
      />
      <Text
        size="1"
        style={{ color: "var(--yellow-10)" }}
      >
        {t("writing.noteLocked")}
      </Text>
    </Flex>
  ) : undefined;

  const renderToolbarActions = useCallback(
    (
      placement: Parameters<NonNullable<Parameters<typeof MarkdownEditor>[0]["toolbarActions"]>>[0],
    ) => (
      <EditorPluginActions
        placement={placement}
        context={{ projectId: note.projectId, noteId: note.id, kind: "note" }}
      />
    ),
    [note.id, note.projectId],
  );

  return (
    <MarkdownEditor
      scope="note"
      title={title}
      onTitleChange={handleTitleChange}
      content={editorContent}
      onContentChange={handleContentChange}
      onSave={handleSave}
      isSaving={isSaving}
      hasChanges={hasChanges}
      isLocked={isAgentLocked}
      onLockedAction={showLockedToast}
      collaboration={collaboration}
      onCloseTab={onCloseTab}
      onContentLimitExceeded={showContentLimitToast}
      placeholder={t("writing.noteContentPlaceholder")}
      lockedBanner={lockedBanner}
      controllerRef={controllerRef}
      onEditorChange={setEditor}
      onSelectionChange={handlePluginSelectionChange}
      shouldEmitSelectionChange={hasEditorEventConsumers}
      selectionSource={{ kind: "note", id: note.id, projectId: note.projectId }}
      toolbarActions={renderToolbarActions}
      scrollTop={scrollTop}
      onScrollPositionChange={handleScrollPositionChange}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}

function NoteEditorLoading() {
  return <MarkdownEditorLoading scope="note" />;
}

export function NoteEditor(props: NoteEditorProps) {
  const { t } = useTranslation();
  const { data } = useWritingEditorEntity({
    type: "note",
    entityId: props.noteId,
    fetchEntity: fetchNote,
  });
  const { data: editorSettings } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });

  if (!props.noteId) {
    return (
      <Flex
        align="center"
        justify="center"
        style={{ flex: 1, minHeight: 0 }}
      >
        <Text
          color="gray"
          size="3"
        >
          {t("writing.selectNote")}
        </Text>
      </Flex>
    );
  }

  if (shouldShowWritingEditorLoading(data) || !editorSettings) {
    return <NoteEditorLoading />;
  }

  if (editorSettings.humanAiCollaboration) {
    return (
      <CollaborativeNoteEditor
        key={`collaboration:${data.entity.id}`}
        note={data.entity}
        scrollTop={props.scrollTop ?? 0}
        initialDraft={data.draft}
        initialDraftUpdatedAt={data.draftUpdatedAt}
        onCloseTab={props.onCloseTab}
        onScrollPositionChange={props.onScrollPositionChange}
        onNoteUpdate={props.onNoteUpdate}
        scrollRequest={props.scrollRequest}
        isActive={props.isActive}
        onScrollRequestHandled={props.onScrollRequestHandled}
      />
    );
  }

  // Background refetches must not remount the editor with an older draft snapshot.
  return (
    <NoteEditorWorkingCopy
      key={data.entity.id}
      note={data.entity}
      scrollTop={props.scrollTop ?? 0}
      initialDraft={data.draft}
      initialDraftUpdatedAt={data.draftUpdatedAt}
      onCloseTab={props.onCloseTab}
      isAgentLocked={props.isAgentLocked ?? false}
      onScrollPositionChange={props.onScrollPositionChange}
      onNoteUpdate={props.onNoteUpdate}
      scrollRequest={props.scrollRequest}
      isActive={props.isActive}
      onScrollRequestHandled={props.onScrollRequestHandled}
    />
  );
}

function NoteEditorWorkingCopy({
  collaboration,
  note,
  scrollTop,
  initialDraft,
  initialDraftUpdatedAt,
  onCloseTab,
  isAgentLocked,
  onScrollPositionChange,
  onNoteUpdate,
  scrollRequest,
  isActive,
  onScrollRequestHandled,
}: Omit<NoteEditorContentProps, "workingCopy">) {
  const workingCopy = useWritingWorkingCopy({
    type: "note",
    entityId: note.id,
  });

  return (
    <NoteEditorContent
      collaboration={collaboration}
      note={note}
      scrollTop={scrollTop}
      initialDraft={initialDraft}
      initialDraftUpdatedAt={initialDraftUpdatedAt}
      workingCopy={workingCopy}
      onCloseTab={onCloseTab}
      isAgentLocked={isAgentLocked}
      onScrollPositionChange={onScrollPositionChange}
      onNoteUpdate={onNoteUpdate}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}

function CollaborativeNoteEditor(
  props: Omit<NoteEditorContentProps, "workingCopy" | "collaboration"> & {
    onCloseTab?: () => void;
  },
) {
  const { t } = useTranslation();
  const [hasLocalDraft] = useState(
    () =>
      !areWritingWorkingCopyDraftsEqual(
        { title: props.note.title, content: props.note.content },
        props.initialDraft,
      ),
  );
  if (hasLocalDraft) {
    return (
      <Flex p="5">
        <Text>{t("writing.collaborationDraft")}</Text>
      </Flex>
    );
  }
  return <ConnectedNoteEditor {...props} />;
}

function ConnectedNoteEditor({
  onCloseTab,
  ...props
}: Omit<NoteEditorContentProps, "workingCopy" | "collaboration"> & {
  onCloseTab?: () => void;
}) {
  const { t } = useTranslation();
  const collaboration = useDocumentCollaboration("note", props.note.id);
  const { document } = collaboration;
  if (!document) {
    if (collaboration.status !== "offline") return <NoteEditorLoading />;
    return (
      <Box className="chapter-editor-shell">
        <CollaborationErrorOverlay
          message={collaboration.error ?? t("writing.collaborationUnavailable")}
          onReconnect={collaboration.reconnect}
          onCloseTab={onCloseTab}
        />
      </Box>
    );
  }
  return (
    <NoteEditorWorkingCopy
      {...props}
      onCloseTab={onCloseTab}
      collaboration={{ ...collaboration, document }}
    />
  );
}
