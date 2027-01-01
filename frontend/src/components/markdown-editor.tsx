import { syntaxTree } from "@codemirror/language";
import { Box, Flex, Tooltip } from "@radix-ui/themes";
import { useQuery } from "@tanstack/react-query";
import type { JSONContent } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Editor } from "@tiptap/react";
import { Clipboard, Copy, CornerDownLeft, Scissors } from "lucide-react";
import { AnimatePresence } from "motion/react";
import {
  Fragment,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import type * as Y from "yjs";

import { registerSelectionRangeProvider } from "@/features/plugins/selection";
import { fetchSettings } from "@/features/settings/lib/settings-api";
import type { DocumentCollaboration } from "@/hooks/use-document-collaboration";
import { readClipboardText, writeClipboardText } from "@/lib/clipboard";
import {
  computeMarkdownSourceSelectionRange,
  computePlainTextSelectionRange,
  resolveEditorPositionsFromDomRange,
  type EditorSelectionRange,
} from "@/lib/editor-selection-range";
import { useMarkdownEditorModeStore, type MarkdownEditorMode } from "@/stores";

import { CollaborationErrorOverlay } from "./collaboration-error-overlay";
import { ContextMenu, type ContextMenuItem, type ContextMenuPosition } from "./context-menu";
import { shouldHandleScopedEditorHotkey } from "./editor-shortcuts";
import {
  EditorStatusBar,
  type EditorStatusBarPluginContext,
  type EditorStatusBarScope,
} from "./editor-status-bar";
import {
  EditorToolbar,
  type EditorToolbarActions,
  type EditorToolbarExtraAction,
} from "./editor-toolbar";
import { ExternalLinkSafetyDialog } from "./external-link-safety-dialog";
import { FindReplacePanel } from "./find-replace-panel";
import {
  CodeMirrorMarkdownEditor,
  type CodeMirrorChangeInfo,
  type CodeMirrorMarkdownHandle,
  type CodeMirrorSelectionSnapshot,
} from "./markdown-cm/codemirror-markdown-editor";
import {
  captureActiveTableCellContext,
  getActiveTableCellEditorView,
  getActiveTableCellSelectionInOuterDoc,
  replaceTableCellContextRange,
  type TableCellContextSnapshot,
} from "./markdown-cm/table-widget";
import {
  applyEditsToYText,
  computeTextEdits,
  transformEditsThroughDelta,
  type YDeltaOp,
} from "./markdown-collaboration-sync";
import {
  createMarkdownEditorExtensions,
  MARKDOWN_COLLABORATION_SYNC_META,
  sanitizeParsedMarkdownDoc,
} from "./markdown-editor-config";
import {
  areCollectedFootnotesEqual,
  extractDocumentFootnotes,
  extractSourceFootnotes,
  findSourceFootnoteDefinitionOffset,
  getMaxFootnoteNumberFromSource,
  getNextFootnoteLabelFromSource,
  transactionMayAffectFootnotes,
  type CollectedFootnoteItem,
} from "./markdown-footnote";
import { getMarkdownLineNumberDigits, measureMarkdownEditorLines } from "./markdown-line-numbers";
import {
  classifyMarkdownLink,
  findAnchorHeadingElement,
  findAnchorHeadingOffsetInMarkdown,
} from "./markdown-link-utils";
import {
  applySourceLink,
  findSourceFootnoteDefinitionContent,
  indentSourceLines,
  insertSourceFootnote,
  insertSourceFootnoteInline,
  inspectSourceSelection,
  outdentSourceLines,
  setSourceHeading,
  toggleSourceCodeBlock,
  toggleSourceInlineWrap,
  toggleSourceLinePrefix,
  toggleSourceLinkInline,
  type MarkdownSourceToolbarAdapter,
} from "./markdown-source-commands";
import { findTextMatches, replaceAllMatchesInText, replaceMatchAt } from "./search-and-replace";
import { Spinner } from "./spinner";
import { TitleInput } from "./title-input";
import { toast } from "./toast";

const MARKDOWN_LOCAL_ORIGIN = "openfic-markdown-local";
const LOCAL_SYNC_DEBOUNCE_MS = 200;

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

export type MarkdownEditorSelection = {
  from: number;
  to: number;
  text: string;
} & EditorSelectionRange;

export interface MarkdownEditorController {
  getMode: () => MarkdownEditorMode;
  setMode: (mode: MarkdownEditorMode) => void;
  getContent: () => string;
  getSelection: () => MarkdownEditorSelection;
  setContent: (markdown: string) => void;
  insertText: (text: string) => void;
  flush: () => void;
}

export interface EditorScrollRequest {
  line: number;
  seq: number;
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
  controllerRef?: React.MutableRefObject<MarkdownEditorController | null>;
  onEditorChange?: (editor: Editor | null) => void;
  onSelectionChange?: (selection: MarkdownEditorSelection) => void;
  shouldEmitSelectionChange?: () => boolean;
  selectionSource?: { kind: "note" | "character" | "world-info"; id: string; projectId?: string };
  scrollTop?: number;
  onScrollPositionChange?: (scrollTop: number) => void;
  showLineNumbers?: boolean;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}

interface HoveredEditorLink {
  href: string;
  top: number;
  left: number;
  width: number;
  height: number;
}

interface HoveredFootnote {
  label: string;
  x: number;
  top: number;
  bottom: number;
}

function renderFootnoteInlineNodes(
  nodes: JSONContent[],
  onLinkClick?: (href: string, event: React.MouseEvent<HTMLAnchorElement>) => void,
): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === "hardBreak") {
      return <br key={index} />;
    }
    if (node.type === "footnoteReference") {
      const label = String(node.attrs?.label ?? "");
      return (
        <sup
          key={index}
          className="markdown-footnote-ref"
        >
          [{label}]
        </sup>
      );
    }
    if (node.type !== "text" || typeof node.text !== "string") {
      return node.content ? (
        <Fragment key={index}>{renderFootnoteInlineNodes(node.content, onLinkClick)}</Fragment>
      ) : null;
    }

    let content: ReactNode = node.text;
    for (const mark of node.marks ?? []) {
      switch (mark.type) {
        case "bold":
          content = <strong>{content}</strong>;
          break;
        case "italic":
          content = <em>{content}</em>;
          break;
        case "strike":
          content = <s>{content}</s>;
          break;
        case "underline":
          content = <u>{content}</u>;
          break;
        case "code":
          content = <code>{content}</code>;
          break;
        case "link": {
          const href = typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
          content = (
            <a
              href={href}
              onClick={(event) => onLinkClick?.(href, event)}
            >
              {content}
            </a>
          );
          break;
        }
      }
    }
    return <Fragment key={index}>{content}</Fragment>;
  });
}

function FootnoteHoverPanel({
  hovered,
  footnote,
  onLinkClick,
}: {
  hovered: HoveredFootnote | null;
  footnote: CollectedFootnoteItem | undefined;
  onLinkClick: (href: string, event: React.MouseEvent<HTMLAnchorElement>) => void;
}) {
  if (!hovered || !footnote) return null;

  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 800;
  const maxWidth = 340;
  const padding = 12;
  const left = Math.max(padding, Math.min(hovered.x - 16, viewportWidth - maxWidth - padding));
  const showAbove = hovered.bottom + 96 > viewportHeight && hovered.top > 96;
  const top = showAbove ? hovered.top - 8 : hovered.bottom + 8;

  return (
    <div
      className="markdown-footnote-popover"
      role="tooltip"
      data-placement={showAbove ? "top" : "bottom"}
      style={{ top, left }}
    >
      <div className="markdown-footnote-popover__content">
        {footnote.content.length > 0
          ? renderFootnoteInlineNodes(footnote.content, onLinkClick)
          : footnote.text}
      </div>
    </div>
  );
}

function EditorLinkTooltip({ link, hint }: { link: HoveredEditorLink | null; hint?: string }) {
  if (!link) return null;

  return (
    <Tooltip
      content={hint ? `${link.href} (${hint})` : link.href}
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

const NOOP = () => {};

function countLines(text: string): number {
  if (!text) return 1;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export function MarkdownEditorLoading({
  scope,
}: {
  scope: Exclude<EditorStatusBarScope, "chapter">;
}) {
  const editorMode = useMarkdownEditorModeStore((state) => state.mode);
  const isReadMode = editorMode === "read";

  return (
    <Box
      className="chapter-editor-shell"
      data-markdown-mode={editorMode}
    >
      {!isReadMode && (
        <EditorToolbar
          editor={null}
          onSave={NOOP}
          isSaving={false}
          hasChanges={false}
          isAgentLocked
          onOpenFind={NOOP}
          onOpenReplace={NOOP}
          showMarkdownTools
        />
      )}
      <Flex
        align="center"
        justify="center"
        style={{ flex: 1, minHeight: 0 }}
      >
        <Spinner size={18} />
      </Flex>
      <EditorStatusBar scope={scope} />
    </Box>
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
  controllerRef,
  onEditorChange,
  onSelectionChange,
  shouldEmitSelectionChange,
  selectionSource,
  scrollTop = 0,
  onScrollPositionChange,
  showLineNumbers: showLineNumbersProp,
  scrollRequest = null,
  isActive = true,
  onScrollRequestHandled,
}: MarkdownEditorProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const isMacPlatform =
    typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
  const { data: settings } = useQuery({
    queryKey: ["settings"],
    queryFn: fetchSettings,
    enabled: showLineNumbersProp === undefined,
  });
  const showLineNumbers = showLineNumbersProp ?? settings?.editorShowMarkdownLineNumbers ?? false;
  const editorMode = useMarkdownEditorModeStore((state) => state.mode);
  const setEditorMode = useMarkdownEditorModeStore((state) => state.setMode);
  const handleEditorModeChange = useCallback(
    (nextMode: MarkdownEditorMode) => {
      startTransition(() => {
        setEditorMode(nextMode);
      });
    },
    [setEditorMode],
  );
  const isReadMode = editorMode === "read";
  const isEditMode = editorMode === "edit";
  const isCollaborative = collaboration !== undefined;
  const sharedDocument = collaboration?.document;
  const hasCollaborationError = Boolean(collaboration?.error);
  const isCollaborationReadOnly = Boolean(collaboration?.isReadOnly);
  const isEditorLocked = isLocked || hasCollaborationError || isCollaborationReadOnly;
  const showEffectiveLineNumbers = showLineNumbers && !isReadMode;
  const selectionSourceId = selectionSource?.id;
  const selectionSourceKind = selectionSource?.kind;
  const selectionSourceProjectId = selectionSource?.projectId;
  const statusBarPluginContext = useMemo<EditorStatusBarPluginContext | undefined>(() => {
    if (!selectionSourceId || !selectionSourceKind) return undefined;
    const base = {
      projectId: selectionSourceProjectId ?? null,
      kind: selectionSourceKind,
    };
    if (selectionSourceKind === "note") return { ...base, noteId: selectionSourceId };
    if (selectionSourceKind === "character") return { ...base, characterId: selectionSourceId };
    return { ...base, entryId: selectionSourceId };
  }, [selectionSourceId, selectionSourceKind, selectionSourceProjectId]);
  const hasUnsavedChanges = hasChanges || (collaboration?.hasPendingChanges ?? false);

  // Multipart form submissions normalize line endings to CRLF.
  const normalizedContent = useMemo(() => content.replace(/\r\n?/g, "\n"), [content]);
  const initialCollaborativeContent = useMemo(
    () => (sharedDocument ? sharedDocument.getText("markdown").toString() : normalizedContent),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sharedDocument],
  );
  const initialMarkdown = isCollaborative ? initialCollaborativeContent : normalizedContent;

  const contentSyncedRef = useRef(initialMarkdown);
  const sourceMarkdownRef = useRef(initialMarkdown);
  const lastKnownYTextRef = useRef(initialMarkdown);
  const onSaveRef = useRef(onSave);
  const onLockedActionRef = useRef(onLockedAction);
  const onContentChangeRef = useRef(onContentChange);
  const onContentLimitExceededRef = useRef(onContentLimitExceeded);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const shouldEmitSelectionChangeRef = useRef(shouldEmitSelectionChange);
  const isLockedRef = useRef(isLocked);
  const isEditorLockedRef = useRef(isEditorLocked);
  const hasCollaborationErrorRef = useRef(hasCollaborationError);
  const isCollaborationReadOnlyRef = useRef(isCollaborationReadOnly);
  const flushCollaborationRef = useRef(collaboration?.flush);
  const editorModeRef = useRef<MarkdownEditorMode>(editorMode);
  const prevEditorModeRef = useRef<MarkdownEditorMode>(editorMode);
  const isCmComposingRef = useRef(false);
  const pendingRemoteBaseRef = useRef<string | null>(null);
  const pendingRemoteDeltasRef = useRef<YDeltaOp[][]>([]);
  const cmContextCellSnapshotRef = useRef<TableCellContextSnapshot | null>(null);
  const localSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cmRef = useRef<CodeMirrorMarkdownHandle | null>(null);
  const cmSelectionRef = useRef<CodeMirrorSelectionSnapshot>({
    from: 0,
    to: 0,
    canUndo: false,
    canRedo: false,
  });
  const cmToolbarSelectionStateRef = useRef<ReturnType<typeof inspectSourceSelection> | null>(null);
  const toolbarRafRef = useRef<number | null>(null);
  const docStatsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSearchActiveRef = useRef(false);
  const readFootnotesExistRef = useRef(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const editorContentRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const openFindRef = useRef<() => void>(() => {});
  const openReplaceRef = useRef<() => void>(() => {});
  const pendingSearchScrollRef = useRef(false);
  const searchTermRef = useRef("");
  const initialScrollTopRef = useRef(scrollTop);
  const latestScrollTopRef = useRef(scrollTop);
  const scrollPositionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHandledScrollSeqRef = useRef(0);
  const positionedScrollSeqRef = useRef(0);
  const skipInitialScrollRestoreRef = useRef(Boolean(scrollRequest));

  const [docStats, setDocStats] = useState(() => ({
    charCount: initialMarkdown.length,
    lineCount: countLines(initialMarkdown),
  }));
  const [searchRevision, setSearchRevision] = useState(0);
  const [cmToolbarKey, setCmToolbarKey] = useState("");
  const [pendingExternalLink, setPendingExternalLink] = useState<string | null>(null);
  const [hoveredEditorLink, setHoveredEditorLink] = useState<HoveredEditorLink | null>(null);
  const [hoveredFootnote, setHoveredFootnote] = useState<HoveredFootnote | null>(null);
  const [readFootnotes, setReadFootnotes] = useState<CollectedFootnoteItem[]>([]);
  const [isLinkModifierPressed, setIsLinkModifierPressed] = useState(false);
  const [findReplaceMode, setFindReplaceMode] = useState<"closed" | "find" | "replace">("closed");
  const [searchTerm, setSearchTerm] = useState("");
  const [replaceTerm, setReplaceTerm] = useState("");
  const [searchResultIndex, setSearchResultIndex] = useState(0);
  const [findFocusTrigger, setFindFocusTrigger] = useState(0);
  const [findResetTrigger, setFindResetTrigger] = useState(0);
  const [cmContextMenuPosition, setCmContextMenuPosition] = useState<ContextMenuPosition | null>(
    null,
  );
  const [cmPluginContextItems, setCmPluginContextItems] = useState<ContextMenuItem[]>([]);

  onSaveRef.current = onSave;
  onLockedActionRef.current = onLockedAction;
  onContentChangeRef.current = onContentChange;
  onContentLimitExceededRef.current = onContentLimitExceeded;
  onSelectionChangeRef.current = onSelectionChange;
  shouldEmitSelectionChangeRef.current = shouldEmitSelectionChange;
  isLockedRef.current = isLocked;
  isEditorLockedRef.current = isEditorLocked;
  hasCollaborationErrorRef.current = hasCollaborationError;
  isCollaborationReadOnlyRef.current = isCollaborationReadOnly;
  flushCollaborationRef.current = collaboration?.flush;
  editorModeRef.current = editorMode;

  useEffect(() => {
    if (!isEditMode) {
      setIsLinkModifierPressed(false);
      return;
    }

    const handleKeyChange = (event: KeyboardEvent) => {
      const pressed = event.ctrlKey || event.metaKey;
      setIsLinkModifierPressed((prev) => (prev === pressed ? prev : pressed));
    };
    const handleWindowBlur = () => {
      setIsLinkModifierPressed(false);
    };

    window.addEventListener("keydown", handleKeyChange);
    window.addEventListener("keyup", handleKeyChange);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyChange);
      window.removeEventListener("keyup", handleKeyChange);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [isEditMode]);

  const updateDocStatsFromText = useCallback((text: string) => {
    const charCount = text.length;
    const lineCount = countLines(text);
    setDocStats((prev) =>
      prev.charCount === charCount && prev.lineCount === lineCount
        ? prev
        : { charCount, lineCount },
    );
  }, []);

  const hoveredFootnoteItem = useMemo(() => {
    if (!hoveredFootnote) return undefined;
    if (isReadMode) {
      return readFootnotes.find((item) => item.label === hoveredFootnote.label);
    }
    if (!isEditMode) return undefined;
    const liveMarkdown = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
    sourceMarkdownRef.current = liveMarkdown;
    return extractSourceFootnotes(liveMarkdown).find(
      (item) => item.label === hoveredFootnote.label,
    );
  }, [hoveredFootnote, isEditMode, isReadMode, readFootnotes]);

  const flashFootnoteElement = useCallback((element: HTMLElement) => {
    element.classList.remove("markdown-footnote--flash");
    void element.offsetWidth;
    element.classList.add("markdown-footnote--flash");
    window.setTimeout(() => {
      element.classList.remove("markdown-footnote--flash");
    }, 1200);
  }, []);

  const jumpToFootnoteDefinition = useCallback(
    (label: string) => {
      if (editorModeRef.current !== "read") {
        const liveMarkdown = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
        sourceMarkdownRef.current = liveMarkdown;
        const offset = findSourceFootnoteDefinitionOffset(liveMarkdown, label);
        if (offset !== null) {
          cmRef.current?.setSelection(offset, offset);
          cmRef.current?.scrollToOffset(offset, scrollContainerRef.current);
        }
        return;
      }
      if (!editorContentRef.current) return;
      const escapedLabel =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(label)
          : label.replace(/"/g, '\\"');
      const defElement = editorContentRef.current.querySelector<HTMLElement>(
        `.markdown-footnotes [data-footnote-def="${escapedLabel}"]`,
      );
      if (defElement) {
        defElement.scrollIntoView({ behavior: "smooth", block: "center" });
        flashFootnoteElement(defElement);
      }
    },
    [flashFootnoteElement],
  );

  const jumpToFootnoteReference = useCallback(
    (label: string, occurrenceIndex = 0) => {
      if (!editorContentRef.current) return;
      const escapeValue = (value: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(value)
          : value.replace(/"/g, '\\"');
      const refKey = `${label}:${occurrenceIndex}`;
      const refElement =
        editorContentRef.current.querySelector<HTMLElement>(
          `[data-footnote-ref-key="${escapeValue(refKey)}"]`,
        ) ??
        editorContentRef.current.querySelector<HTMLElement>(
          `[data-footnote-ref="${escapeValue(label)}"]`,
        );
      if (refElement) {
        refElement.scrollIntoView({ behavior: "smooth", block: "center" });
        flashFootnoteElement(refElement);
      }
    },
    [flashFootnoteElement],
  );

  const openClassifiedLink = useCallback(
    (href: string) => {
      const action = classifyMarkdownLink(href);
      switch (action.kind) {
        case "anchor": {
          if (editorModeRef.current !== "read") {
            const text = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
            const offset = findAnchorHeadingOffsetInMarkdown(text, action.target);
            if (offset !== null) {
              cmRef.current?.scrollToOffset(offset, scrollContainerRef.current);
            }
            break;
          }
          const container = editorContentRef.current;
          const heading = container ? findAnchorHeadingElement(container, action.target) : null;
          heading?.scrollIntoView({ behavior: "smooth", block: "start" });
          break;
        }
        case "internal": {
          void navigate(action.to);
          break;
        }
        case "external": {
          setPendingExternalLink(action.url);
          break;
        }
        case "invalid": {
          break;
        }
      }
    },
    [navigate],
  );

  const handleEditorBodyClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (editorModeRef.current !== "read") return;
      const target = event.target;
      if (!(target instanceof Element)) return;

      const footnoteRef = target.closest<HTMLElement>("[data-footnote-ref]");
      if (footnoteRef && editorContentRef.current?.contains(footnoteRef)) {
        const label = footnoteRef.getAttribute("data-footnote-ref");
        if (!label) return;

        event.preventDefault();
        setHoveredFootnote(null);
        jumpToFootnoteDefinition(label);
        return;
      }

      const link = target.closest<HTMLAnchorElement>("a[href]");
      if (
        !link ||
        !editorContentRef.current?.contains(link) ||
        link.closest(".markdown-footnotes")
      ) {
        return;
      }

      const href = link.getAttribute("href");
      if (!href) return;

      event.preventDefault();
      setHoveredEditorLink(null);
      openClassifiedLink(href);
    },
    [jumpToFootnoteDefinition, openClassifiedLink],
  );

  const handleFootnoteLinkClick = useCallback(
    (href: string, event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      openClassifiedLink(href);
    },
    [openClassifiedLink],
  );

  const handleModifierLinkClick = useCallback(
    (href: string) => {
      setHoveredEditorLink(null);
      openClassifiedLink(href);
    },
    [openClassifiedLink],
  );

  const handleModifierFootnoteClick = useCallback(
    (label: string) => {
      setHoveredFootnote(null);
      jumpToFootnoteDefinition(label);
    },
    [jumpToFootnoteDefinition],
  );

  const clearHoverOverlays = useCallback(() => {
    setHoveredFootnote((prev) => (prev ? null : prev));
    setHoveredEditorLink((prev) => (prev ? null : prev));
  }, []);

  const handleEditorLinkMouseOver = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (editorModeRef.current === "source") {
        clearHoverOverlays();
        return;
      }
      const target = event.target;
      if (!(target instanceof Element) || !editorContentRef.current) {
        clearHoverOverlays();
        return;
      }

      const footnoteRef = target.closest<HTMLElement>("[data-footnote-ref]");
      if (footnoteRef && editorContentRef.current.contains(footnoteRef)) {
        const relatedTarget = event.relatedTarget;
        if (relatedTarget instanceof Node && footnoteRef.contains(relatedTarget)) return;

        const label = footnoteRef.getAttribute("data-footnote-ref");
        if (!label) {
          setHoveredFootnote((prev) => (prev ? null : prev));
          return;
        }
        const rect = footnoteRef.getBoundingClientRect();
        setHoveredEditorLink((prev) => (prev ? null : prev));
        setHoveredFootnote({
          label,
          x: event.clientX,
          top: rect.top,
          bottom: rect.bottom,
        });
        return;
      }

      setHoveredFootnote((prev) => (prev ? null : prev));

      const link = target.closest<HTMLElement>("a[href], .cm-md-link[data-md-href]");
      if (
        !link ||
        !editorContentRef.current.contains(link) ||
        link.closest(".markdown-footnotes")
      ) {
        setHoveredEditorLink((prev) => (prev ? null : prev));
        return;
      }

      const relatedTarget = event.relatedTarget;
      if (relatedTarget instanceof Node && link.contains(relatedTarget)) return;

      const rect = link.getBoundingClientRect();
      const href = link.getAttribute("data-md-href") ?? link.getAttribute("href");
      if (!href) {
        setHoveredEditorLink((prev) => (prev ? null : prev));
        return;
      }

      setHoveredEditorLink({
        href,
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      });
    },
    [clearHoverOverlays],
  );

  const handleEditorLinkMouseOut = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element) || !editorContentRef.current) return;

    const footnoteRef = target.closest<HTMLElement>("[data-footnote-ref]");
    if (footnoteRef && editorContentRef.current.contains(footnoteRef)) {
      const relatedTarget = event.relatedTarget;
      if (relatedTarget instanceof Node && footnoteRef.contains(relatedTarget)) return;
      setHoveredFootnote(null);
      return;
    }

    const link = target.closest<HTMLElement>("a[href], .cm-md-link[data-md-href]");
    if (!link || !editorContentRef.current.contains(link)) return;

    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && link.contains(relatedTarget)) return;
    setHoveredEditorLink(null);
  }, []);

  // Read-only Tiptap instance (always `editable: false`) used solely for `read` mode.
  const readEditorExtensions = useMemo(
    () =>
      createMarkdownEditorExtensions({
        placeholder: placeholder ?? "",
      }),
    [placeholder],
  );
  const readEditor = useEditor({
    extensions: readEditorExtensions,
    content: initialMarkdown,
    contentType: "markdown",
    editable: false,
  });
  const readEditorRef = useRef(readEditor);

  useEffect(() => {
    readEditorRef.current = readEditor;
    if (externalEditorRef) {
      externalEditorRef.current = readEditor;
    }
    onEditorChange?.(readEditor);
    return () => onEditorChange?.(null);
  }, [externalEditorRef, onEditorChange, readEditor]);

  useEffect(() => {
    if (!readEditor || readEditor.isDestroyed) {
      setReadFootnotes([]);
      return;
    }

    const syncFootnotes = () => {
      if (readEditor.isDestroyed) return;
      const next = extractDocumentFootnotes(readEditor.state.doc);
      readFootnotesExistRef.current = next.length > 0;
      setReadFootnotes((prev) => (areCollectedFootnotesEqual(prev, next) ? prev : next));
    };

    const handleTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      if (
        !readFootnotesExistRef.current &&
        !transactionMayAffectFootnotes(
          transaction.before,
          transaction.doc,
          transaction,
          false,
          true,
        )
      ) {
        return;
      }
      syncFootnotes();
    };

    syncFootnotes();
    readEditor.on("transaction", handleTransaction);
    return () => {
      readEditor.off("transaction", handleTransaction);
    };
  }, [readEditor]);

  useEffect(() => {
    if (editorMode === "source") {
      setHoveredFootnote(null);
      setHoveredEditorLink(null);
    }
  }, [editorMode]);

  const flushLocalEdits = useCallback(
    (explicitMarkdown?: string) => {
      if (localSyncTimerRef.current) {
        clearTimeout(localSyncTimerRef.current);
        localSyncTimerRef.current = null;
      }
      if (isEditorLockedRef.current) return;
      const liveMarkdown =
        explicitMarkdown ?? cmRef.current?.getValue() ?? sourceMarkdownRef.current;
      sourceMarkdownRef.current = liveMarkdown;

      if (sharedDocument) {
        if (isCmComposingRef.current || pendingRemoteDeltasRef.current.length > 0) return;
        const yText = sharedDocument.getText("markdown");
        const currentYText = yText.toString();
        if (liveMarkdown === currentYText) return;
        const edits = computeTextEdits(currentYText, liveMarkdown);
        applyEditsToYText(yText, edits, MARKDOWN_LOCAL_ORIGIN);
        const updatedYText = yText.toString();
        lastKnownYTextRef.current = updatedYText;
        sourceMarkdownRef.current = updatedYText;
        contentSyncedRef.current = updatedYText;
        onContentChangeRef.current(updatedYText);
        return;
      }

      if (liveMarkdown !== contentSyncedRef.current) {
        contentSyncedRef.current = liveMarkdown;
        onContentChangeRef.current(liveMarkdown);
      }
    },
    [sharedDocument],
  );

  const scheduleLocalFlush = useCallback(() => {
    if (sharedDocument && isCmComposingRef.current) return;
    if (localSyncTimerRef.current) {
      clearTimeout(localSyncTimerRef.current);
    }
    localSyncTimerRef.current = setTimeout(() => {
      localSyncTimerRef.current = null;
      flushLocalEdits();
    }, LOCAL_SYNC_DEBOUNCE_MS);
  }, [flushLocalEdits, sharedDocument]);

  useEffect(() => {
    return () => {
      if (localSyncTimerRef.current) {
        flushLocalEdits();
      }
      if (docStatsTimerRef.current) {
        clearTimeout(docStatsTimerRef.current);
        docStatsTimerRef.current = null;
      }
      if (searchSyncTimerRef.current) {
        clearTimeout(searchSyncTimerRef.current);
        searchSyncTimerRef.current = null;
      }
      if (toolbarRafRef.current !== null) {
        window.cancelAnimationFrame(toolbarRafRef.current);
        toolbarRafRef.current = null;
      }
    };
  }, [flushLocalEdits]);

  // Yjs collaboration remote sync directly onto the single lossless CM6 buffer.
  useEffect(() => {
    if (!sharedDocument) return;
    const yText = sharedDocument.getText("markdown");
    lastKnownYTextRef.current = yText.toString();

    const handleYTextChange = (event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (transaction.origin === MARKDOWN_LOCAL_ORIGIN) return;

      const hasPendingLocalSync = localSyncTimerRef.current !== null;
      if (localSyncTimerRef.current) {
        clearTimeout(localSyncTimerRef.current);
        localSyncTimerRef.current = null;
      }

      // Defer remote Yjs deltas while IME composition is active so in-progress local input is never overwritten.
      if (isCmComposingRef.current) {
        if (pendingRemoteBaseRef.current === null) {
          pendingRemoteBaseRef.current = lastKnownYTextRef.current;
        }
        pendingRemoteDeltasRef.current.push(event.delta as YDeltaOp[]);
        return;
      }

      const prevBase = lastKnownYTextRef.current;
      const localMarkdown = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
      sourceMarkdownRef.current = localMarkdown;
      if (hasPendingLocalSync && !isEditorLockedRef.current && localMarkdown !== prevBase) {
        const transformedEdits = transformEditsThroughDelta(
          computeTextEdits(prevBase, localMarkdown),
          event.delta as YDeltaOp[],
        );
        if (transformedEdits.length > 0) {
          applyEditsToYText(yText, transformedEdits, MARKDOWN_LOCAL_ORIGIN);
        }
      }

      const remoteMarkdown = yText.toString();
      lastKnownYTextRef.current = remoteMarkdown;
      sourceMarkdownRef.current = remoteMarkdown;
      contentSyncedRef.current = remoteMarkdown;
      updateDocStatsFromText(remoteMarkdown);
      if (isSearchActiveRef.current) setSearchRevision((rev) => rev + 1);
      cmRef.current?.applyMinimalRemoteText(remoteMarkdown);
      if (editorModeRef.current === "read" && readEditorRef.current) {
        applyRemoteMarkdownToEditor(readEditorRef.current, remoteMarkdown);
      }
      onContentChangeRef.current(remoteMarkdown);
    };

    yText.observe(handleYTextChange);

    const latestRemote = yText.toString();
    if (latestRemote !== sourceMarkdownRef.current) {
      lastKnownYTextRef.current = latestRemote;
      sourceMarkdownRef.current = latestRemote;
      contentSyncedRef.current = latestRemote;
      updateDocStatsFromText(latestRemote);
      if (isSearchActiveRef.current) setSearchRevision((rev) => rev + 1);
      cmRef.current?.applyMinimalRemoteText(latestRemote);
      if (editorModeRef.current === "read" && readEditorRef.current) {
        applyRemoteMarkdownToEditor(readEditorRef.current, latestRemote);
      }
      onContentChangeRef.current(latestRemote);
    }

    return () => {
      yText.unobserve(handleYTextChange);
      pendingRemoteBaseRef.current = null;
      pendingRemoteDeltasRef.current = [];
    };
  }, [sharedDocument, updateDocStatsFromText]);

  // Initial CRDT snapshot sync to parent on mount.
  useEffect(() => {
    if (!isCollaborative) return;
    if (initialCollaborativeContent !== normalizedContent) {
      onContentChangeRef.current(initialCollaborativeContent);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCollaborative, sharedDocument]);

  // External non-collaborative content updates (e.g. tab reload or external revert).
  useEffect(() => {
    if (isCollaborative) return;
    if (normalizedContent === contentSyncedRef.current) return;

    contentSyncedRef.current = normalizedContent;
    sourceMarkdownRef.current = normalizedContent;
    updateDocStatsFromText(normalizedContent);
    if (isSearchActiveRef.current) setSearchRevision((rev) => rev + 1);
    cmRef.current?.setValue(normalizedContent, { remote: true, addToHistory: false });
    if (editorModeRef.current === "read" && readEditorRef.current) {
      readEditorRef.current.commands.setContent(normalizedContent, {
        contentType: "markdown",
        emitUpdate: false,
      });
    }
  }, [isCollaborative, normalizedContent, updateDocStatsFromText]);

  // Sync read-only Tiptap only when entering `read` mode.
  useEffect(() => {
    const prevMode = prevEditorModeRef.current;
    if (prevMode === editorMode) return;
    prevEditorModeRef.current = editorMode;

    if (prevMode !== "read") {
      flushLocalEdits();
    }

    if (editorMode === "read") {
      const currentEditor = readEditorRef.current;
      if (currentEditor && !currentEditor.isDestroyed) {
        const latestMarkdown = sharedDocument
          ? sharedDocument.getText("markdown").toString()
          : sourceMarkdownRef.current;
        applyRemoteMarkdownToEditor(currentEditor, latestMarkdown);
      }
    }
  }, [editorMode, flushLocalEdits, sharedDocument]);

  const syncToolbarAndPluginSelection = useCallback(() => {
    const snapshot = cmSelectionRef.current;
    const cmView = cmRef.current?.getView();
    const activeCellView =
      editorModeRef.current === "edit" ? getActiveTableCellEditorView(cmView) : null;
    if (editorModeRef.current !== "read" && cmView) {
      const targetView = activeCellView ?? cmView;
      const doc = targetView.state.doc;
      const selFrom = activeCellView
        ? targetView.state.selection.main.from
        : Math.max(0, Math.min(snapshot.from, doc.length));
      const selTo = activeCellView
        ? targetView.state.selection.main.to
        : Math.max(selFrom, Math.min(snapshot.to, doc.length));
      const startLine = doc.lineAt(selFrom);
      const endLine = doc.lineAt(selTo);
      const slice = doc.sliceString(startLine.from, endLine.to);

      let isCodeBlock = false;
      if (!activeCellView) {
        syntaxTree(cmView.state).iterate({
          from: selFrom,
          to: selTo,
          enter(node) {
            if (node.name === "FencedCode") {
              isCodeBlock = node.from <= selFrom && node.to >= selTo;
              return false;
            }
            return undefined;
          },
        });
      }

      const localState = inspectSourceSelection(
        slice,
        selFrom - startLine.from,
        selTo - startLine.from,
        { isCodeBlock },
      );
      const state = {
        ...localState,
        linkMatch: localState.linkMatch
          ? {
              ...localState.linkMatch,
              start: localState.linkMatch.start + startLine.from,
              end: localState.linkMatch.end + startLine.from,
            }
          : null,
        footnoteRefMatch: localState.footnoteRefMatch
          ? {
              ...localState.footnoteRefMatch,
              start: localState.footnoteRefMatch.start + startLine.from,
              end: localState.footnoteRefMatch.end + startLine.from,
            }
          : null,
      };
      cmToolbarSelectionStateRef.current = state;

      const hasSelection = selTo > selFrom;
      const nextToolbarKey = [
        state.headingValue,
        state.activeMarks.bold ? 1 : 0,
        state.activeMarks.italic ? 1 : 0,
        state.activeMarks.strike ? 1 : 0,
        state.activeMarks.underline ? 1 : 0,
        state.activeMarks.code ? 1 : 0,
        state.activeMarks.blockquote ? 1 : 0,
        state.activeMarks.codeBlock ? 1 : 0,
        state.activeMarks.link ? 1 : 0,
        state.activeMarks.footnote ? 1 : 0,
        state.activeMarks.bulletList ? 1 : 0,
        state.activeMarks.orderedList ? 1 : 0,
        state.activeMarks.taskList ? 1 : 0,
        hasSelection ? 1 : 0,
        snapshot.canUndo ? 1 : 0,
        snapshot.canRedo ? 1 : 0,
      ].join("|");
      setCmToolbarKey((prev) => (prev === nextToolbarKey ? prev : nextToolbarKey));
    }

    if (
      editorModeRef.current !== "read" &&
      onSelectionChangeRef.current &&
      (shouldEmitSelectionChangeRef.current?.() ?? true)
    ) {
      const text = cmView ? cmView.state.doc.toString() : sourceMarkdownRef.current;
      const cellSel =
        editorModeRef.current === "edit" && activeCellView
          ? getActiveTableCellSelectionInOuterDoc(cmView)
          : null;
      if (activeCellView && !cellSel) return;
      const from = cellSel ? cellSel.from : snapshot.from;
      const to = cellSel ? cellSel.to : snapshot.to;
      const range = computePlainTextSelectionRange(text, from, to);
      onSelectionChangeRef.current({
        from,
        to,
        text: cellSel ? cellSel.text : text.slice(from, to),
        ...range,
      });
    }
  }, []);

  const scheduleToolbarSync = useCallback(() => {
    if (toolbarRafRef.current !== null) return;
    toolbarRafRef.current = window.requestAnimationFrame(() => {
      toolbarRafRef.current = null;
      syncToolbarAndPluginSelection();
    });
  }, [syncToolbarAndPluginSelection]);

  useEffect(() => {
    if (!isReadMode) {
      scheduleToolbarSync();
    }
  }, [isReadMode, scheduleToolbarSync]);

  const scheduleDocStatsUpdate = useCallback((charCount: number, lineCount: number) => {
    if (docStatsTimerRef.current) {
      clearTimeout(docStatsTimerRef.current);
    }
    docStatsTimerRef.current = setTimeout(() => {
      docStatsTimerRef.current = null;
      setDocStats((prev) =>
        prev.charCount === charCount && prev.lineCount === lineCount
          ? prev
          : { charCount, lineCount },
      );
    }, 150);
  }, []);

  const scheduleSearchSync = useCallback(() => {
    if (!isSearchActiveRef.current) return;
    if (searchSyncTimerRef.current) {
      clearTimeout(searchSyncTimerRef.current);
    }
    searchSyncTimerRef.current = setTimeout(() => {
      searchSyncTimerRef.current = null;
      if (isSearchActiveRef.current) {
        setSearchRevision((rev) => rev + 1);
      }
    }, 80);
  }, []);

  const handleCmChange = useCallback(
    (info: CodeMirrorChangeInfo) => {
      if (isEditorLockedRef.current) return;
      clearHoverOverlays();
      isCmComposingRef.current = info.isComposing;
      scheduleDocStatsUpdate(info.charCount, info.lineCount);
      scheduleSearchSync();
      scheduleLocalFlush();
    },
    [clearHoverOverlays, scheduleDocStatsUpdate, scheduleLocalFlush, scheduleSearchSync],
  );

  const handleCmCompositionEnd = useCallback(
    (nextValue: string) => {
      isCmComposingRef.current = false;
      sourceMarkdownRef.current = nextValue;
      if (sharedDocument && pendingRemoteDeltasRef.current.length > 0) {
        if (localSyncTimerRef.current) {
          clearTimeout(localSyncTimerRef.current);
          localSyncTimerRef.current = null;
        }
        const yText = sharedDocument.getText("markdown");
        const base = pendingRemoteBaseRef.current ?? lastKnownYTextRef.current;
        const deltas = pendingRemoteDeltasRef.current;
        pendingRemoteBaseRef.current = null;
        pendingRemoteDeltasRef.current = [];

        if (!isEditorLockedRef.current && nextValue !== base) {
          let transformedEdits = computeTextEdits(base, nextValue);
          for (const delta of deltas) {
            transformedEdits = transformEditsThroughDelta(transformedEdits, delta);
          }
          if (transformedEdits.length > 0) {
            applyEditsToYText(yText, transformedEdits, MARKDOWN_LOCAL_ORIGIN);
          }
        }

        const mergedMarkdown = yText.toString();
        lastKnownYTextRef.current = mergedMarkdown;
        sourceMarkdownRef.current = mergedMarkdown;
        contentSyncedRef.current = mergedMarkdown;
        updateDocStatsFromText(mergedMarkdown);
        scheduleSearchSync();
        cmRef.current?.applyMinimalRemoteText(mergedMarkdown);
        if (editorModeRef.current === "read" && readEditorRef.current) {
          applyRemoteMarkdownToEditor(readEditorRef.current, mergedMarkdown);
        }
        onContentChangeRef.current(mergedMarkdown);
        return;
      }

      updateDocStatsFromText(nextValue);
      scheduleSearchSync();
      if (sharedDocument) {
        flushLocalEdits(nextValue);
      } else {
        scheduleLocalFlush();
      }
    },
    [
      flushLocalEdits,
      scheduleLocalFlush,
      scheduleSearchSync,
      sharedDocument,
      updateDocStatsFromText,
    ],
  );

  const handleCmBeforeUnmount = useCallback(
    (latestMarkdown: string, hasPendingComposition: boolean) => {
      if (
        sharedDocument &&
        (hasPendingComposition ||
          isCmComposingRef.current ||
          pendingRemoteDeltasRef.current.length > 0)
      ) {
        handleCmCompositionEnd(latestMarkdown);
        return;
      }
      if (localSyncTimerRef.current || hasPendingComposition || isCmComposingRef.current) {
        flushLocalEdits(latestMarkdown);
      }
    },
    [flushLocalEdits, handleCmCompositionEnd, sharedDocument],
  );

  const handleCmSelectionChange = useCallback(
    (snapshot: CodeMirrorSelectionSnapshot) => {
      clearHoverOverlays();
      cmSelectionRef.current = snapshot;
      scheduleToolbarSync();
    },
    [clearHoverOverlays, scheduleToolbarSync],
  );

  const closeFindReplace = useCallback(() => {
    searchTermRef.current = "";
    setFindReplaceMode("closed");
    setSearchTerm("");
    setReplaceTerm("");
    setSearchResultIndex(0);
    setFindResetTrigger((count) => count + 1);
    cmRef.current?.setSearchHighlight([], 0);
  }, []);

  const openFind = useCallback(() => {
    if (editorModeRef.current === "read" || hasCollaborationErrorRef.current) return;
    if (isLockedRef.current) {
      onLockedActionRef.current?.();
      return;
    }
    setFindReplaceMode("find");
    setFindFocusTrigger((count) => count + 1);
  }, []);

  const openReplace = useCallback(() => {
    if (
      editorModeRef.current === "read" ||
      hasCollaborationErrorRef.current ||
      isCollaborationReadOnlyRef.current
    ) {
      return;
    }
    if (isLockedRef.current) {
      onLockedActionRef.current?.();
      return;
    }
    setFindReplaceMode("replace");
    setFindFocusTrigger((count) => count + 1);
  }, []);

  openFindRef.current = openFind;
  openReplaceRef.current = openReplace;

  useEffect(() => {
    if (isLocked || hasCollaborationError || isReadMode) {
      closeFindReplace();
    } else if (isCollaborationReadOnly && findReplaceMode === "replace") {
      setFindReplaceMode("find");
    }
  }, [
    closeFindReplace,
    findReplaceMode,
    hasCollaborationError,
    isCollaborationReadOnly,
    isLocked,
    isReadMode,
  ]);

  const isSearchActive = !isReadMode && findReplaceMode !== "closed" && searchTerm.length > 0;
  isSearchActiveRef.current = isSearchActive;
  const searchMatches = useMemo(() => {
    if (!isSearchActive || searchRevision < 0) return [];
    const currentText = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
    sourceMarkdownRef.current = currentText;
    return findTextMatches(currentText, searchTerm);
  }, [isSearchActive, searchRevision, searchTerm]);
  const clampedSearchResultIndex =
    searchMatches.length === 0
      ? 0
      : Math.min(Math.max(0, searchResultIndex), searchMatches.length - 1);

  useEffect(() => {
    if (!isSearchActive) {
      cmRef.current?.setSearchHighlight([], 0);
      return;
    }
    cmRef.current?.setSearchHighlight(searchMatches, clampedSearchResultIndex);
  }, [clampedSearchResultIndex, isSearchActive, searchMatches]);

  useEffect(() => {
    if (!pendingSearchScrollRef.current || isReadMode) return;
    pendingSearchScrollRef.current = false;
    const match = searchMatches[clampedSearchResultIndex];
    if (match) {
      cmRef.current?.scrollToOffset(match.from, scrollContainerRef.current);
    }
  }, [clampedSearchResultIndex, isReadMode, searchMatches]);

  const handleSearchTermChange = useCallback((value: string) => {
    searchTermRef.current = value;
    startTransition(() => {
      setSearchTerm(value);
      setSearchResultIndex(0);
    });
  }, []);

  const handleReplaceTermChange = useCallback((value: string) => {
    setReplaceTerm(value);
  }, []);

  const handleFindPrevious = useCallback(() => {
    const count = searchMatches.length;
    if (count === 0) return;
    if (count === 1) {
      cmRef.current?.scrollToOffset(searchMatches[0].from, scrollContainerRef.current);
      return;
    }
    pendingSearchScrollRef.current = true;
    setSearchResultIndex((prev) => {
      const current = Math.min(Math.max(0, prev), count - 1);
      return (current - 1 + count) % count;
    });
  }, [searchMatches]);

  const handleFindNext = useCallback(() => {
    const count = searchMatches.length;
    if (count === 0) return;
    if (count === 1) {
      cmRef.current?.scrollToOffset(searchMatches[0].from, scrollContainerRef.current);
      return;
    }
    pendingSearchScrollRef.current = true;
    setSearchResultIndex((prev) => {
      const current = Math.min(Math.max(0, prev), count - 1);
      return (current + 1) % count;
    });
  }, [searchMatches]);

  const handleFindReplace = useCallback(() => {
    if (isEditorLockedRef.current) return;
    const liveSearchTerm = searchTermRef.current;
    const currentText = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
    sourceMarkdownRef.current = currentText;
    // Always recompute against the current document so debounced match ranges never go stale.
    const matches = findTextMatches(currentText, liveSearchTerm);
    const matchIndex =
      matches.length === 0 ? 0 : Math.min(Math.max(0, searchResultIndex), matches.length - 1);
    const match = matches[matchIndex];
    if (!match) return;
    cmRef.current?.replaceRange(match.from, match.to, replaceTerm);
    // Fallback keep ref synchronized in case event listener ran asynchronously.
    const nextText = replaceMatchAt(currentText, match, replaceTerm);
    if (cmRef.current && cmRef.current.getValue() !== nextText) {
      cmRef.current.setValue(nextText, { remote: false, addToHistory: true });
    }
    setSearchRevision((rev) => rev + 1);
  }, [replaceTerm, searchResultIndex]);

  const handleFindReplaceAll = useCallback(() => {
    if (isEditorLockedRef.current) return;
    const liveSearchTerm = searchTermRef.current;
    const currentText = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
    sourceMarkdownRef.current = currentText;
    const matches = findTextMatches(currentText, liveSearchTerm);
    if (matches.length === 0) return;
    cmRef.current?.replaceRanges(
      matches.map((match) => ({ from: match.from, to: match.to, insert: replaceTerm })),
    );
    const nextText = replaceAllMatchesInText(currentText, matches, replaceTerm);
    if (cmRef.current && cmRef.current.getValue() !== nextText) {
      cmRef.current.setValue(nextText, { remote: false, addToHistory: true });
    }
    setSearchResultIndex(0);
    setSearchRevision((rev) => rev + 1);
  }, [replaceTerm]);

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
    clearHoverOverlays();
    if (!onScrollPositionChange) return;

    const scrollPosition = scrollContainerRef.current?.scrollTop;
    if (scrollPosition === undefined) return;

    latestScrollTopRef.current = scrollPosition;
    if (scrollPositionTimerRef.current) return;

    scrollPositionTimerRef.current = setTimeout(() => {
      scrollPositionTimerRef.current = null;
      onScrollPositionChange?.(latestScrollTopRef.current);
    }, 250);
  }, [clearHoverOverlays, onScrollPositionChange]);

  useEffect(() => {
    if (!onScrollPositionChange) return;
    return flushScrollPosition;
  }, [flushScrollPosition, onScrollPositionChange]);

  useLayoutEffect(() => {
    if (scrollRequest && lastHandledScrollSeqRef.current !== scrollRequest.seq) {
      skipInitialScrollRestoreRef.current = true;
    }
  }, [scrollRequest]);

  useEffect(() => {
    if (!onScrollPositionChange || skipInitialScrollRestoreRef.current) return;

    let restoreFrameId: number | null = null;
    const frameId = window.requestAnimationFrame(() => {
      restoreFrameId = window.requestAnimationFrame(() => {
        if (skipInitialScrollRestoreRef.current) return;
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
  }, [onScrollPositionChange]);

  const triggerSave = useCallback(() => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    if (isLocked) {
      onLockedAction?.();
      return;
    }
    flushLocalEdits();
    collaboration?.flush();
    onSave();
  }, [
    collaboration,
    flushLocalEdits,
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

  const shouldHandleFindHotkey = useCallback(
    (event: KeyboardEvent) =>
      editorModeRef.current !== "read" &&
      shouldHandleScopedEditorHotkey(event, shellRef.current, isActive),
    [isActive],
  );

  useHotkeys(
    "mod+f",
    (event) => {
      if (!shouldHandleFindHotkey(event)) return;
      event.preventDefault();
      openFind();
    },
    { enableOnFormTags: true, enabled: isActive && !isReadMode },
  );

  useHotkeys(
    "mod+h",
    (event) => {
      if (!shouldHandleFindHotkey(event)) return;
      event.preventDefault();
      openReplace();
    },
    { enableOnFormTags: true, enabled: isActive && !isReadMode },
  );

  // Scroll to line requests (`{ line, seq }`).
  useLayoutEffect(() => {
    if (!scrollRequest || scrollRequest.line < 1 || !isActive) return;
    if (lastHandledScrollSeqRef.current === scrollRequest.seq) return;
    if (editorMode === "read" && (!readEditor || readEditor.isDestroyed)) return;

    let frameId: number | null = null;
    let cancelled = false;

    const attemptScroll = (commitAfterAsync = false): boolean => {
      if (cancelled) return true;
      const scrollContainer = scrollContainerRef.current;
      const contentEl = editorContentRef.current;
      if (!scrollContainer || !contentEl || scrollContainer.clientHeight <= 0) return false;

      if (editorMode !== "read") {
        const ok = cmRef.current?.scrollToLine(scrollRequest.line, scrollContainer) ?? false;
        if (!ok) return false;
        latestScrollTopRef.current = scrollContainer.scrollTop;
        positionedScrollSeqRef.current = scrollRequest.seq;
        if (commitAfterAsync) {
          onScrollPositionChange?.(latestScrollTopRef.current);
          lastHandledScrollSeqRef.current = scrollRequest.seq;
          onScrollRequestHandled?.(scrollRequest.seq);
        }
        return true;
      }

      if (!readEditor || readEditor.isDestroyed || !readEditor.view.dom.isConnected) return false;
      const liveMarkdown = sharedDocument
        ? sharedDocument.getText("markdown").toString()
        : sourceMarkdownRef.current;
      const items = measureMarkdownEditorLines(readEditor, contentEl, liveMarkdown);
      let targetTop: number | null = null;
      if (items.length === 0) {
        if (liveMarkdown.trim().length > 0 && readEditor.state.doc.content.size > 0) {
          return false;
        }
        targetTop = 0;
      } else {
        const targetItem =
          items.find((item) => item.lineNumber === scrollRequest.line) ??
          items.find((item) => item.lineNumber > scrollRequest.line) ??
          items[items.length - 1];
        if (targetItem) {
          const containerRect = scrollContainer.getBoundingClientRect();
          const contentRect = contentEl.getBoundingClientRect();
          const topInScroll =
            contentRect.top - containerRect.top + scrollContainer.scrollTop + targetItem.top;
          targetTop = Math.max(
            0,
            topInScroll - (scrollContainer.clientHeight - targetItem.height) / 2,
          );
        }
      }
      if (targetTop === null) return false;
      const maxScrollTop = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
      const clampedTop = Math.min(targetTop, maxScrollTop);
      scrollContainer.scrollTop = clampedTop;
      latestScrollTopRef.current = clampedTop;
      positionedScrollSeqRef.current = scrollRequest.seq;
      if (commitAfterAsync) {
        onScrollPositionChange?.(clampedTop);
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
    editorMode,
    isActive,
    onScrollPositionChange,
    onScrollRequestHandled,
    readEditor,
    scrollRequest,
    sharedDocument,
  ]);

  useEffect(() => {
    if (!scrollRequest || scrollRequest.line < 1 || !isActive) return;
    if (lastHandledScrollSeqRef.current === scrollRequest.seq) return;
    if (positionedScrollSeqRef.current !== scrollRequest.seq) return;

    onScrollPositionChange?.(latestScrollTopRef.current);
    lastHandledScrollSeqRef.current = scrollRequest.seq;
    onScrollRequestHandled?.(scrollRequest.seq);
  }, [isActive, onScrollPositionChange, onScrollRequestHandled, scrollRequest]);

  // Controller API for plugins & external callers.
  useEffect(() => {
    if (!controllerRef) return;
    const controller: MarkdownEditorController = {
      getMode: () => editorModeRef.current,
      setMode: (nextMode) => handleEditorModeChange(nextMode),
      getContent: () => {
        if (sharedDocument) {
          flushLocalEdits();
          return sharedDocument.getText("markdown").toString();
        }
        return cmRef.current?.getValue() ?? sourceMarkdownRef.current;
      },
      getSelection: () => {
        if (editorModeRef.current !== "read") {
          const text = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
          const cellSel =
            editorModeRef.current === "edit"
              ? getActiveTableCellSelectionInOuterDoc(cmRef.current?.getView())
              : null;
          if (cellSel) {
            const range = computePlainTextSelectionRange(text, cellSel.from, cellSel.to);
            return { from: cellSel.from, to: cellSel.to, text: cellSel.text, ...range };
          }
          const sel = cmRef.current?.getSelection() ?? cmSelectionRef.current;
          const range = computePlainTextSelectionRange(text, sel.from, sel.to);
          return { from: sel.from, to: sel.to, text: text.slice(sel.from, sel.to), ...range };
        }
        const currentEditor = readEditorRef.current;
        if (!currentEditor || currentEditor.isDestroyed) {
          return {
            from: 0,
            to: 0,
            text: "",
            start: { line: 1, column: 1 },
            end: { line: 1, column: 1 },
            characterCount: 0,
          };
        }
        const { from, to } = currentEditor.state.selection;
        const range = computeMarkdownSourceSelectionRange(
          currentEditor,
          sourceMarkdownRef.current,
          from,
          to,
        );
        return {
          from,
          to,
          text: currentEditor.state.doc.textBetween(from, to, "\n"),
          ...range,
        };
      },
      setContent: (markdown: string) => {
        if (isEditorLockedRef.current || editorModeRef.current === "read") return;
        const normalized = markdown.replace(/\r\n?/g, "\n");
        if (cmRef.current) {
          cmRef.current.setValue(normalized, { remote: false, addToHistory: true });
        }
        sourceMarkdownRef.current = normalized;
        updateDocStatsFromText(normalized);
        if (isSearchActiveRef.current) setSearchRevision((rev) => rev + 1);
        flushLocalEdits();
      },
      insertText: (text: string) => {
        if (isEditorLockedRef.current || editorModeRef.current === "read") return;
        const activeCellView =
          editorModeRef.current === "edit"
            ? getActiveTableCellEditorView(cmRef.current?.getView())
            : null;
        if (activeCellView) {
          const normalizedInsert = text.replace(/\r\n?/g, "\n");
          const { from, to } = activeCellView.state.selection.main;
          activeCellView.dispatch({
            changes: { from, to, insert: normalizedInsert },
            selection: { anchor: from + normalizedInsert.length },
            userEvent: "input",
          });
          activeCellView.focus();
          const next = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
          sourceMarkdownRef.current = next;
          updateDocStatsFromText(next);
          if (isSearchActiveRef.current) setSearchRevision((rev) => rev + 1);
          flushLocalEdits();
          return;
        }
        if (cmRef.current) {
          const sel = cmRef.current.getSelection();
          cmRef.current.replaceRange(sel.from, sel.to, text);
          const next = cmRef.current.getValue();
          sourceMarkdownRef.current = next;
          updateDocStatsFromText(next);
          if (isSearchActiveRef.current) setSearchRevision((rev) => rev + 1);
          flushLocalEdits();
          return;
        }
        const next = sourceMarkdownRef.current + text;
        sourceMarkdownRef.current = next;
        updateDocStatsFromText(next);
        if (isSearchActiveRef.current) setSearchRevision((rev) => rev + 1);
        flushLocalEdits();
      },
      flush: () => {
        flushLocalEdits();
      },
    };
    controllerRef.current = controller;
    return () => {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [
    controllerRef,
    flushLocalEdits,
    handleEditorModeChange,
    sharedDocument,
    updateDocStatsFromText,
  ]);

  // Plugin selection range provider.
  useEffect(() => {
    const container = editorContentRef.current;
    if (!container || !selectionSource) return;
    return registerSelectionRangeProvider(container, (domRange) => {
      if (editorModeRef.current !== "read") {
        const cmView = cmRef.current?.getView();
        if (!cmView) return null;
        if (editorModeRef.current === "edit") {
          const activeCellView = getActiveTableCellEditorView(cmView);
          if (
            activeCellView &&
            activeCellView.contentDOM.contains(domRange.startContainer) &&
            activeCellView.contentDOM.contains(domRange.endContainer)
          ) {
            const cellSel = getActiveTableCellSelectionInOuterDoc(cmView);
            if (cellSel) {
              return computePlainTextSelectionRange(
                cmView.state.doc.toString(),
                cellSel.from,
                cellSel.to,
              );
            }
          }
        }
        try {
          if (
            cmView.contentDOM.contains(domRange.startContainer) &&
            cmView.contentDOM.contains(domRange.endContainer)
          ) {
            const startPos = cmView.posAtDOM(domRange.startContainer, domRange.startOffset);
            const endPos = cmView.posAtDOM(domRange.endContainer, domRange.endOffset);
            const from = Math.min(startPos, endPos);
            const to = Math.max(startPos, endPos);
            return computePlainTextSelectionRange(cmView.state.doc.toString(), from, to);
          }
        } catch {
          // Fall back to CM6 selection state.
        }
        const { from, to } = cmView.state.selection.main;
        return computePlainTextSelectionRange(
          cmView.state.doc.toString(),
          Math.min(from, to),
          Math.max(from, to),
        );
      }
      const currentEditor = readEditorRef.current;
      if (!currentEditor || currentEditor.isDestroyed) return null;
      const { from, to } = resolveEditorPositionsFromDomRange(currentEditor, domRange);
      return computeMarkdownSourceSelectionRange(
        currentEditor,
        sourceMarkdownRef.current,
        from,
        to,
      );
    });
  }, [selectionSource]);

  const handleTitleBlur = useCallback(() => {
    if (hasChanges && !isEditorLocked && !isSaveBlocked) {
      onSave();
    }
  }, [hasChanges, isEditorLocked, isSaveBlocked, onSave]);

  // Right-click context menu for CodeMirror (`edit` and `source` modes).
  useEffect(() => {
    if (isReadMode || isLocked) {
      setCmContextMenuPosition(null);
      return;
    }
    const container = editorContentRef.current;
    if (!container) return;

    const handleContextMenu = (event: MouseEvent) => {
      if (!(event.target instanceof Node) || !container.contains(event.target)) return;
      event.preventDefault();
      cmContextCellSnapshotRef.current = captureActiveTableCellContext(
        cmRef.current?.getView(),
        event.target,
      );
      const detail = { target: event.target, items: [] as ContextMenuItem[] };
      window.dispatchEvent(new CustomEvent("openfic:editor-selection-menu", { detail }));
      setCmPluginContextItems(detail.items);
      setCmContextMenuPosition({ x: event.clientX, y: event.clientY });
    };

    container.addEventListener("contextmenu", handleContextMenu);
    return () => container.removeEventListener("contextmenu", handleContextMenu);
  }, [isLocked, isReadMode]);

  const cmContextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (isReadMode || isLocked || !cmContextMenuPosition) return [];
    const cellSnapshot = cmContextCellSnapshotRef.current;
    const hasSelection = cellSnapshot
      ? cellSnapshot.selTo > cellSnapshot.selFrom
      : cmSelectionRef.current.to > cmSelectionRef.current.from;
    const baseItems: ContextMenuItem[] = [
      {
        id: "cut",
        label: t("editor.cut"),
        icon: Scissors,
        shortcut: "Ctrl+X",
        disabled: !hasSelection || isEditorLocked,
        onClick: async () => {
          if (cellSnapshot) {
            if (!cellSnapshot.selectedText) return;
            const copied = await writeClipboardText(cellSnapshot.selectedText);
            if (!copied) {
              toast.error(t("editor.copyFailed"));
              return;
            }
            if (!replaceTableCellContextRange(cmRef.current?.getView(), cellSnapshot, "")) {
              toast.error(t("editor.cellChangedRetry"));
            }
            return;
          }
          const sel = cmRef.current?.getSelection() ?? cmSelectionRef.current;
          const text = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
          const selected = text.slice(sel.from, sel.to);
          if (!selected) return;
          const copied = await writeClipboardText(selected);
          if (!copied) {
            toast.error(t("editor.copyFailed"));
            return;
          }
          // Abort deletion if the document changed while awaiting clipboard write.
          if ((cmRef.current?.getValue() ?? sourceMarkdownRef.current) !== text) return;
          cmRef.current?.replaceRange(sel.from, sel.to, "", "delete.cut");
        },
      },
      {
        id: "copy",
        label: t("editor.copy"),
        icon: Copy,
        shortcut: "Ctrl+C",
        disabled: !hasSelection,
        onClick: async () => {
          if (cellSnapshot) {
            if (!cellSnapshot.selectedText) return;
            const copied = await writeClipboardText(cellSnapshot.selectedText);
            if (!copied) {
              toast.error(t("editor.copyFailed"));
            }
            return;
          }
          const sel = cmRef.current?.getSelection() ?? cmSelectionRef.current;
          const text = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
          const selected = text.slice(sel.from, sel.to);
          if (!selected) return;
          const copied = await writeClipboardText(selected);
          if (!copied) {
            toast.error(t("editor.copyFailed"));
          }
        },
      },
      {
        id: "paste",
        label: t("editor.paste"),
        icon: Clipboard,
        shortcut: "Ctrl+V",
        disabled: isEditorLocked,
        onClick: async () => {
          const result = await readClipboardText();
          if (!result.ok) {
            toast.error(
              result.reason === "unavailable"
                ? t("editor.pasteUnavailable")
                : t("editor.pasteFailed"),
            );
            return;
          }
          if (!result.text) return;
          if (cellSnapshot) {
            if (
              !replaceTableCellContextRange(cmRef.current?.getView(), cellSnapshot, result.text)
            ) {
              toast.error(t("editor.cellChangedRetry"));
            }
            return;
          }
          const sel = cmRef.current?.getSelection() ?? cmSelectionRef.current;
          cmRef.current?.replaceRange(sel.from, sel.to, result.text);
        },
      },
    ];
    return [...cmPluginContextItems, ...baseItems];
  }, [cmContextMenuPosition, cmPluginContextItems, isEditorLocked, isLocked, isReadMode, t]);

  const cmToolbarAdapter: MarkdownSourceToolbarAdapter | undefined = useMemo(() => {
    if (!cmToolbarKey || !cmToolbarSelectionStateRef.current) return undefined;
    const state = cmToolbarSelectionStateRef.current;
    return {
      headingValue: state.headingValue,
      activeMarks: state.activeMarks,
      canUndo: cmSelectionRef.current.canUndo,
      canRedo: cmSelectionRef.current.canRedo,
      setHeading: (value) =>
        cmRef.current?.applyEdit((text, start, end) => setSourceHeading(text, start, end, value)),
      toggleBold: () =>
        cmRef.current?.applyEdit(
          (text, start, end) => toggleSourceInlineWrap(text, start, end, "**"),
          { allowTableCell: true },
        ),
      toggleItalic: () =>
        cmRef.current?.applyEdit(
          (text, start, end) => toggleSourceInlineWrap(text, start, end, "*"),
          { allowTableCell: true },
        ),
      toggleStrike: () =>
        cmRef.current?.applyEdit(
          (text, start, end) => toggleSourceInlineWrap(text, start, end, "~~"),
          { allowTableCell: true },
        ),
      toggleUnderline: () =>
        cmRef.current?.applyEdit(
          (text, start, end) => toggleSourceInlineWrap(text, start, end, "<u>", "</u>"),
          { allowTableCell: true },
        ),
      toggleCode: () =>
        cmRef.current?.applyEdit(
          (text, start, end) => toggleSourceInlineWrap(text, start, end, "`"),
          { allowTableCell: true },
        ),
      toggleBlockquote: () =>
        cmRef.current?.applyEdit((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "blockquote"),
        ),
      toggleCodeBlock: () =>
        cmRef.current?.applyEdit((text, start, end) => toggleSourceCodeBlock(text, start, end)),
      getLinkContext: () => {
        const cellView =
          editorModeRef.current === "edit"
            ? getActiveTableCellEditorView(cmRef.current?.getView())
            : null;
        const sel = cellView ? cellView.state.selection.main : cmSelectionRef.current;
        return {
          initialHref: cmToolbarSelectionStateRef.current?.linkMatch?.href ?? "",
          hasSelection: sel.to > sel.from,
          isLinkActive: cmToolbarSelectionStateRef.current?.linkMatch !== null,
        };
      },
      applyLink: (href) =>
        cmRef.current?.applyEdit((text, start, end) => applySourceLink(text, start, end, href), {
          allowTableCell: true,
        }),
      toggleLinkInline: () =>
        cmRef.current?.applyEdit((text, start, end) => toggleSourceLinkInline(text, start, end), {
          allowTableCell: true,
        }),
      getFootnoteContext: () => {
        const refMatch = cmToolbarSelectionStateRef.current?.footnoteRefMatch ?? null;
        const liveMarkdown = cmRef.current?.getValue() ?? sourceMarkdownRef.current;
        sourceMarkdownRef.current = liveMarkdown;
        const maxNumber = Math.max(1, getMaxFootnoteNumberFromSource(liveMarkdown) + 1);
        if (refMatch) {
          return {
            isEditing: true,
            initialLabel: refMatch.label,
            initialContent: findSourceFootnoteDefinitionContent(liveMarkdown, refMatch.label),
            maxNumber,
          };
        }
        return {
          isEditing: false,
          initialLabel: getNextFootnoteLabelFromSource(liveMarkdown),
          initialContent: "",
          maxNumber,
        };
      },
      insertFootnote: (label, footnoteContent) =>
        cmRef.current?.applyEdit((text, start, end) =>
          insertSourceFootnote(text, start, end, label, footnoteContent),
        ),
      insertFootnoteInline: () =>
        cmRef.current?.applyEdit((text, start, end) =>
          insertSourceFootnoteInline(text, start, end, getNextFootnoteLabelFromSource(text)),
        ),
      toggleBulletList: () =>
        cmRef.current?.applyEdit((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "bulletList"),
        ),
      toggleOrderedList: () =>
        cmRef.current?.applyEdit((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "orderedList"),
        ),
      toggleTaskList: () =>
        cmRef.current?.applyEdit((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "taskList"),
        ),
      indent: () =>
        cmRef.current?.applyEdit((text, start, end) => indentSourceLines(text, start, end)),
      outdent: () =>
        cmRef.current?.applyEdit((text, start, end) => outdentSourceLines(text, start, end)),
      undo: () => cmRef.current?.undo(),
      redo: () => cmRef.current?.redo(),
    };
  }, [cmToolbarKey]);

  const cmShortcuts = useMemo(
    () => ({
      onFind: () => openFindRef.current(),
      onReplace: () => openReplaceRef.current(),
      onSave: () => {
        if (hasCollaborationErrorRef.current || isCollaborationReadOnlyRef.current) return;
        if (isLockedRef.current) {
          onLockedActionRef.current?.();
          return;
        }
        flushLocalEdits();
        flushCollaborationRef.current?.();
        onSaveRef.current();
      },
    }),
    [flushLocalEdits],
  );

  const handleCmLimitExceeded = useCallback((overLimitContent: string) => {
    onContentLimitExceededRef.current?.(overLimitContent);
  }, []);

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

  const wordCount =
    externalWordCount ??
    (isReadMode
      ? (readEditor?.storage.characterCount?.characters() ?? docStats.charCount)
      : docStats.charCount);
  const lineNumberDigits = useMemo(
    () => (showEffectiveLineNumbers ? getMarkdownLineNumberDigits(docStats.lineCount) : 1),
    [docStats.lineCount, showEffectiveLineNumbers],
  );
  const lineNumberWidth = `max(1.5rem, calc(${lineNumberDigits}ch + 0.25rem))`;
  const lineNumberWidthStyle = showEffectiveLineNumbers
    ? ({ "--editor-line-number-width": lineNumberWidth } as React.CSSProperties)
    : undefined;

  return (
    <Box
      ref={shellRef}
      className="chapter-editor-shell"
      data-markdown-mode={editorMode}
      data-link-modifier-pressed={isLinkModifierPressed ? "true" : undefined}
    >
      <div
        style={{ display: "contents" }}
        inert={hasCollaborationError || undefined}
      >
        {lockedBanner}

        {!isReadMode && (
          <EditorToolbar
            editor={null}
            onSave={triggerSave}
            isSaving={isSaving}
            hasChanges={hasUnsavedChanges}
            isAgentLocked={isLocked || isCollaborationReadOnly}
            onLockedAction={isLocked ? onLockedAction : undefined}
            onOpenFind={openFind}
            onOpenReplace={isCollaborationReadOnly ? undefined : openReplace}
            extraActions={extraToolbarActions}
            toolbarPrefix={toolbarPrefix}
            toolbarActions={toolbarActions}
            showMarkdownTools
            sourceAdapter={cmToolbarAdapter}
          />
        )}

        <AnimatePresence>
          {findReplaceMode !== "closed" && !isReadMode && !isLocked && !hasCollaborationError && (
            <FindReplacePanel
              key="find-replace-panel"
              replaceTerm={replaceTerm}
              onSearchTermChange={handleSearchTermChange}
              onReplaceTermChange={handleReplaceTermChange}
              resultCount={searchMatches.length}
              currentIndex={searchMatches.length > 0 ? clampedSearchResultIndex + 1 : 0}
              onPrevious={handleFindPrevious}
              onNext={handleFindNext}
              onReplace={handleFindReplace}
              onReplaceAll={handleFindReplaceAll}
              clearOnUnmount={false}
              focusTrigger={findFocusTrigger}
              resetTrigger={findResetTrigger}
              maxWidth={maxWidth}
              showReplace={findReplaceMode === "replace" && !isCollaborationReadOnly}
              onClose={closeFindReplace}
            />
          )}
        </AnimatePresence>

        <Box
          ref={scrollContainerRef}
          style={{ flex: 1, minHeight: 0, overflow: "auto" }}
          className={`tiptap-editor-wrapper${showEffectiveLineNumbers ? " tiptap-editor-wrapper--line-numbers" : ""}`}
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
              readOnly={isReadMode}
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
              data-plugin-editor-context-menu={!isLocked && isEditMode ? "true" : undefined}
              onClick={isReadMode ? handleEditorBodyClick : undefined}
              onPointerDown={clearHoverOverlays}
              onMouseOver={editorMode !== "source" ? handleEditorLinkMouseOver : undefined}
              onMouseOut={editorMode !== "source" ? handleEditorLinkMouseOut : undefined}
              onMouseLeave={clearHoverOverlays}
            >
              <CodeMirrorMarkdownEditor
                ref={cmRef}
                initialValue={initialMarkdown}
                mode={isEditMode ? "edit" : "source"}
                hidden={isReadMode}
                readOnly={isEditorLocked}
                placeholder={placeholder}
                showLineNumbers={showEffectiveLineNumbers}
                shortcuts={cmShortcuts}
                onLimitExceeded={handleCmLimitExceeded}
                onChange={handleCmChange}
                onSelectionChange={handleCmSelectionChange}
                onBlur={flushLocalEdits}
                onBeforeUnmount={handleCmBeforeUnmount}
                onCompositionEnd={handleCmCompositionEnd}
                onModifierLinkClick={handleModifierLinkClick}
                onModifierFootnoteClick={handleModifierFootnoteClick}
              />

              {isReadMode && (
                <>
                  <EditorContent
                    editor={readEditor}
                    className="tiptap-editor"
                  />
                  {readFootnotes.length > 0 && (
                    <section
                      className="markdown-footnotes"
                      aria-label={t("editor.footnotes")}
                    >
                      <hr className="markdown-footnotes__divider" />
                      <ol className="markdown-footnotes__list">
                        {readFootnotes.map((item) => {
                          const backrefCount = Math.max(1, item.refCount);
                          return (
                            <li
                              key={item.label}
                              className="markdown-footnotes__item"
                              data-footnote-def={item.label}
                              data-footnote-def-pos={item.defPos}
                            >
                              <span className="markdown-footnotes__text">
                                {item.content.length > 0
                                  ? renderFootnoteInlineNodes(item.content, handleFootnoteLinkClick)
                                  : item.text}
                              </span>
                              {item.refCount > 0 && (
                                <span className="markdown-footnotes__backrefs">
                                  {Array.from({ length: backrefCount }, (_, occIndex) => (
                                    <button
                                      key={occIndex}
                                      type="button"
                                      className="markdown-footnotes__backref"
                                      aria-label={
                                        backrefCount > 1
                                          ? `${t("editor.footnoteBackref")} ${occIndex + 1}`
                                          : t("editor.footnoteBackref")
                                      }
                                      title={
                                        backrefCount > 1
                                          ? `${t("editor.footnoteBackref")} [${item.label}${occIndex > 0 ? `-${occIndex}` : ""}]`
                                          : t("editor.footnoteBackref")
                                      }
                                      onClick={() => jumpToFootnoteReference(item.label, occIndex)}
                                    >
                                      <CornerDownLeft
                                        size={14}
                                        aria-hidden="true"
                                      />
                                      {backrefCount > 1 && (
                                        <sup className="markdown-footnotes__backref-index">
                                          {occIndex + 1}
                                        </sup>
                                      )}
                                    </button>
                                  ))}
                                </span>
                              )}
                            </li>
                          );
                        })}
                      </ol>
                    </section>
                  )}
                </>
              )}
            </Box>
          </Box>
        </Box>

        {!isLocked && !isReadMode && (
          <ContextMenu
            position={cmContextMenuPosition}
            items={cmContextMenuItems}
            onClose={() => setCmContextMenuPosition(null)}
          />
        )}

        <ExternalLinkSafetyDialog
          isOpen={pendingExternalLink !== null}
          url={pendingExternalLink ?? ""}
          onClose={() => setPendingExternalLink(null)}
        />

        <EditorLinkTooltip
          link={hoveredEditorLink}
          hint={
            isEditMode
              ? t(isMacPlatform ? "editor.openLinkHintCmd" : "editor.openLinkHintCtrl")
              : undefined
          }
        />

        <FootnoteHoverPanel
          hovered={hoveredFootnote}
          footnote={hoveredFootnoteItem}
          onLinkClick={handleFootnoteLinkClick}
        />

        <EditorStatusBar
          scope={scope}
          pluginContext={statusBarPluginContext}
          count={wordCount}
          countLabel={wordCountLabel}
          saveStatus={saveStatus}
          saveStatusText={effectiveSaveStatusText}
          markdownMode={editorMode}
          onMarkdownModeChange={handleEditorModeChange}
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
