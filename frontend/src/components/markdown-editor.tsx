import { Box, Tooltip } from "@radix-ui/themes";
import { useQuery } from "@tanstack/react-query";
import type { Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Editor } from "@tiptap/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { useTranslation } from "react-i18next";
import type * as Y from "yjs";

import { fetchSettings } from "@/features/settings/lib/settings-api";
import { useCollaborationScrollAnchor } from "@/hooks/use-collaboration-scroll-anchor";
import type { DocumentCollaboration } from "@/hooks/use-document-collaboration";

import { CollaborationErrorOverlay } from "./collaboration-error-overlay";
import { ContextMenu } from "./context-menu";
import { EditorStatusBar, type EditorStatusBarScope } from "./editor-status-bar";
import {
  EditorToolbar,
  type EditorToolbarActions,
  type EditorToolbarExtraAction,
} from "./editor-toolbar";
import { ExternalLinkSafetyDialog } from "./external-link-safety-dialog";
import {
  applyEditsToYText,
  computeTextEdits,
  textEditsToDelta,
  transformEditsThroughDelta,
  type YDeltaOp,
} from "./markdown-collaboration-sync";
import {
  createMarkdownEditorExtensions,
  MARKDOWN_COLLABORATION_SYNC_META,
  sanitizeParsedMarkdownDoc,
} from "./markdown-editor-config";
import {
  areMarkdownLineNumberItemsEqual,
  getMarkdownLineNumberDigits,
  measureMarkdownEditorLines,
  type MarkdownLineNumberItem,
} from "./markdown-line-numbers";
import { TitleInput } from "./title-input";

const MARKDOWN_LOCAL_ORIGIN = "openfic-markdown-local";

function applyRemoteMarkdownToEditor(editor: Editor, remoteMarkdown: string): boolean {
  if (editor.isDestroyed) return false;
  const parsed = editor.markdown?.parse(remoteMarkdown);
  if (!parsed) return false;

  const normalizedDocJson = sanitizeParsedMarkdownDoc(parsed, editor.schema);

  try {
    const nextDoc = editor.schema.nodeFromJSON(normalizedDocJson);
    nextDoc.check();
    const oldDoc = editor.state.doc;

    let startBlock = 0;
    const minBlocks = Math.min(oldDoc.childCount, nextDoc.childCount);
    while (startBlock < minBlocks && oldDoc.child(startBlock).eq(nextDoc.child(startBlock))) {
      startBlock += 1;
    }

    let endBlockOffset = 0;
    const maxEndOffset = minBlocks - startBlock;
    while (
      endBlockOffset < maxEndOffset &&
      oldDoc
        .child(oldDoc.childCount - 1 - endBlockOffset)
        .eq(nextDoc.child(nextDoc.childCount - 1 - endBlockOffset))
    ) {
      endBlockOffset += 1;
    }

    if (startBlock === oldDoc.childCount && startBlock === nextDoc.childCount) {
      return false;
    }

    let from = 0;
    for (let i = 0; i < startBlock; i += 1) from += oldDoc.child(i).nodeSize;
    let to = oldDoc.content.size;
    for (let i = 0; i < endBlockOffset; i += 1) {
      to -= oldDoc.child(oldDoc.childCount - 1 - i).nodeSize;
    }

    let newFrom = 0;
    for (let i = 0; i < startBlock; i += 1) newFrom += nextDoc.child(i).nodeSize;
    let newTo = nextDoc.content.size;
    for (let i = 0; i < endBlockOffset; i += 1) {
      newTo -= nextDoc.child(nextDoc.childCount - 1 - i).nodeSize;
    }

    const slice = nextDoc.slice(newFrom, newTo);
    const tr = editor.state.tr
      .replace(from, to, slice)
      .setMeta("addToHistory", false)
      .setMeta(MARKDOWN_COLLABORATION_SYNC_META, true);
    editor.view.dispatch(tr);
    return true;
  } catch {
    editor.commands.setContent(remoteMarkdown, {
      contentType: "markdown",
      emitUpdate: false,
    });
    return true;
  }
}

export interface MarkdownEditorProps {
  scope: Exclude<EditorStatusBarScope, "chapter">;
  title: string;
  onTitleChange: (title: string) => void;
  content: string;
  onContentChange: (markdown: string) => void;
  onSave: () => void;
  isSaving?: boolean;
  isSaveBlocked?: boolean;
  hasChanges?: boolean;
  isLocked?: boolean;
  onLockedAction?: () => void;
  collaboration?: DocumentCollaboration;
  onCloseTab?: () => void;
  onContentLimitExceeded?: (content: string) => void;
  placeholder?: string;
  titlePlaceholder?: string;
  extraToolbarActions?: EditorToolbarExtraAction[];
  toolbarPrefix?: React.ReactNode;
  toolbarActions?: EditorToolbarActions;
  wordCount?: number;
  saveStatusText?: { saving: string; saved: string; unsaved: string };
  wordCountLabel?: string;
  lockedBanner?: React.ReactNode;
  maxWidth?: number;
  editorRef?: React.MutableRefObject<Editor | null>;
  onEditorChange?: (editor: Editor | null) => void;
  selectionSource?: { kind: "note" | "character" | "world-info"; id: string; projectId?: string };
  scrollTop?: number;
  onScrollPositionChange?: (scrollTop: number) => void;
  showLineNumbers?: boolean;
}

interface HoveredEditorLink {
  href: string;
  top: number;
  left: number;
  width: number;
  height: number;
}

function EditorLinkTooltip({ link }: { link: HoveredEditorLink | null }) {
  if (!link) return null;

  return (
    <Tooltip
      content={link.href}
      open
    >
      <span
        aria-hidden="true"
        className="editor-link-tooltip-anchor"
        style={{
          top: link.top,
          left: link.left,
          width: link.width,
          height: link.height,
        }}
      />
    </Tooltip>
  );
}

export function MarkdownEditor({
  scope,
  title,
  onTitleChange,
  content,
  onContentChange,
  onSave,
  isSaving = false,
  isSaveBlocked = false,
  hasChanges = false,
  isLocked = false,
  onLockedAction,
  collaboration,
  onCloseTab,
  onContentLimitExceeded,
  placeholder,
  titlePlaceholder,
  extraToolbarActions,
  toolbarPrefix,
  toolbarActions,
  wordCount: externalWordCount,
  saveStatusText,
  wordCountLabel,
  lockedBanner,
  maxWidth = 800,
  editorRef: externalEditorRef,
  onEditorChange,
  selectionSource,
  scrollTop = 0,
  onScrollPositionChange,
  showLineNumbers: showLineNumbersProp,
}: MarkdownEditorProps) {
  const { t } = useTranslation();
  const { data: settings } = useQuery({
    queryKey: ["settings"],
    queryFn: fetchSettings,
    enabled: showLineNumbersProp === undefined,
  });
  const showLineNumbers = showLineNumbersProp ?? settings?.editorShowMarkdownLineNumbers ?? false;
  const isCollaborative = collaboration !== undefined;
  const sharedDocument = collaboration?.document;
  const hasCollaborationError = Boolean(collaboration?.error);
  const isCollaborationReadOnly = Boolean(collaboration?.isReadOnly);
  const isEditorLocked = isLocked || hasCollaborationError || isCollaborationReadOnly;
  const hasUnsavedChanges = hasChanges || (collaboration?.hasPendingChanges ?? false);

  // Multipart form submissions normalize line endings to CRLF.
  const normalizedContent = useMemo(() => content.replace(/\r\n?/g, "\n"), [content]);
  const initialCollaborativeContent = useMemo(
    () => (sharedDocument ? sharedDocument.getText("markdown").toString() : normalizedContent),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sharedDocument],
  );
  const contentSyncedRef = useRef(
    isCollaborative ? initialCollaborativeContent : normalizedContent,
  );
  const initialContentRef = useRef(
    isCollaborative ? initialCollaborativeContent : normalizedContent,
  );
  const onSaveRef = useRef(onSave);
  const onLockedActionRef = useRef(onLockedAction);
  const onContentChangeRef = useRef(onContentChange);
  const onContentLimitExceededRef = useRef(onContentLimitExceeded);
  const isLockedRef = useRef(isLocked);
  const isEditorLockedRef = useRef(isEditorLocked);
  const hasCollaborationErrorRef = useRef(hasCollaborationError);
  const isCollaborationReadOnlyRef = useRef(isCollaborationReadOnly);
  const flushCollaborationRef = useRef(collaboration?.flush);
  const applyingRemoteRef = useRef(false);
  const lastEditorMarkdownRef = useRef<string | null>(null);
  const lastKnownYTextRef = useRef(initialCollaborativeContent);
  const preRemoteYTextRef = useRef<string | null>(null);
  const pendingRemoteDeltasRef = useRef<YDeltaOp[][]>([]);
  const compositionFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sourceMarkdownRef = useRef(
    isCollaborative ? initialCollaborativeContent : normalizedContent,
  );
  const editorContentRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const initialScrollTopRef = useRef(scrollTop);
  const latestScrollTopRef = useRef(scrollTop);
  const scrollPositionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pendingExternalLink, setPendingExternalLink] = useState<string | null>(null);
  const [hoveredEditorLink, setHoveredEditorLink] = useState<HoveredEditorLink | null>(null);
  const [, setRemoteSyncTick] = useState(0);
  const [lineNumbers, setLineNumbers] = useState<MarkdownLineNumberItem[]>([]);
  const [lineNumberDigits, setLineNumberDigits] = useState(1);

  onSaveRef.current = onSave;
  onLockedActionRef.current = onLockedAction;
  onContentChangeRef.current = onContentChange;
  onContentLimitExceededRef.current = onContentLimitExceeded;
  isLockedRef.current = isLocked;
  isEditorLockedRef.current = isEditorLocked;
  hasCollaborationErrorRef.current = hasCollaborationError;
  isCollaborationReadOnlyRef.current = isCollaborationReadOnly;
  flushCollaborationRef.current = collaboration?.flush;

  const handleEditorLinkClick = useCallback(
    (_view: EditorView, _pos: number, event: MouseEvent) => {
      const target = event.target;
      const link = target instanceof Element ? target.closest("a[href]") : null;
      const href = link?.getAttribute("href");
      if (!href) return false;

      event.preventDefault();
      setHoveredEditorLink(null);
      setPendingExternalLink(href);
      return true;
    },
    [],
  );

  const handleEditorLinkMouseOver = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    const link = target instanceof Element ? target.closest("a[href]") : null;
    if (!link || !editorContentRef.current?.contains(link)) return;

    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && link.contains(relatedTarget)) return;

    const rect = link.getBoundingClientRect();
    const href = link.getAttribute("href");
    if (!href) return;

    setHoveredEditorLink({
      href,
      top: rect.top,
      left: rect.left,
      width: rect.width,
      height: rect.height,
    });
  }, []);

  const handleEditorLinkMouseOut = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    const link = target instanceof Element ? target.closest("a[href]") : null;
    if (!link || !editorContentRef.current?.contains(link)) return;

    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && link.contains(relatedTarget)) return;
    setHoveredEditorLink(null);
  }, []);

  const editorExtensions = useMemo(
    () =>
      createMarkdownEditorExtensions({
        placeholder: placeholder ?? "",
        collaborationContentLimit: isCollaborative
          ? (overLimitContent) => {
              onContentLimitExceededRef.current?.(overLimitContent);
            }
          : undefined,
        shortcuts: {
          onSave: () => {
            if (hasCollaborationErrorRef.current || isCollaborationReadOnlyRef.current) return;
            if (isLockedRef.current) {
              onLockedActionRef.current?.();
              return;
            }
            flushCollaborationRef.current?.();
            onSaveRef.current();
          },
        },
      }),
    [isCollaborative, placeholder],
  );
  const editorProps = useMemo(
    () => ({ handleClick: handleEditorLinkClick }),
    [handleEditorLinkClick],
  );

  const editor = useEditor({
    extensions: editorExtensions,
    content: initialContentRef.current,
    contentType: "markdown",
    editable: !isEditorLocked,
    editorProps,
  });
  const editorRef = useRef(editor);

  useEffect(() => {
    editorRef.current = editor;
    if (externalEditorRef) {
      externalEditorRef.current = editor;
    }
    onEditorChange?.(editor);
    return () => onEditorChange?.(null);
  }, [editor, externalEditorRef, onEditorChange]);

  useEffect(() => {
    if (!isCollaborative) return;
    if (initialCollaborativeContent !== normalizedContent) {
      onContentChangeRef.current(initialCollaborativeContent);
    }
    // Sync initial CRDT snapshot to parent (e.g. token count) once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCollaborative, sharedDocument]);

  useEffect(() => {
    if (!editor || sharedDocument) return;
    const onUpdate = ({ transaction }: { transaction: Transaction }) => {
      if (applyingRemoteRef.current || transaction.getMeta(MARKDOWN_COLLABORATION_SYNC_META)) {
        return;
      }
      if (isEditorLockedRef.current) return;
      const markdown = editorRef.current?.getMarkdown();
      if (markdown !== undefined && markdown !== contentSyncedRef.current) {
        contentSyncedRef.current = markdown;
        sourceMarkdownRef.current = markdown;
        onContentChangeRef.current(markdown);
      }
    };
    editor.on("update", onUpdate);
    return () => {
      editor.off("update", onUpdate);
    };
  }, [editor, sharedDocument]);

  const isRemoteMarkdownTransaction = useCallback(
    (transaction: Transaction) => Boolean(transaction.getMeta(MARKDOWN_COLLABORATION_SYNC_META)),
    [],
  );

  useCollaborationScrollAnchor({
    editor,
    scrollContainerRef,
    enabled: isCollaborative,
    isRemoteTransaction: isRemoteMarkdownTransaction,
  });

  useEffect(() => {
    if (!editor || !sharedDocument) return;
    const yText = sharedDocument.getText("markdown");
    if (lastEditorMarkdownRef.current === null) {
      const initialEditorMarkdown = editor.getMarkdown() ?? initialContentRef.current;
      lastEditorMarkdownRef.current = initialEditorMarkdown;
      contentSyncedRef.current = initialEditorMarkdown;
    }
    lastKnownYTextRef.current = yText.toString();

    const applyRemote = (remoteMarkdown: string) => {
      if (editor.isDestroyed) return;
      applyingRemoteRef.current = true;
      try {
        applyRemoteMarkdownToEditor(editor, remoteMarkdown);
        const syncedMarkdown = editor.getMarkdown() ?? remoteMarkdown;
        lastEditorMarkdownRef.current = syncedMarkdown;
        contentSyncedRef.current = syncedMarkdown;
        sourceMarkdownRef.current = remoteMarkdown;
      } finally {
        applyingRemoteRef.current = false;
      }
      onContentChangeRef.current(remoteMarkdown);
      setRemoteSyncTick((tick) => tick + 1);
    };

    const flushLocalEditsToYText = () => {
      if (editor.isDestroyed || editor.view.composing || isEditorLockedRef.current) return;
      const prevEditorMarkdown = lastEditorMarkdownRef.current ?? initialContentRef.current;
      const nextEditorMarkdown = editor.getMarkdown();
      const pendingDeltas = pendingRemoteDeltasRef.current;
      const hadPendingRemote = pendingDeltas.length > 0;

      if (nextEditorMarkdown !== undefined && nextEditorMarkdown !== prevEditorMarkdown) {
        let localEdits = computeTextEdits(prevEditorMarkdown, nextEditorMarkdown);
        const preRemoteYText =
          preRemoteYTextRef.current !== null ? preRemoteYTextRef.current : yText.toString();

        if (preRemoteYText !== prevEditorMarkdown) {
          const normalizationDelta = textEditsToDelta(
            computeTextEdits(prevEditorMarkdown, preRemoteYText),
            prevEditorMarkdown.length,
          );
          localEdits = transformEditsThroughDelta(localEdits, normalizationDelta, {
            preserveInsertedInDeletedRange: false,
          });
        }

        for (const remoteDelta of pendingDeltas) {
          localEdits = transformEditsThroughDelta(localEdits, remoteDelta);
        }

        applyEditsToYText(yText, localEdits, MARKDOWN_LOCAL_ORIGIN);
        const updatedYText = yText.toString();
        lastKnownYTextRef.current = updatedYText;
        lastEditorMarkdownRef.current = nextEditorMarkdown;
        contentSyncedRef.current = nextEditorMarkdown;
        sourceMarkdownRef.current = updatedYText;
        onContentChangeRef.current(updatedYText);
      }

      if (hadPendingRemote) {
        pendingRemoteDeltasRef.current = [];
        preRemoteYTextRef.current = null;
        const mergedYText = yText.toString();
        lastKnownYTextRef.current = mergedYText;
        applyRemote(mergedYText);
      }
    };

    const onUpdate = ({ transaction }: { transaction: Transaction }) => {
      if (applyingRemoteRef.current || transaction.getMeta(MARKDOWN_COLLABORATION_SYNC_META)) {
        return;
      }
      if (isEditorLockedRef.current || editor.view.composing) return;
      flushLocalEditsToYText();
    };

    const handleYTextChange = (event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (transaction.origin === MARKDOWN_LOCAL_ORIGIN) return;
      if (editor.isDestroyed) return;
      if (editor.view.composing) {
        if (preRemoteYTextRef.current === null) {
          preRemoteYTextRef.current = lastKnownYTextRef.current;
        }
        pendingRemoteDeltasRef.current.push(event.delta as YDeltaOp[]);
        lastKnownYTextRef.current = yText.toString();
        return;
      }
      const remoteMarkdown = yText.toString();
      lastKnownYTextRef.current = remoteMarkdown;
      applyRemote(remoteMarkdown);
    };

    const handleCompositionEnd = () => {
      queueMicrotask(() => {
        flushLocalEditsToYText();
      });
      if (compositionFlushTimerRef.current) {
        clearTimeout(compositionFlushTimerRef.current);
      }
      compositionFlushTimerRef.current = setTimeout(() => {
        compositionFlushTimerRef.current = null;
        flushLocalEditsToYText();
      }, 60);
    };

    const dom = editor.view.dom;
    editor.on("update", onUpdate);
    yText.observe(handleYTextChange);
    dom.addEventListener("compositionend", handleCompositionEnd);

    const latestRemote = yText.toString();
    if (latestRemote !== initialContentRef.current) {
      lastKnownYTextRef.current = latestRemote;
      applyRemote(latestRemote);
    }

    return () => {
      if (compositionFlushTimerRef.current) {
        clearTimeout(compositionFlushTimerRef.current);
        compositionFlushTimerRef.current = null;
      }
      editor.off("update", onUpdate);
      yText.unobserve(handleYTextChange);
      dom.removeEventListener("compositionend", handleCompositionEnd);
    };
  }, [editor, sharedDocument]);

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!isEditorLocked, false);
    if (hasCollaborationError && editor.isFocused) {
      editor.commands.blur();
    }
  }, [editor, hasCollaborationError, isEditorLocked]);

  useEffect(() => {
    if (isCollaborative) return;
    const currentEditor = editorRef.current;
    if (!currentEditor) return;
    if (normalizedContent === contentSyncedRef.current) return;

    contentSyncedRef.current = normalizedContent;
    sourceMarkdownRef.current = normalizedContent;
    currentEditor.commands.setContent(normalizedContent, {
      contentType: "markdown",
      emitUpdate: false,
    });
  }, [normalizedContent, editor, isCollaborative]);

  const flushScrollPosition = useCallback(() => {
    if (scrollPositionTimerRef.current) {
      clearTimeout(scrollPositionTimerRef.current);
      scrollPositionTimerRef.current = null;
    }
    const scrollPosition = scrollContainerRef.current?.scrollTop ?? latestScrollTopRef.current;
    latestScrollTopRef.current = scrollPosition;
    onScrollPositionChange?.(scrollPosition);
  }, [onScrollPositionChange]);

  const handleEditorScroll = useCallback(() => {
    if (!onScrollPositionChange) return;

    const scrollPosition = scrollContainerRef.current?.scrollTop;
    if (scrollPosition === undefined) return;

    latestScrollTopRef.current = scrollPosition;
    if (scrollPositionTimerRef.current) return;

    scrollPositionTimerRef.current = setTimeout(() => {
      scrollPositionTimerRef.current = null;
      onScrollPositionChange?.(latestScrollTopRef.current);
    }, 250);
  }, [onScrollPositionChange]);

  useEffect(() => {
    if (!onScrollPositionChange) return;

    return flushScrollPosition;
  }, [flushScrollPosition, onScrollPositionChange]);

  useEffect(() => {
    if (!editor || !onScrollPositionChange) return;

    let restoreFrameId: number | null = null;
    const frameId = window.requestAnimationFrame(() => {
      restoreFrameId = window.requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container) return;

        const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const restoredScrollTop = Math.min(initialScrollTopRef.current, maxScrollTop);
        container.scrollTop = restoredScrollTop;
        latestScrollTopRef.current = restoredScrollTop;
        if (restoredScrollTop !== initialScrollTopRef.current) {
          onScrollPositionChange?.(restoredScrollTop);
        }
      });
    });

    return () => {
      window.cancelAnimationFrame(frameId);
      if (restoreFrameId !== null) window.cancelAnimationFrame(restoreFrameId);
    };
  }, [editor, onScrollPositionChange]);

  const triggerSave = useCallback(() => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    if (isLocked) {
      onLockedAction?.();
      return;
    }
    collaboration?.flush();
    onSave();
  }, [
    collaboration,
    hasCollaborationError,
    isCollaborationReadOnly,
    isLocked,
    onLockedAction,
    onSave,
  ]);

  useHotkeys(
    "mod+s",
    (event) => {
      event.preventDefault();
      triggerSave();
    },
    { enableOnFormTags: true },
  );

  const handleTitleBlur = useCallback(() => {
    if (hasChanges && !isEditorLocked && !isSaveBlocked) {
      onSave();
    }
  }, [hasChanges, isEditorLocked, isSaveBlocked, onSave]);

  const updateLineNumbers = useCallback(() => {
    if (!showLineNumbers || !editor || editor.isDestroyed || !editorContentRef.current) {
      setLineNumbers((prev) => (prev.length === 0 ? prev : []));
      setLineNumberDigits(1);
      return;
    }

    let sourceMarkdown = sourceMarkdownRef.current;
    if (sharedDocument) {
      let isComposing = false;
      try {
        isComposing = editor.view.composing;
      } catch {
        isComposing = false;
      }
      sourceMarkdown = isComposing
        ? (editor.getMarkdown() ?? sharedDocument.getText("markdown").toString())
        : sharedDocument.getText("markdown").toString();
    }

    const nextItems = measureMarkdownEditorLines(editor, editorContentRef.current, sourceMarkdown);
    const maxLineNumber = Math.max(
      nextItems[nextItems.length - 1]?.lineNumber ?? 1,
      sourceMarkdown ? sourceMarkdown.replace(/\r\n?/g, "\n").split("\n").length : 1,
    );
    setLineNumberDigits(getMarkdownLineNumberDigits(maxLineNumber));
    setLineNumbers((prev) => (areMarkdownLineNumberItemsEqual(prev, nextItems) ? prev : nextItems));
  }, [editor, sharedDocument, showLineNumbers]);

  useLayoutEffect(() => {
    updateLineNumbers();
  }, [updateLineNumbers]);

  useEffect(() => {
    if (!showLineNumbers || !editor || editor.isDestroyed) return;

    let frameId: number | null = null;
    const scheduleUpdate = () => {
      if (frameId !== null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        updateLineNumbers();
      });
    };

    const handleTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.docChanged) {
        scheduleUpdate();
      }
    };

    editor.on("transaction", handleTransaction);

    let resizeObserver: ResizeObserver | null = null;
    try {
      const editorDom = editor.view.dom;
      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(scheduleUpdate);
        resizeObserver.observe(editorDom);
      }
    } catch {
      // View may not be mounted yet; layout effect covers initial mount.
    }

    const fontSet = typeof document !== "undefined" ? document.fonts : undefined;
    fontSet?.addEventListener("loadingdone", scheduleUpdate);

    return () => {
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
      editor.off("transaction", handleTransaction);
      resizeObserver?.disconnect();
      fontSet?.removeEventListener("loadingdone", scheduleUpdate);
    };
  }, [editor, showLineNumbers, updateLineNumbers]);

  const saveStatus = isSaving ? "saving" : hasUnsavedChanges ? "unsaved" : "saved";
  let effectiveSaveStatusText = saveStatusText;
  if (collaboration) {
    let saveMessage = "";
    if (collaboration.isReadOnly) saveMessage = t("writing.collaborationReadOnly");
    else if (collaboration.status === "offline") saveMessage = t("writing.collaborationOffline");
    else if (isSaving) saveMessage = t("writing.saving");
    else if (hasChanges) saveMessage = t("writing.unsavedChanges");
    else if (collaboration.status === "pending") saveMessage = t("writing.collaborationPending");
    else if (collaboration.status === "synced") saveMessage = t("writing.collaborationSynced");
    effectiveSaveStatusText = {
      saving: saveMessage,
      saved: saveMessage,
      unsaved: saveMessage,
    };
  }
  const wordCount = externalWordCount ?? editor?.storage.characterCount?.characters() ?? 0;
  const lineNumberWidth = `max(1.5rem, calc(${lineNumberDigits}ch + 0.25rem))`;
  const lineNumberWidthStyle = showLineNumbers
    ? ({ "--editor-line-number-width": lineNumberWidth } as React.CSSProperties)
    : undefined;

  return (
    <Box className="chapter-editor-shell">
      <div
        style={{ display: "contents" }}
        inert={hasCollaborationError || undefined}
      >
        {lockedBanner}

        <EditorToolbar
          editor={editor}
          onSave={triggerSave}
          isSaving={isSaving}
          hasChanges={hasUnsavedChanges}
          isAgentLocked={isLocked || isCollaborationReadOnly}
          onLockedAction={isLocked ? onLockedAction : undefined}
          extraActions={extraToolbarActions}
          toolbarPrefix={toolbarPrefix}
          toolbarActions={toolbarActions}
          showMarkdownTools
        />

        <Box
          ref={scrollContainerRef}
          style={{ flex: 1, minHeight: 0, overflow: "auto" }}
          className={`tiptap-editor-wrapper${showLineNumbers ? " tiptap-editor-wrapper--line-numbers" : ""}`}
          onScroll={handleEditorScroll}
        >
          <Box
            style={{
              maxWidth,
              ...lineNumberWidthStyle,
            }}
            className="markdown-editor-content"
          >
            <TitleInput
              value={title}
              onChange={onTitleChange}
              onBlur={handleTitleBlur}
              disabled={isLocked || isCollaborationReadOnly}
              onDisabledClick={isLocked ? onLockedAction : undefined}
              placeholder={titlePlaceholder}
            />
            <Box style={{ borderBottom: "1px solid var(--gray-a4)" }} />
            <Box
              py="5"
              ref={editorContentRef}
              className="markdown-editor-body"
              data-plugin-selection-source={selectionSource?.kind}
              data-plugin-selection-id={selectionSource?.id}
              data-plugin-selection-project={selectionSource?.projectId}
              data-plugin-editor-context-menu={!isLocked ? "true" : undefined}
              onMouseOver={handleEditorLinkMouseOver}
              onMouseOut={handleEditorLinkMouseOut}
            >
              {showLineNumbers && (
                <div
                  className="markdown-editor-line-numbers"
                  aria-hidden="true"
                >
                  {lineNumbers.map((item, index) => (
                    <span
                      key={index}
                      className="markdown-editor-line-number"
                      style={{
                        top: item.top,
                        height: item.height,
                      }}
                    >
                      {item.lineNumber}
                    </span>
                  ))}
                </div>
              )}
              <EditorContent
                editor={editor}
                className={`tiptap-editor${showLineNumbers ? " tiptap-editor--markdown-line-numbers" : ""}`}
              />
            </Box>
          </Box>
        </Box>

        {!isLocked && (
          <ContextMenu
            editor={editor}
            containerRef={editorContentRef}
          />
        )}

        <ExternalLinkSafetyDialog
          isOpen={pendingExternalLink !== null}
          url={pendingExternalLink ?? ""}
          onClose={() => setPendingExternalLink(null)}
        />

        <EditorLinkTooltip link={hoveredEditorLink} />

        <EditorStatusBar
          scope={scope}
          count={wordCount}
          countLabel={wordCountLabel}
          saveStatus={saveStatus}
          saveStatusText={effectiveSaveStatusText}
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
