import { Box, Button, Flex, Text } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Collaboration from "@tiptap/extension-collaboration";
import { useEditor, EditorContent } from "@tiptap/react";
import { isAxiosError } from "axios";
import { AtSign } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { useTranslation } from "react-i18next";
import wordsCountModule from "words-count";

import {
  CollaborationErrorOverlay,
  ContextMenu,
  EditorToolbar,
  Spinner,
  TitleInput,
  toast,
  type EditorScrollRequest,
} from "@/components";
import { shouldHandleScopedEditorHotkey } from "@/components/editor-shortcuts";
import { EditorStatusBar, type ChapterEditorMode } from "@/components/editor-status-bar";
import { FindReplacePanel } from "@/components/find-replace-panel";
import {
  buildChapterMentionTag,
  buildLineRangeMentionTag,
} from "@/features/assistant/lib/mention-text";
import { EditorPluginActions } from "@/features/plugins/editor-plugin-actions";
import {
  registerPluginEditor,
  publishLocalEvent,
  hasEditorEventConsumers,
} from "@/features/plugins/frontend-host";
import { registerSelectionRangeProvider } from "@/features/plugins/selection";
import { fetchSettings } from "@/features/settings/lib/settings-api";
import { useCollaborationScrollAnchor } from "@/hooks/use-collaboration-scroll-anchor";
import { useScrollbarAutoHide } from "@/hooks/use-scrollbar-auto-hide";
import { fetchChapter } from "@/lib/api-client";
import type { Chapter } from "@/lib/chapter.types";
import {
  getEditorContentLimit,
  MAX_EDITOR_CONTENT_CHARACTERS,
  MAX_EDITOR_CONTENT_LINES,
} from "@/lib/editor-content-limits";
import {
  computeProseMirrorTextSelectionRange,
  resolveEditorPositionsFromDomRange,
} from "@/lib/editor-selection-range";
import { htmlToNewlines, newlinesToHtml } from "@/lib/html-utils";
import { createToastThrottler } from "@/lib/ui-utils";

import { useAutoSave } from "../hooks/use-auto-save";
import {
  useChapterCollaboration,
  type ChapterCollaboration,
} from "../hooks/use-chapter-collaboration";
import { useUpdateChapter } from "../hooks/use-chapters";
import {
  shouldShowWritingEditorLoading,
  useWritingEditorEntity,
  type WritingEditorEntityResult,
} from "../hooks/use-writing-editor-entity";
import {
  useWritingWorkingCopy,
  type WritingDraft,
  type WritingWorkingCopyController,
} from "../hooks/use-writing-working-copy";
import { createChapterEditorDraft, isChapterEditorDraftDirty } from "../lib/chapter-editor-draft";
import {
  createCollaborationContentLimitExtension,
  createEditorExtensions,
} from "../lib/editor-config";
import {
  getNextWritingWorkingCopyTimestamp,
  isRemoteWritingEntityNewer,
} from "../lib/writing-working-copy";
import { useTabsStore } from "../store/use-tabs-store";

const MANUAL_SAVE_EVENT = "openfic:chapter-editor-manual-save";
const COLLAB_TITLE_DRAFT_PREFIX = "openfic-collaboration:title-draft:";

interface CollaborativeTitleDraft {
  title: string;
  baseTitle: string;
}

function readCollaborativeTitleDraft(chapterId: string): CollaborativeTitleDraft | null {
  try {
    const raw = window.localStorage.getItem(`${COLLAB_TITLE_DRAFT_PREFIX}${chapterId}`);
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

function writeCollaborativeTitleDraft(chapterId: string, draft: CollaborativeTitleDraft): void {
  try {
    window.localStorage.setItem(`${COLLAB_TITLE_DRAFT_PREFIX}${chapterId}`, JSON.stringify(draft));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function clearCollaborativeTitleDraft(chapterId: string): void {
  try {
    window.localStorage.removeItem(`${COLLAB_TITLE_DRAFT_PREFIX}${chapterId}`);
  } catch {
    // Ignore storage errors.
  }
}

interface WordsCountModule {
  wordsCount: (text: string) => number;
}

const wordsCount = (wordsCountModule as unknown as WordsCountModule).wordsCount;

function getLineNumberDigits(lineCount: number): number {
  return String(Math.max(lineCount, 1)).length;
}

interface ChapterEditorProps {
  chapterId: string | null;
  initialChapterData?: WritingEditorEntityResult<Chapter> | null;
  onCloseTab?: () => void;
  scrollTop?: number;
  onChapterUpdate?: (chapter: Chapter) => void;
  onScrollPositionChange?: (chapterId: string, scrollTop: number) => void;
  onEnterReadMode?: (snapshot: {
    chapter: Chapter;
    serverChapter?: Chapter;
    scrollTop: number;
  }) => void;
  isEnteringReadMode?: boolean;
  onAddToConversation?: (markup: string) => void;
  isAgentLocked?: boolean;
  onSelectionChange?: (hasSelection: boolean) => void;
  addSelectionToConversationRef?: React.MutableRefObject<(() => void) | null>;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}

interface ChapterEditorContentProps {
  collaboration?: ChapterCollaboration;
  chapter: Chapter;
  scrollTop: number;
  initialDraft: WritingDraft;
  initialDraftUpdatedAt: Date;
  workingCopy: WritingWorkingCopyController;
  onCloseTab?: () => void;
  onChapterUpdate?: (chapter: Chapter) => void;
  onScrollPositionChange?: (chapterId: string, scrollTop: number) => void;
  onEnterReadMode?: (snapshot: {
    chapter: Chapter;
    serverChapter?: Chapter;
    scrollTop: number;
  }) => void;
  isEnteringReadMode?: boolean;
  onAddToConversation?: (markup: string) => void;
  isAgentLocked?: boolean;
  onSelectionChange?: (hasSelection: boolean) => void;
  addSelectionToConversationRef?: React.MutableRefObject<(() => void) | null>;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}

function ChapterEditorContent({
  chapter,
  scrollTop,
  initialDraft,
  initialDraftUpdatedAt,
  workingCopy,
  onCloseTab,
  onChapterUpdate,
  onScrollPositionChange,
  onEnterReadMode,
  isEnteringReadMode = false,
  onAddToConversation,
  isAgentLocked: agentLocked = false,
  collaboration,
  onSelectionChange,
  addSelectionToConversationRef,
  scrollRequest = null,
  isActive = true,
  onScrollRequestHandled,
}: ChapterEditorContentProps) {
  const isCollaborative = collaboration !== undefined;
  const sharedDocument = collaboration?.document;
  const hasCollaborationError = Boolean(collaboration?.error);
  const isCollaborationReadOnly = Boolean(collaboration?.isReadOnly);
  const isAgentLocked = !isCollaborative && agentLocked;
  const isEditorLocked = isAgentLocked || hasCollaborationError || isCollaborationReadOnly;
  const flushCollaboration = collaboration?.flush;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { mutateAsync: updateChapter } = useUpdateChapter();
  const { containerRef, scrollbarProps } = useScrollbarAutoHide();
  const shellRef = useRef<HTMLDivElement>(null);
  const editorContentRef = useRef<HTMLDivElement>(null);
  const initialScrollTopRef = useRef(scrollTop);
  const latestScrollTopRef = useRef(scrollTop);
  const scrollPositionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHandledScrollSeqRef = useRef(0);
  const positionedScrollSeqRef = useRef(0);
  const skipInitialScrollRestoreRef = useRef(Boolean(scrollRequest));
  const updateTabTitle = useTabsStore((state) => state.updateTabTitle);
  const { clearWorkingCopy, persistWorkingCopy } = workingCopy;

  const { data: settings } = useQuery({
    queryKey: ["settings"],
    queryFn: fetchSettings,
  });
  const showLineNumbers = settings?.editorShowLineNumbers ?? false;
  const autoIndentRef = useRef(settings?.editorAutoIndent ?? false);
  const autoConvertPunctuationRef = useRef(settings?.editorAutoConvertPunctuation ?? false);
  const autoPairSymbolsRef = useRef(settings?.editorAutoPairSymbols ?? false);

  useEffect(() => {
    autoIndentRef.current = settings?.editorAutoIndent ?? false;
    autoConvertPunctuationRef.current = settings?.editorAutoConvertPunctuation ?? false;
    autoPairSymbolsRef.current = settings?.editorAutoPairSymbols ?? false;
  }, [
    settings?.editorAutoIndent,
    settings?.editorAutoConvertPunctuation,
    settings?.editorAutoPairSymbols,
  ]);

  const initialTitle = useMemo(() => {
    if (!isCollaborative) return initialDraft.title;
    const recovered = readCollaborativeTitleDraft(chapter.id);
    if (!recovered) return initialDraft.title;
    if (recovered.baseTitle === chapter.title && recovered.title !== chapter.title) {
      return recovered.title;
    }
    clearCollaborativeTitleDraft(chapter.id);
    return initialDraft.title;
  }, [chapter.id, chapter.title, initialDraft.title, isCollaborative]);
  const [title, setTitle] = useState(initialTitle);
  const titleRef = useRef(initialTitle);
  const lastSavedDraftRef = useRef(
    createChapterEditorDraft({
      title: chapter.title,
      content: chapter.content,
    }),
  );
  const initialHasChanges = isCollaborative
    ? lastSavedDraftRef.current.title !== initialTitle
    : isChapterEditorDraftDirty(lastSavedDraftRef.current, initialDraft);
  const [hasChanges, setHasChanges] = useState(initialHasChanges);
  const [isSaving, setIsSaving] = useState(false);
  const savingTitleRef = useRef(false);
  const hasUnsavedChanges = hasChanges || (collaboration?.hasPendingChanges ?? false);
  const [findReplaceMode, setFindReplaceMode] = useState<"closed" | "find" | "replace">("closed");
  const [findFocusTrigger, setFindFocusTrigger] = useState(0);
  const [wordCount, setWordCount] = useState(() => wordsCount(initialDraft.content));
  const [lineNumberDigits, setLineNumberDigits] = useState(1);
  const latestDraftRef = useRef(
    createChapterEditorDraft({ title: initialTitle, content: initialDraft.content }),
  );
  const latestDraftUpdatedAtRef = useRef(initialDraftUpdatedAt);
  const hasChangesRef = useRef(initialHasChanges);
  const baseUpdatedAtRef = useRef(chapter.updatedAt);

  const showLockedToast = useMemo(
    () => createToastThrottler(t("writing.agentLockedChapterEdit")),
    [t],
  );
  const rejectedContentRef = useRef<string | null>(null);

  const showContentLimitToast = useCallback(
    (content: string) => {
      if (rejectedContentRef.current === content) return false;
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
      return true;
    },
    [t],
  );

  const openFind = useCallback(() => {
    if (hasCollaborationError) return;
    if (isAgentLocked) {
      showLockedToast();
      return;
    }
    setFindReplaceMode("find");
    setFindFocusTrigger((count) => count + 1);
  }, [hasCollaborationError, isAgentLocked, showLockedToast]);

  const openReplace = useCallback(() => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    if (isAgentLocked) {
      showLockedToast();
      return;
    }
    setFindReplaceMode("replace");
    setFindFocusTrigger((count) => count + 1);
  }, [hasCollaborationError, isAgentLocked, isCollaborationReadOnly, showLockedToast]);

  const flushScrollPosition = useCallback(() => {
    if (scrollPositionTimerRef.current) {
      clearTimeout(scrollPositionTimerRef.current);
      scrollPositionTimerRef.current = null;
    }
    const scrollPosition = containerRef.current?.scrollTop ?? latestScrollTopRef.current;
    latestScrollTopRef.current = scrollPosition;
    onScrollPositionChange?.(chapter.id, scrollPosition);
  }, [chapter.id, containerRef, onScrollPositionChange]);

  const handleEditorScroll = useCallback(() => {
    const scrollPosition = containerRef.current?.scrollTop;
    if (scrollPosition === undefined) return;

    latestScrollTopRef.current = scrollPosition;
    if (scrollPositionTimerRef.current) return;

    scrollPositionTimerRef.current = setTimeout(() => {
      scrollPositionTimerRef.current = null;
      onScrollPositionChange?.(chapter.id, latestScrollTopRef.current);
    }, 250);
  }, [chapter.id, containerRef, onScrollPositionChange]);

  useEffect(() => {
    return flushScrollPosition;
  }, [flushScrollPosition]);

  const persistDraft = useCallback(
    (draft: WritingDraft) => {
      latestDraftUpdatedAtRef.current = getNextWritingWorkingCopyTimestamp(
        latestDraftUpdatedAtRef.current,
      );
      if (!isCollaborative)
        persistWorkingCopy(draft, baseUpdatedAtRef.current, latestDraftUpdatedAtRef.current);
    },
    [persistWorkingCopy, isCollaborative],
  );

  const updateDirtyState = useCallback(
    (nextTitle: string, nextHtmlContent: string) => {
      const nextDraft = createChapterEditorDraft({
        title: nextTitle,
        content: htmlToNewlines(nextHtmlContent),
      });
      const isDirty = isCollaborative
        ? lastSavedDraftRef.current.title !== nextDraft.title
        : isChapterEditorDraftDirty(lastSavedDraftRef.current, nextDraft);
      latestDraftRef.current = nextDraft;
      hasChangesRef.current = isDirty;
      setHasChanges(isDirty);
      if (isCollaborative) {
        if (isDirty) {
          writeCollaborativeTitleDraft(chapter.id, {
            title: nextDraft.title,
            baseTitle: lastSavedDraftRef.current.title,
          });
        } else {
          clearCollaborativeTitleDraft(chapter.id);
        }
      } else if (isDirty) {
        persistDraft(nextDraft);
      }
      return { draft: nextDraft, isDirty };
    },
    [chapter.id, persistDraft, isCollaborative],
  );

  const syncDirtyStateFromEditor = useCallback(
    (editorInstance: { getHTML: () => string }) => {
      return updateDirtyState(titleRef.current, editorInstance.getHTML());
    },
    [updateDirtyState],
  );

  const editorExtensions = useMemo(
    () =>
      createEditorExtensions({
        placeholder: t("writing.contentPlaceholder"),
        autoIndent: () => autoIndentRef.current,
        autoConvertPunctuation: () => autoConvertPunctuationRef.current,
        autoPairSymbols: () => autoPairSymbolsRef.current,
        shortcuts: {
          onFind: openFind,
          onReplace: openReplace,
          onSave: () => {
            window.dispatchEvent(new Event(MANUAL_SAVE_EVENT));
          },
        },
      }),
    [openFind, openReplace, t],
  );
  const collaborationContentLimitExtension = useMemo(
    () =>
      createCollaborationContentLimitExtension((content) => {
        showContentLimitToast(content);
      }),
    [showContentLimitToast],
  );
  const initialContentRef = useRef(
    initialDraft.content ? newlinesToHtml(initialDraft.content, true) : "",
  );

  const editor = useEditor({
    extensions: sharedDocument
      ? [
          ...editorExtensions.filter(
            (extension) => extension.name !== "undoRedo" && extension.name !== "history",
          ),
          collaborationContentLimitExtension,
          Collaboration.configure({ document: sharedDocument }),
        ]
      : editorExtensions,
    editable: !isEditorLocked,
    content: sharedDocument ? undefined : initialContentRef.current,
    parseOptions: { preserveWhitespace: "full" },
    onUpdate: ({ editor }) => {
      if (isEditorLocked) return;
      rejectedContentRef.current = null;
      syncDirtyStateFromEditor(editor);
      setLineNumberDigits(getLineNumberDigits(editor.state.doc.childCount));
      setWordCount(wordsCount(editor.getText()));
    },
    onCreate: ({ editor }) => {
      setLineNumberDigits(getLineNumberDigits(editor.state.doc.childCount));
      setWordCount(wordsCount(editor.getText()));
    },
  });

  const isRemoteChapterTransaction = useCallback(
    (transaction: { getMeta: (key: string) => unknown }) => {
      const meta = transaction.getMeta("y-sync$") as
        | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
        | undefined;
      return Boolean(meta?.isChangeOrigin && !meta.isUndoRedoOperation);
    },
    [],
  );

  useCollaborationScrollAnchor({
    editor,
    scrollContainerRef: containerRef,
    enabled: isCollaborative,
    isRemoteTransaction: isRemoteChapterTransaction,
  });

  useLayoutEffect(() => {
    if (scrollRequest && lastHandledScrollSeqRef.current !== scrollRequest.seq) {
      skipInitialScrollRestoreRef.current = true;
    }
  }, [scrollRequest]);

  useLayoutEffect(() => {
    if (!editor || skipInitialScrollRestoreRef.current) return;
    const targetScrollTop = initialScrollTopRef.current;
    if (targetScrollTop <= 0) return;

    const container = containerRef.current;
    if (!container) return;

    let done = false;
    let frameId: number | null = null;
    let observer: ResizeObserver | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      done = true;
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
        frameId = null;
      }
      observer?.disconnect();
      observer = null;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      container.removeEventListener("wheel", handleUserInteract);
      container.removeEventListener("pointerdown", handleUserInteract);
      container.removeEventListener("touchstart", handleUserInteract);
    };

    const handleUserInteract = () => {
      cleanup();
    };

    const tryRestore = (allowClamp: boolean) => {
      if (done) return;
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      if (maxScrollTop >= targetScrollTop || allowClamp) {
        const restoredScrollTop = Math.min(targetScrollTop, maxScrollTop);
        container.scrollTop = restoredScrollTop;
        latestScrollTopRef.current = restoredScrollTop;
        if (restoredScrollTop !== targetScrollTop) {
          onScrollPositionChange?.(chapter.id, restoredScrollTop);
        }
        cleanup();
      }
    };

    container.addEventListener("wheel", handleUserInteract, { passive: true });
    container.addEventListener("pointerdown", handleUserInteract, { passive: true });
    container.addEventListener("touchstart", handleUserInteract, { passive: true });

    // Try synchronously before paint first so there is zero flash to scrollTop = 0.
    tryRestore(false);
    if (!done) {
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        tryRestore(false);
      });
      const contentEl = editorContentRef.current;
      if (contentEl && typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          tryRestore(false);
        });
        observer.observe(contentEl);
      }
      timeoutId = setTimeout(() => {
        tryRestore(true);
      }, 1500);
    }

    return cleanup;
  }, [chapter.id, containerRef, editor, onScrollPositionChange]);

  useLayoutEffect(() => {
    if (!editor || !scrollRequest || scrollRequest.line < 1 || !isActive) return;
    if (lastHandledScrollSeqRef.current === scrollRequest.seq) return;

    const container = containerRef.current;
    if (!container) return;

    let frameId: number | null = null;
    let cancelled = false;

    const attemptScroll = (commitAfterAsync = false): boolean => {
      if (cancelled || editor.isDestroyed) return true;
      if (container.clientHeight <= 0 || !editor.view.dom.isConnected) {
        return false;
      }

      const childCount = editor.state.doc.childCount;
      if (childCount === 0) {
        positionedScrollSeqRef.current = scrollRequest.seq;
        if (commitAfterAsync) {
          lastHandledScrollSeqRef.current = scrollRequest.seq;
          onScrollRequestHandled?.(scrollRequest.seq);
        }
        return true;
      }
      if (
        isCollaborative &&
        chapter.content.trim().length > 0 &&
        childCount <= 1 &&
        editor.state.doc.textContent.length === 0
      ) {
        return false;
      }

      const targetIndex = Math.max(0, Math.min(scrollRequest.line - 1, childCount - 1));
      let pos = 0;
      for (let index = 0; index < targetIndex; index += 1) {
        pos += editor.state.doc.child(index).nodeSize;
      }

      let targetEl: HTMLElement | null = null;
      try {
        const nodeDom = editor.view.nodeDOM(pos);
        if (nodeDom instanceof HTMLElement) {
          targetEl = nodeDom;
        } else if (nodeDom instanceof Node) {
          targetEl = nodeDom.parentElement;
        } else {
          const domPos = editor.view.domAtPos(Math.min(pos + 1, editor.state.doc.content.size));
          targetEl = domPos.node instanceof HTMLElement ? domPos.node : domPos.node.parentElement;
        }
      } catch {
        targetEl = null;
      }
      if (!targetEl) return false;

      const containerRect = container.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const lineHeight =
        Number.parseFloat(window.getComputedStyle(targetEl).lineHeight) || targetRect.height || 28;
      const visualHeight = Math.min(targetRect.height || lineHeight, lineHeight);
      const lineTopInContainer = targetRect.top - containerRect.top + container.scrollTop;
      const rawTop = Math.max(0, lineTopInContainer - (container.clientHeight - visualHeight) / 2);
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const clampedTop = Math.min(rawTop, maxScrollTop);

      container.scrollTop = clampedTop;
      latestScrollTopRef.current = clampedTop;
      positionedScrollSeqRef.current = scrollRequest.seq;
      if (commitAfterAsync) {
        onScrollPositionChange?.(chapter.id, clampedTop);
        lastHandledScrollSeqRef.current = scrollRequest.seq;
        onScrollRequestHandled?.(scrollRequest.seq);
      }
      return true;
    };

    let retryCount = 0;
    const maxRetryFrames = 300;
    const scheduleRetry = () => {
      if (cancelled) return;
      if (retryCount >= maxRetryFrames) {
        lastHandledScrollSeqRef.current = scrollRequest.seq;
        onScrollRequestHandled?.(scrollRequest.seq);
        return;
      }
      retryCount += 1;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        if (!attemptScroll(true)) {
          scheduleRetry();
        }
      });
    };

    if (!attemptScroll(false)) {
      scheduleRetry();
    }

    return () => {
      cancelled = true;
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [
    chapter.content,
    chapter.id,
    containerRef,
    editor,
    isActive,
    isCollaborative,
    onScrollPositionChange,
    onScrollRequestHandled,
    scrollRequest,
  ]);

  useEffect(() => {
    if (!editor || !scrollRequest || scrollRequest.line < 1 || !isActive) return;
    if (lastHandledScrollSeqRef.current === scrollRequest.seq) return;
    if (positionedScrollSeqRef.current !== scrollRequest.seq) return;

    onScrollPositionChange?.(chapter.id, latestScrollTopRef.current);
    lastHandledScrollSeqRef.current = scrollRequest.seq;
    onScrollRequestHandled?.(scrollRequest.seq);
  }, [chapter.id, editor, isActive, onScrollPositionChange, onScrollRequestHandled, scrollRequest]);

  const handleSave = useCallback(
    async (isManualSave = false) => {
      if (!editor || hasCollaborationError || isCollaborationReadOnly) return;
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
          const updatedChapter = await updateChapter({
            chapterId: chapter.id,
            data: { title: titleToSave },
          });
          lastSavedDraftRef.current = { ...lastSavedDraftRef.current, title: updatedChapter.title };
          baseUpdatedAtRef.current = updatedChapter.updatedAt;
          if (titleRef.current === updatedChapter.title) {
            clearCollaborativeTitleDraft(chapter.id);
          } else {
            writeCollaborativeTitleDraft(chapter.id, {
              title: titleRef.current,
              baseTitle: updatedChapter.title,
            });
          }
          syncDirtyStateFromEditor(editor);
          onChapterUpdate?.(updatedChapter);
        } catch {
          syncDirtyStateFromEditor(editor);
        } finally {
          savingTitleRef.current = false;
          setIsSaving(false);
        }
        return;
      }
      const draftToSave = latestDraftRef.current;
      const draftUpdatedAt = latestDraftUpdatedAtRef.current;
      const contentLimit = getEditorContentLimit(draftToSave.content);
      if (!contentLimit.isWithinLimit) {
        persistWorkingCopy(draftToSave, baseUpdatedAtRef.current, draftUpdatedAt);
        hasChangesRef.current = true;
        setHasChanges(true);
        showContentLimitToast(draftToSave.content);
        return;
      }
      rejectedContentRef.current = null;
      const currentWordCount = wordsCount(draftToSave.content);

      setIsSaving(true);
      try {
        persistWorkingCopy(draftToSave, baseUpdatedAtRef.current, draftUpdatedAt);
        const updatedChapter = await updateChapter({
          chapterId: chapter.id,
          data: {
            title: draftToSave.title,
            content: draftToSave.content,
            expectedUpdatedAt: baseUpdatedAtRef.current,
            wordCount: currentWordCount,
          },
        });
        lastSavedDraftRef.current = createChapterEditorDraft({
          title: updatedChapter.title,
          content: updatedChapter.content,
        });
        baseUpdatedAtRef.current = updatedChapter.updatedAt;
        void clearWorkingCopy(draftToSave, draftUpdatedAt);
        syncDirtyStateFromEditor(editor);
        onChapterUpdate?.(updatedChapter);

        if (isManualSave) {
          toast.success(t("writing.saved"));
        }
      } catch {
        syncDirtyStateFromEditor(editor);
      } finally {
        setIsSaving(false);
      }
    },
    [
      chapter.id,
      flushCollaboration,
      editor,
      hasCollaborationError,
      isCollaborationReadOnly,
      isAgentLocked,
      onChapterUpdate,
      showLockedToast,
      syncDirtyStateFromEditor,
      t,
      updateChapter,
      clearWorkingCopy,
      persistWorkingCopy,
      showContentLimitToast,
    ],
  );

  useEffect(() => {
    titleRef.current = title;
  }, [title]);

  useEffect(() => {
    const container = editorContentRef.current;
    if (!container || !editor) return;
    return registerSelectionRangeProvider(container, (domRange) => {
      if (editor.isDestroyed) return null;
      const { from, to } = resolveEditorPositionsFromDomRange(editor, domRange);
      return computeProseMirrorTextSelectionRange(editor.state.doc, from, to);
    });
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    const read = () => {
      const { from, to } = editor.state.selection;
      const range = computeProseMirrorTextSelectionRange(editor.state.doc, from, to);
      return {
        kind: "chapter" as const,
        id: chapter.id,
        projectId: chapter.projectId,
        title: titleRef.current,
        content: editor.getText({ blockSeparator: "\n" }),
        locked: isEditorLocked,
        selection: {
          from,
          to,
          text: editor.state.doc.textBetween(from, to, "\n"),
          ...range,
        },
      };
    };
    const dispose = registerPluginEditor({
      read,
      run: async (action, params) => {
        if (isEditorLocked) throw new Error("Editor is locked");
        const text = String(params.text ?? "");
        if (text.length > MAX_EDITOR_CONTENT_CHARACTERS)
          throw new Error("Editor content exceeds limit");
        if (action === "save") {
          await handleSave(true);
          return null;
        }
        if (action === "focus") editor.commands.focus();
        else if (action === "undo") editor.commands.undo();
        else if (action === "redo") editor.commands.redo();
        else if (action === "setSelection")
          editor.commands.setTextSelection({ from: Number(params.from), to: Number(params.to) });
        else if (action === "setContent") editor.commands.setContent(newlinesToHtml(text));
        else if (action === "insert" || action === "replaceSelection") {
          if (text) {
            editor.commands.insertContent(
              /[\r\n]/.test(text) ? newlinesToHtml(text) : { type: "text", text },
            );
          }
        } else throw new Error(`Unsupported editor action: ${action}`);
        return read();
      },
    });
    const changed = () => {
      if (hasEditorEventConsumers()) publishLocalEvent("editor.change", read());
    };
    const selectionChanged = () => {
      if (hasEditorEventConsumers()) publishLocalEvent("editor.selection", read().selection);
    };
    editor.on("update", changed);
    editor.on("selectionUpdate", selectionChanged);
    return () => {
      dispose();
      editor.off("update", changed);
      editor.off("selectionUpdate", selectionChanged);
    };
  }, [editor, chapter.id, chapter.projectId, isEditorLocked, handleSave]);

  useEffect(() => {
    const handleManualSave = () => {
      void handleSave(true);
    };

    window.addEventListener(MANUAL_SAVE_EVENT, handleManualSave);
    return () => window.removeEventListener(MANUAL_SAVE_EVENT, handleManualSave);
  }, [handleSave]);

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!isEditorLocked, false);
    if (hasCollaborationError) {
      setFindReplaceMode("closed");
      if (editor.isFocused) {
        editor.commands.blur();
      }
      return;
    }
    if (isCollaborationReadOnly) {
      setFindReplaceMode((mode) => (mode === "replace" ? "find" : mode));
    }
  }, [editor, hasCollaborationError, isCollaborationReadOnly, isEditorLocked]);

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
        writeCollaborativeTitleDraft(chapter.id, { title: titleToSave, baseTitle });
        if (!savingTitleRef.current && titleToSave.trim()) {
          savingTitleRef.current = true;
          void updateChapter({
            chapterId: chapter.id,
            data: { title: titleToSave },
          })
            .then((updatedChapter) => {
              const latest = readCollaborativeTitleDraft(chapter.id);
              if (latest && latest.title === updatedChapter.title) {
                clearCollaborativeTitleDraft(chapter.id);
              }
            })
            .catch(() => {
              // Keep the local title draft for recovery when reopened.
            })
            .finally(() => {
              savingTitleRef.current = false;
            });
        }
      }
    };
  }, [chapter.id, persistWorkingCopy, isCollaborative, updateChapter]);

  useEffect(() => {
    if (
      !editor ||
      isCollaborative ||
      hasChanges ||
      !isRemoteWritingEntityNewer(chapter.updatedAt, baseUpdatedAtRef.current)
    ) {
      return;
    }

    const nextTitle = chapter.title;
    const nextContent = chapter.content ? newlinesToHtml(chapter.content, true) : "";
    const currentContent = editor.getHTML();
    lastSavedDraftRef.current = createChapterEditorDraft({
      title: nextTitle,
      content: chapter.content,
    });
    latestDraftRef.current = lastSavedDraftRef.current;
    latestDraftUpdatedAtRef.current = new Date(chapter.updatedAt);
    baseUpdatedAtRef.current = chapter.updatedAt;

    if (title !== nextTitle) {
      titleRef.current = nextTitle;
      queueMicrotask(() => {
        setTitle(nextTitle);
        updateTabTitle(chapter.id, nextTitle, { preserveCustomTitle: true });
      });
    }

    if (currentContent !== nextContent) {
      editor.commands.setContent(nextContent, {
        emitUpdate: false,
        parseOptions: { preserveWhitespace: "full" },
      });
      setLineNumberDigits(getLineNumberDigits(editor.state.doc.childCount));
      queueMicrotask(() => {
        setWordCount(wordsCount(editor.getText()));
      });
    }
  }, [
    editor,
    isCollaborative,
    chapter.title,
    chapter.content,
    chapter.id,
    chapter.updatedAt,
    hasChanges,
    title,
    updateTabTitle,
  ]);

  const collaborationSyncVersion = collaboration?.syncVersion ?? 0;
  const lastInvalidatedSyncVersionRef = useRef(collaborationSyncVersion);
  const pendingStatsInvalidationRef = useRef(false);

  const invalidateSyncedChapterStats = useCallback(() => {
    if (!pendingStatsInvalidationRef.current) return;
    pendingStatsInvalidationRef.current = false;
    void queryClient.invalidateQueries({ queryKey: ["volume-tree", chapter.projectId] });
    void queryClient.invalidateQueries({ queryKey: ["projects"] });
    void queryClient.invalidateQueries({ queryKey: ["chapter", chapter.id] });
    void queryClient.invalidateQueries({
      queryKey: ["chapter-summary-list", chapter.projectId],
    });
    void queryClient.invalidateQueries({
      queryKey: ["long-term-summaries-page", chapter.projectId],
    });
  }, [chapter.id, chapter.projectId, queryClient]);

  useEffect(() => {
    if (!isCollaborative || collaborationSyncVersion === lastInvalidatedSyncVersionRef.current) {
      return;
    }
    lastInvalidatedSyncVersionRef.current = collaborationSyncVersion;
    pendingStatsInvalidationRef.current = true;
    const timer = setTimeout(invalidateSyncedChapterStats, 1500);
    return () => clearTimeout(timer);
  }, [collaborationSyncVersion, invalidateSyncedChapterStats, isCollaborative]);

  useEffect(() => {
    return invalidateSyncedChapterStats;
  }, [invalidateSyncedChapterStats]);

  useEffect(() => {
    if (!isCollaborative || titleRef.current !== lastSavedDraftRef.current.title) return;
    if (isRemoteWritingEntityNewer(chapter.updatedAt, baseUpdatedAtRef.current)) {
      titleRef.current = chapter.title;
      lastSavedDraftRef.current = { ...lastSavedDraftRef.current, title: chapter.title };
      baseUpdatedAtRef.current = chapter.updatedAt;
      setTitle(chapter.title);
      updateTabTitle(chapter.id, chapter.title, { preserveCustomTitle: true });
    }
  }, [isCollaborative, chapter.title, chapter.updatedAt, chapter.id, updateTabTitle]);

  useAutoSave({
    onSave: handleSave,
    hasChanges: hasUnsavedChanges,
    enabled: !isEditorLocked,
    interval: 3000,
  });

  useHotkeys(
    "mod+s",
    (event) => {
      event.preventDefault();
      if (hasCollaborationError || isCollaborationReadOnly) return;
      if (isAgentLocked) {
        showLockedToast();
        return;
      }
      handleSave(true);
    },
    { enableOnFormTags: true },
  );

  useHotkeys(
    "mod+f",
    (event) => {
      if (!shouldHandleScopedEditorHotkey(event, shellRef.current, isActive)) return;
      event.preventDefault();
      openFind();
    },
    { enableOnFormTags: true, enabled: isActive },
  );

  useHotkeys(
    "mod+h",
    (event) => {
      if (!shouldHandleScopedEditorHotkey(event, shellRef.current, isActive)) return;
      event.preventDefault();
      openReplace();
    },
    { enableOnFormTags: true, enabled: isActive },
  );

  const handleTitleChange = (newTitle: string) => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    if (isAgentLocked) {
      showLockedToast();
      return;
    }
    setTitle(newTitle);
    titleRef.current = newTitle;
    if (editor) {
      updateDirtyState(newTitle, editor.getHTML());
    } else {
      const draft = createChapterEditorDraft({
        title: newTitle,
        content: latestDraftRef.current.content,
      });
      latestDraftRef.current = draft;
      const isDirty = draft.title !== lastSavedDraftRef.current.title;
      hasChangesRef.current = isDirty;
      setHasChanges(isDirty);
      if (isCollaborative) {
        if (isDirty) {
          writeCollaborativeTitleDraft(chapter.id, {
            title: draft.title,
            baseTitle: lastSavedDraftRef.current.title,
          });
        } else {
          clearCollaborativeTitleDraft(chapter.id);
        }
      } else if (isDirty) {
        persistDraft(draft);
      }
    }
    updateTabTitle(chapter.id, newTitle);
  };

  const addSelectionToConversation = useCallback(() => {
    if (!editor || !onAddToConversation) return;

    const chapterLabel = chapter.title.trim() || t("writing.untitledChapter");
    const { from, to } = editor.state.selection;
    const selectedText =
      from === to ? "" : editor.state.doc.textBetween(from, to, "\n", "\n").trim();
    if (!selectedText) return;

    const textBeforeSelection = editor.state.doc.textBetween(0, from, "\n", "\n");
    const textBeforeSelectionEnd = editor.state.doc.textBetween(0, to, "\n", "\n");
    const startLine = textBeforeSelection.split("\n").length;
    const endLine = textBeforeSelectionEnd.split("\n").length;

    onAddToConversation(
      buildLineRangeMentionTag({
        chapterId: chapter.id,
        startLine,
        endLine,
        label: `${chapterLabel} L${startLine}-${endLine}`,
        snapshotText: selectedText,
      }),
    );

    editor.commands.setTextSelection(from);
    const domSelection = window.getSelection();
    if (domSelection?.anchorNode && editor.view.dom.contains(domSelection.anchorNode)) {
      domSelection.removeAllRanges();
    }
  }, [chapter.id, chapter.title, editor, onAddToConversation, t]);

  useEffect(() => {
    if (!editor) return;
    const reportSelection = () => {
      onSelectionChange?.(editor.state.selection.from !== editor.state.selection.to);
    };
    reportSelection();
    editor.on("selectionUpdate", reportSelection);
    return () => {
      editor.off("selectionUpdate", reportSelection);
      onSelectionChange?.(false);
    };
  }, [editor, onSelectionChange]);

  useEffect(() => {
    if (!addSelectionToConversationRef) return;
    addSelectionToConversationRef.current = addSelectionToConversation;
    return () => {
      addSelectionToConversationRef.current = null;
    };
  }, [addSelectionToConversation, addSelectionToConversationRef]);

  const editorExtraItems = useCallback(() => {
    if (!editor || !onAddToConversation) return [];

    const chapterLabel = chapter.title.trim() || t("writing.untitledChapter");
    const { from, to } = editor.state.selection;
    const selectedText =
      from === to ? "" : editor.state.doc.textBetween(from, to, "\n", "\n").trim();
    const hasSelection = selectedText.length > 0;

    return [
      {
        id: "addToConversation",
        label: hasSelection ? t("editor.addSelectedToConversation") : t("editor.addToConversation"),
        icon: AtSign,
        onClick: () => {
          if (!hasSelection) {
            onAddToConversation(
              buildChapterMentionTag({
                chapterId: chapter.id,
                label: chapterLabel,
              }),
            );
            return;
          }
          addSelectionToConversation();
        },
      },
    ];
  }, [addSelectionToConversation, chapter.id, chapter.title, editor, onAddToConversation, t]);

  const editorMaxWidth = 800;
  const lineNumberWidth = `max(1.5rem, calc(${lineNumberDigits}ch + 0.25rem))`;
  const lineNumberWidthStyle = showLineNumbers
    ? ({ "--editor-line-number-width": lineNumberWidth } as React.CSSProperties)
    : undefined;
  let saveMessage = "";
  if (collaboration?.isReadOnly) saveMessage = t("writing.collaborationReadOnly");
  else if (collaboration?.status === "offline") saveMessage = t("writing.collaborationOffline");
  else if (isSaving) saveMessage = t("writing.saving");
  else if (hasChanges) saveMessage = t("writing.unsavedChanges");
  else if (collaboration?.status === "pending") saveMessage = t("writing.collaborationPending");
  else if (collaboration?.status === "synced") saveMessage = t("writing.collaborationSynced");
  else if (!collaboration) saveMessage = t("writing.saved");

  const handleChapterModeChange = useCallback(
    (mode: ChapterEditorMode) => {
      if (mode !== "read" || !onEnterReadMode) return;
      const currentScrollTop = containerRef.current?.scrollTop ?? latestScrollTopRef.current ?? 0;
      flushScrollPosition();

      if (isCollaborative) {
        flushCollaboration?.();
        if (hasChangesRef.current && !isEditorLocked) {
          void handleSave(false);
        }
      } else if (hasChangesRef.current && !isEditorLocked) {
        void handleSave(false);
      }

      const liveContent = editor
        ? htmlToNewlines(editor.getHTML())
        : latestDraftRef.current.content;
      const serverChapter: Chapter = {
        ...chapter,
        title: lastSavedDraftRef.current.title,
        content: lastSavedDraftRef.current.content,
      };
      onEnterReadMode({
        chapter: {
          ...chapter,
          title: titleRef.current,
          content: liveContent,
          wordCount,
        },
        serverChapter,
        scrollTop: currentScrollTop,
      });
    },
    [
      chapter,
      containerRef,
      editor,
      flushCollaboration,
      flushScrollPosition,
      handleSave,
      isCollaborative,
      isEditorLocked,
      onEnterReadMode,
      wordCount,
    ],
  );

  const statusBarPluginContext = useMemo(
    () => ({ projectId: chapter.projectId, chapterId: chapter.id, kind: "chapter" as const }),
    [chapter.projectId, chapter.id],
  );

  const renderToolbarActions = useCallback(
    (
      placement: Parameters<NonNullable<Parameters<typeof EditorToolbar>[0]["toolbarActions"]>>[0],
    ) => (
      <EditorPluginActions
        placement={placement}
        context={{ projectId: chapter.projectId, chapterId: chapter.id, kind: "chapter" }}
      />
    ),
    [chapter.id, chapter.projectId],
  );

  return (
    <Box
      ref={shellRef}
      className="chapter-editor-shell"
    >
      <div
        style={{ display: "contents" }}
        inert={hasCollaborationError || undefined}
      >
        <EditorToolbar
          editor={editor}
          onSave={handleSave}
          isSaving={isSaving}
          hasChanges={hasUnsavedChanges}
          isAgentLocked={isAgentLocked || isCollaborationReadOnly}
          onLockedAction={isAgentLocked ? showLockedToast : undefined}
          onOpenFind={openFind}
          onOpenReplace={isCollaborationReadOnly ? undefined : openReplace}
          showChapterTools
          toolbarActions={renderToolbarActions}
        />

        <AnimatePresence>
          {findReplaceMode !== "closed" && editor && !isAgentLocked && (
            <FindReplacePanel
              key="find-replace-panel"
              editor={editor}
              showReplace={findReplaceMode === "replace" && !isCollaborationReadOnly}
              focusTrigger={findFocusTrigger}
              onClose={() => setFindReplaceMode("closed")}
            />
          )}
        </AnimatePresence>

        <Box
          ref={containerRef}
          style={{ flex: 1, minHeight: 0, overflow: "auto" }}
          className={`tiptap-editor-wrapper${showLineNumbers ? " tiptap-editor-wrapper--line-numbers" : ""} ${scrollbarProps.className}`}
          onWheel={scrollbarProps.onWheel}
          onMouseMove={scrollbarProps.onMouseMove}
          onMouseLeave={scrollbarProps.onMouseLeave}
          onScroll={handleEditorScroll}
          onClick={isAgentLocked ? showLockedToast : undefined}
        >
          <Box
            className="chapter-editor-content"
            style={{
              maxWidth: editorMaxWidth,
              ...lineNumberWidthStyle,
            }}
          >
            <TitleInput
              value={title}
              onChange={handleTitleChange}
              onBlur={() => {
                if (hasChanges && !isAgentLocked && !isCollaborationReadOnly) {
                  handleSave();
                }
              }}
              disabled={isAgentLocked || isCollaborationReadOnly}
              onDisabledClick={isAgentLocked ? showLockedToast : undefined}
            />
            <Box style={{ borderBottom: "1px solid var(--gray-a4)" }} />
            <Box
              py="5"
              ref={editorContentRef}
              data-plugin-selection-source="chapter"
              data-plugin-selection-id={chapter.id}
              data-plugin-selection-project={chapter.projectId}
              data-plugin-editor-context-menu={!isAgentLocked ? "true" : undefined}
            >
              <EditorContent
                editor={editor}
                className={`tiptap-editor${showLineNumbers ? " tiptap-editor--line-numbers" : ""}`}
              />
            </Box>
          </Box>
        </Box>

        {!isAgentLocked && (
          <ContextMenu
            editor={editor}
            containerRef={editorContentRef}
            editorExtraItems={editorExtraItems}
          />
        )}

        <EditorStatusBar
          scope="chapter"
          pluginContext={statusBarPluginContext}
          count={wordCount}
          chapterMode={onEnterReadMode ? "edit" : undefined}
          chapterModeLoading={isEnteringReadMode}
          onChapterModeChange={onEnterReadMode ? handleChapterModeChange : undefined}
          saveStatus={isSaving ? "saving" : hasUnsavedChanges ? "unsaved" : "saved"}
          saveStatusText={{ saving: saveMessage, saved: saveMessage, unsaved: saveMessage }}
        />
      </div>

      {collaboration?.error ? (
        <CollaborationErrorOverlay
          message={collaboration.error}
          onReconnect={collaboration.reconnect}
          onDismiss={collaboration.dismissError}
          dismissLabel={
            collaboration.isReadOnly
              ? t("writing.collaborationViewContent")
              : t("writing.collaborationIgnore")
          }
          onCloseTab={onCloseTab}
        />
      ) : null}
    </Box>
  );
}

const NOOP = () => {};

function ChapterEditorLoading() {
  return (
    <Box className="chapter-editor-shell">
      <EditorToolbar
        editor={null}
        onSave={NOOP}
        isSaving={false}
        hasChanges={false}
        isAgentLocked
        onOpenFind={NOOP}
        onOpenReplace={NOOP}
        showChapterTools
      />
      <Flex
        align="center"
        justify="center"
        style={{ flex: 1, minHeight: 0 }}
      >
        <Spinner size={18} />
      </Flex>
      <EditorStatusBar scope="chapter" />
    </Box>
  );
}

export function ChapterEditor({
  chapterId,
  initialChapterData = null,
  onCloseTab,
  scrollTop = 0,
  onChapterUpdate,
  onScrollPositionChange,
  onEnterReadMode,
  isEnteringReadMode = false,
  onAddToConversation,
  isAgentLocked = false,
  onSelectionChange,
  addSelectionToConversationRef,
  scrollRequest = null,
  isActive = true,
  onScrollRequestHandled,
}: ChapterEditorProps) {
  const { t } = useTranslation();
  const { data, error, isError, refetch } = useWritingEditorEntity({
    type: "chapter",
    entityId: chapterId,
    fetchEntity: fetchChapter,
    initialData: initialChapterData,
    retry: (failureCount, error) =>
      !(isAxiosError(error) && error.response?.status === 404) && failureCount < 1,
  });

  const { data: editorSettings } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });

  if (!chapterId) {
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
          {t("writing.selectChapter")}
        </Text>
      </Flex>
    );
  }

  const isNotFound = isAxiosError(error) && error.response?.status === 404;
  if (isError && (isNotFound || !data)) {
    return (
      <Flex
        direction="column"
        align="center"
        justify="center"
        gap="3"
        className="editor-load-error"
      >
        <Text
          size="2"
          color="gray"
        >
          {t(isNotFound ? "writing.chapterNotFound" : "writing.chapterLoadFailed")}
        </Text>
        {isNotFound ? (
          onCloseTab && (
            <Button
              variant="soft"
              onClick={onCloseTab}
            >
              {t("common.close")}
            </Button>
          )
        ) : (
          <Button
            variant="soft"
            onClick={() => void refetch()}
          >
            {t("writing.retryChapterLoad")}
          </Button>
        )}
      </Flex>
    );
  }

  if (shouldShowWritingEditorLoading(data) || !editorSettings) {
    return <ChapterEditorLoading />;
  }

  if (editorSettings.humanAiCollaboration) {
    return (
      <CollaborativeChapterEditor
        key={`collaboration:${data.entity.id}`}
        chapter={data.entity}
        scrollTop={scrollTop}
        initialDraft={data.draft}
        initialDraftUpdatedAt={data.draftUpdatedAt}
        onCloseTab={onCloseTab}
        onChapterUpdate={onChapterUpdate}
        onScrollPositionChange={onScrollPositionChange}
        onEnterReadMode={onEnterReadMode}
        isEnteringReadMode={isEnteringReadMode}
        onAddToConversation={onAddToConversation}
        onSelectionChange={onSelectionChange}
        addSelectionToConversationRef={addSelectionToConversationRef}
        scrollRequest={scrollRequest}
        isActive={isActive}
        onScrollRequestHandled={onScrollRequestHandled}
      />
    );
  }

  // Background refetches must not remount the editor with an older draft snapshot.
  return (
    <ChapterEditorWorkingCopy
      key={data.entity.id}
      chapter={data.entity}
      scrollTop={scrollTop}
      initialDraft={data.draft}
      initialDraftUpdatedAt={data.draftUpdatedAt}
      onChapterUpdate={onChapterUpdate}
      onScrollPositionChange={onScrollPositionChange}
      onEnterReadMode={onEnterReadMode}
      isEnteringReadMode={isEnteringReadMode}
      onAddToConversation={onAddToConversation}
      isAgentLocked={isAgentLocked}
      onSelectionChange={onSelectionChange}
      addSelectionToConversationRef={addSelectionToConversationRef}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}

function ChapterEditorWorkingCopy({
  collaboration,
  chapter,
  scrollTop,
  initialDraft,
  initialDraftUpdatedAt,
  onCloseTab,
  onChapterUpdate,
  onScrollPositionChange,
  onEnterReadMode,
  isEnteringReadMode,
  onAddToConversation,
  isAgentLocked,
  onSelectionChange,
  addSelectionToConversationRef,
  scrollRequest,
  isActive,
  onScrollRequestHandled,
}: Omit<ChapterEditorContentProps, "workingCopy">) {
  const workingCopy = useWritingWorkingCopy({
    type: "chapter",
    entityId: chapter.id,
  });

  return (
    <ChapterEditorContent
      collaboration={collaboration}
      chapter={chapter}
      scrollTop={scrollTop}
      initialDraft={initialDraft}
      initialDraftUpdatedAt={initialDraftUpdatedAt}
      workingCopy={workingCopy}
      onCloseTab={onCloseTab}
      onChapterUpdate={onChapterUpdate}
      onScrollPositionChange={onScrollPositionChange}
      onEnterReadMode={onEnterReadMode}
      isEnteringReadMode={isEnteringReadMode}
      onAddToConversation={onAddToConversation}
      isAgentLocked={isAgentLocked}
      onSelectionChange={onSelectionChange}
      addSelectionToConversationRef={addSelectionToConversationRef}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}

function CollaborativeChapterEditor(
  props: Omit<ChapterEditorContentProps, "workingCopy" | "collaboration"> & {
    onCloseTab?: () => void;
  },
) {
  const { t } = useTranslation();
  const [hasLocalDraft] = useState(() =>
    isChapterEditorDraftDirty(
      createChapterEditorDraft({ title: props.chapter.title, content: props.chapter.content }),
      props.initialDraft,
    ),
  );
  if (hasLocalDraft)
    return (
      <Flex p="5">
        <Text>{t("writing.collaborationDraft")}</Text>
      </Flex>
    );
  return <ConnectedChapterEditor {...props} />;
}

function ChapterEditorConnectingPreview({
  chapter,
  scrollTop,
  scrollRequest = null,
  onEnterReadMode,
  isEnteringReadMode = false,
}: {
  chapter: Chapter;
  scrollTop: number;
  scrollRequest?: EditorScrollRequest | null;
  onEnterReadMode?: (snapshot: {
    chapter: Chapter;
    serverChapter?: Chapter;
    scrollTop: number;
  }) => void;
  isEnteringReadMode?: boolean;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const previewBodyRef = useRef<HTMLDivElement>(null);
  const paragraphs = useMemo(
    () => (chapter.content ? chapter.content.split("\n") : []),
    [chapter.content],
  );

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;

    if (scrollRequest && scrollRequest.line >= 1 && previewBodyRef.current) {
      const children = previewBodyRef.current.children;
      if (children.length > 0) {
        const targetIndex = Math.max(0, Math.min(scrollRequest.line - 1, children.length - 1));
        const targetEl = children[targetIndex] as HTMLElement | undefined;
        if (targetEl) {
          const containerRect = container.getBoundingClientRect();
          const targetRect = targetEl.getBoundingClientRect();
          const lineHeight =
            Number.parseFloat(window.getComputedStyle(targetEl).lineHeight) ||
            targetRect.height ||
            28;
          const visualHeight = Math.min(targetRect.height || lineHeight, lineHeight);
          const lineTopInContainer = targetRect.top - containerRect.top + container.scrollTop;
          const rawTop = Math.max(
            0,
            lineTopInContainer - (container.clientHeight - visualHeight) / 2,
          );
          const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
          container.scrollTop = Math.min(rawTop, maxScrollTop);
          return;
        }
      }
    }

    const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  }, [chapter.id, paragraphs.length, scrollRequest, scrollTop]);

  const handleModeChange = useCallback(
    (mode: ChapterEditorMode) => {
      if (mode !== "read" || !onEnterReadMode) return;
      onEnterReadMode({
        chapter,
        scrollTop: scrollRef.current?.scrollTop ?? scrollTop,
      });
    },
    [chapter, onEnterReadMode, scrollTop],
  );

  const pendingLabel = t("writing.collaborationPending");
  const statusBarPluginContext = useMemo(
    () => ({ projectId: chapter.projectId, chapterId: chapter.id, kind: "chapter" as const }),
    [chapter.projectId, chapter.id],
  );

  return (
    <Box className="chapter-editor-shell">
      <EditorToolbar
        editor={null}
        onSave={NOOP}
        isSaving={false}
        hasChanges={false}
        isAgentLocked
        onOpenFind={NOOP}
        onOpenReplace={NOOP}
        showChapterTools
      />

      <Box
        ref={scrollRef}
        style={{ flex: 1, minHeight: 0, overflow: "auto" }}
        className="tiptap-editor-wrapper"
      >
        <Box
          className="chapter-editor-content"
          style={{ maxWidth: 800 }}
        >
          <TitleInput
            value={chapter.title}
            onChange={NOOP}
            readOnly
          />
          <Box style={{ borderBottom: "1px solid var(--gray-a4)" }} />
          <Box py="5">
            <div
              ref={previewBodyRef}
              className="tiptap-editor"
            >
              {paragraphs.map((line, index) => (
                <p key={index}>{line.length > 0 ? line : <br />}</p>
              ))}
            </div>
          </Box>
        </Box>
      </Box>

      <EditorStatusBar
        scope="chapter"
        pluginContext={statusBarPluginContext}
        count={chapter.wordCount}
        chapterMode={onEnterReadMode ? "edit" : undefined}
        chapterModeLoading={isEnteringReadMode}
        onChapterModeChange={onEnterReadMode ? handleModeChange : undefined}
        saveStatus="saving"
        saveStatusText={{ saving: pendingLabel, saved: pendingLabel, unsaved: pendingLabel }}
      />
    </Box>
  );
}

function ConnectedChapterEditor({
  onCloseTab,
  ...props
}: Omit<ChapterEditorContentProps, "workingCopy" | "collaboration"> & {
  onCloseTab?: () => void;
}) {
  const { t } = useTranslation();
  const collaboration = useChapterCollaboration(props.chapter.id);
  const { document } = collaboration;
  if (!document) {
    if (collaboration.status !== "offline") {
      return (
        <ChapterEditorConnectingPreview
          chapter={props.chapter}
          scrollTop={props.scrollTop}
          scrollRequest={props.scrollRequest}
          onEnterReadMode={props.onEnterReadMode}
          isEnteringReadMode={props.isEnteringReadMode}
        />
      );
    }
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
    <ChapterEditorWorkingCopy
      {...props}
      onCloseTab={onCloseTab}
      collaboration={{ ...collaboration, document }}
    />
  );
}
