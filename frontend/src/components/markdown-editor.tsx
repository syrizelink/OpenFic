import { Box, Flex, Tooltip } from "@radix-ui/themes";
import { useQuery } from "@tanstack/react-query";
import type { JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Editor } from "@tiptap/react";
import { CornerDownLeft } from "lucide-react";
import { AnimatePresence } from "motion/react";
import {
  Fragment,
  memo,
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
import { useCollaborationScrollAnchor } from "@/hooks/use-collaboration-scroll-anchor";
import type { DocumentCollaboration } from "@/hooks/use-document-collaboration";
import {
  computeMarkdownSourceSelectionRange,
  computePlainTextSelectionRange,
  resolveEditorPositionsFromDomRange,
  type EditorSelectionRange,
} from "@/lib/editor-selection-range";
import { useMarkdownEditorModeStore, type MarkdownEditorMode } from "@/stores";

import { CollaborationErrorOverlay } from "./collaboration-error-overlay";
import { ContextMenu } from "./context-menu";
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
  areCollectedFootnotesEqual,
  extractDocumentFootnotes,
  getMaxFootnoteNumberFromSource,
  getNextFootnoteLabelFromSource,
  transactionMayAffectFootnotes,
  type CollectedFootnoteItem,
} from "./markdown-footnote";
import {
  areMarkdownLineNumberItemsEqual,
  getMarkdownLineNumberDigits,
  measureMarkdownEditorLines,
  type MarkdownLineNumberItem,
} from "./markdown-line-numbers";
import { classifyMarkdownLink, findAnchorHeadingElement } from "./markdown-link-utils";
import {
  applySourceLink,
  findSourceFootnoteDefinitionContent,
  indentSourceLines,
  insertSourceFootnote,
  inspectSourceSelection,
  outdentSourceLines,
  setSourceHeading,
  toggleSourceCodeBlock,
  toggleSourceInlineWrap,
  toggleSourceLinePrefix,
  type MarkdownSourceToolbarAdapter,
  type SourceTextEditResult,
} from "./markdown-source-commands";
import {
  applySearchHighlightsToLines,
  createMarkdownSourceHighlightCache,
  ensureMarkdownSourceHighlighter,
  highlightMarkdownSourceLinesIncremental,
  isMarkdownSourceHighlighterReady,
  resetMarkdownSourceHighlightCache,
  type HighlightedSourcePart,
  type HighlightedSourceToken,
} from "./markdown-source-highlight";
import { findTextMatches, replaceAllMatchesInText, replaceMatchAt } from "./search-and-replace";
import { Spinner } from "./spinner";
import { TitleInput } from "./title-input";

const MARKDOWN_LOCAL_ORIGIN = "openfic-markdown-local";
const LOCAL_SYNC_DEBOUNCE_MS = 200;
const SOURCE_HIGHLIGHT_CHUNK_SIZE = 64;
const SOURCE_UNDO_MERGE_WINDOW_MS = 400;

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

interface FootnoteSearchRange {
  from: number;
  to: number;
  isCurrent: boolean;
}

interface FootnoteSearchEntry {
  ranges: FootnoteSearchRange[];
  leadingTrim: number;
}

const EMPTY_FOOTNOTE_SEARCH_MAP = new Map<number, FootnoteSearchEntry>();

function areFootnoteSearchMapsEqual(
  a: Map<number, FootnoteSearchEntry>,
  b: Map<number, FootnoteSearchEntry>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [defPos, aEntry] of a) {
    const bEntry = b.get(defPos);
    if (
      !bEntry ||
      aEntry.leadingTrim !== bEntry.leadingTrim ||
      aEntry.ranges.length !== bEntry.ranges.length
    ) {
      return false;
    }
    for (let i = 0; i < aEntry.ranges.length; i += 1) {
      if (
        aEntry.ranges[i].from !== bEntry.ranges[i].from ||
        aEntry.ranges[i].to !== bEntry.ranges[i].to ||
        aEntry.ranges[i].isCurrent !== bEntry.ranges[i].isCurrent
      ) {
        return false;
      }
    }
  }
  return true;
}

function buildFootnoteSearchMap(
  doc: PMNode,
  results: Array<{ from: number; to: number }>,
  resultIndex: number,
): { map: Map<number, FootnoteSearchEntry>; activeDefPos: number | null } {
  const map = new Map<number, FootnoteSearchEntry>();
  let activeDefPos: number | null = null;
  if (results.length === 0) return { map, activeDefPos };

  let matchCursor = 0;
  doc.descendants((defNode, defPos) => {
    if (defNode.type.name !== "footnoteDefinition") return;
    const defEnd = defPos + defNode.nodeSize;

    while (matchCursor < results.length && results[matchCursor].to <= defPos) {
      matchCursor += 1;
    }
    if (matchCursor >= results.length || results[matchCursor].from >= defEnd) {
      return false;
    }

    const rawText = defNode.textContent;
    const leadingTrim = rawText.length - rawText.trimStart().length;
    const ranges: FootnoteSearchRange[] = [];
    let flatOffset = 0;
    let localMatchIdx = matchCursor;

    defNode.descendants((node, relPos) => {
      const nodeDocStart = defPos + 1 + relPos;
      if (node.type.name === "footnoteReference") {
        flatOffset += node.textContent.length;
        return false;
      }
      if (!node.isText || !node.text) return;

      const textStart = nodeDocStart;
      const textEnd = textStart + node.text.length;

      while (localMatchIdx < results.length && results[localMatchIdx].to <= textStart) {
        localMatchIdx += 1;
      }

      let scanIdx = localMatchIdx;
      while (scanIdx < results.length && results[scanIdx].from < textEnd) {
        const match = results[scanIdx];
        const overlapStart = Math.max(textStart, match.from);
        const overlapEnd = Math.min(textEnd, match.to);
        if (overlapEnd > overlapStart) {
          const isCurrent = scanIdx === resultIndex;
          if (isCurrent) activeDefPos = defPos;
          const mappedFrom = flatOffset + (overlapStart - textStart) - leadingTrim;
          const mappedTo = flatOffset + (overlapEnd - textStart) - leadingTrim;
          const prev = ranges[ranges.length - 1];
          // Merge contiguous slices belonging to the same match across adjacent mark nodes.
          if (
            prev &&
            prev.to === mappedFrom &&
            prev.isCurrent === isCurrent &&
            match.from < overlapStart
          ) {
            prev.to = mappedTo;
          } else {
            ranges.push({ from: mappedFrom, to: mappedTo, isCurrent });
          }
        }
        if (match.to <= textEnd) {
          scanIdx += 1;
        } else {
          break;
        }
      }

      flatOffset += node.text.length;
    });

    if (ranges.length > 0) {
      map.set(defPos, { ranges, leadingTrim });
    }
    return false;
  });

  return { map, activeDefPos };
}

function getFootnoteJsonTextLength(node: JSONContent): number {
  if (typeof node.text === "string") return node.text.length;
  if (!node.content?.length) return 0;
  let length = 0;
  for (const child of node.content) {
    length += getFootnoteJsonTextLength(child);
  }
  return length;
}

function renderTextWithSearchRanges(
  text: string,
  ranges: FootnoteSearchRange[],
  baseOffset = 0,
): ReactNode {
  if (!text || ranges.length === 0) return text;

  const textEnd = baseOffset + text.length;
  const nodes: ReactNode[] = [];
  let cursor = baseOffset;
  let key = 0;

  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i];
    if (range.to <= cursor) continue;
    if (range.from >= textEnd) break;

    const overlapStart = Math.max(cursor, range.from);
    const overlapEnd = Math.min(textEnd, range.to);

    if (overlapStart > cursor) {
      nodes.push(text.slice(cursor - baseOffset, overlapStart - baseOffset));
    }
    if (overlapEnd > overlapStart) {
      const isCurrentStart = range.isCurrent && overlapStart === range.from;
      nodes.push(
        <span
          key={key++}
          className={`search-result${range.isCurrent ? " search-result-current" : ""}`}
          data-search-current={isCurrentStart ? "true" : undefined}
        >
          {text.slice(overlapStart - baseOffset, overlapEnd - baseOffset)}
        </span>,
      );
      cursor = overlapEnd;
    }
  }

  if (cursor === baseOffset) return text;
  if (cursor < textEnd) {
    nodes.push(text.slice(cursor - baseOffset));
  }
  return nodes;
}

interface FootnoteSearchHighlight {
  ranges: FootnoteSearchRange[];
  offsetState: { current: number };
}

function renderFootnoteInlineNodes(
  nodes: JSONContent[],
  onLinkClick?: (href: string, event: React.MouseEvent<HTMLAnchorElement>) => void,
  searchHighlight?: FootnoteSearchHighlight,
): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === "hardBreak") {
      return <br key={index} />;
    }
    if (node.type === "footnoteReference") {
      const label = String(node.attrs?.label ?? "");
      if (searchHighlight) {
        const refTextLen = getFootnoteJsonTextLength(node) || label.length;
        searchHighlight.offsetState.current += refTextLen;
      }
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
        <Fragment key={index}>
          {renderFootnoteInlineNodes(node.content, onLinkClick, searchHighlight)}
        </Fragment>
      ) : null;
    }

    const baseOffset = searchHighlight ? searchHighlight.offsetState.current : 0;
    if (searchHighlight) {
      searchHighlight.offsetState.current += node.text.length;
    }
    let content: ReactNode = searchHighlight
      ? renderTextWithSearchRanges(node.text, searchHighlight.ranges, baseOffset)
      : node.text;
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

function EditableFootnoteField({
  value,
  placeholder,
  ariaLabel,
  searchRanges,
  onCommit,
}: {
  value: string;
  placeholder: string;
  ariaLabel: string;
  searchRanges?: FootnoteSearchRange[];
  onCommit: (nextValue: string) => void;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const commit = () => {
    const normalized = draft.replace(/\r\n?/g, "\n").trim();
    if (!normalized) {
      setDraft(value);
      return;
    }
    if (normalized !== value) {
      onCommit(normalized);
    }
  };

  const hasSearchHighlight = draft === value && Boolean(searchRanges?.length) && draft.length > 0;

  return (
    <div className="markdown-footnotes__editor">
      <div
        className="markdown-footnotes__mirror"
        data-search-active={hasSearchHighlight ? "true" : undefined}
        aria-hidden="true"
      >
        {hasSearchHighlight && searchRanges
          ? renderTextWithSearchRanges(draft, searchRanges)
          : draft || placeholder}
        {"\n"}
      </div>
      <textarea
        rows={1}
        className="markdown-footnotes__textarea"
        value={draft}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

function renderSourceToken(token: HighlightedSourceToken, key: number) {
  return (
    <span
      key={key}
      className="markdown-source-editor__token"
      data-bold={token.isBold ? "true" : undefined}
      data-italic={token.isItalic ? "true" : undefined}
      data-decoration={token.textDecoration}
      style={
        {
          "--shiki-light": token.lightColor,
          "--shiki-dark": token.darkColor,
        } as React.CSSProperties
      }
    >
      {token.text}
    </span>
  );
}

const SourceHighlightLine = memo(function SourceHighlightLine({
  parts,
}: {
  parts: HighlightedSourcePart[];
}) {
  return (
    <div className="markdown-source-editor__mirror-line">
      {parts.length === 0
        ? "\u200b"
        : parts.map((part, partIndex) =>
            "tokens" in part ? (
              <span
                key={partIndex}
                className={`search-result${part.searchMatch === "current" ? " search-result-current" : ""}`}
                data-search-current={part.searchMatch === "current" ? "true" : undefined}
              >
                {part.tokens.map((token, tokenIndex) => renderSourceToken(token, tokenIndex))}
              </span>
            ) : (
              renderSourceToken(part, partIndex)
            ),
          )}
    </div>
  );
});

const SourceHighlightChunk = memo(function SourceHighlightChunk({
  lines,
}: {
  lines: readonly HighlightedSourcePart[][];
}) {
  return (
    <>
      {lines.map((parts, index) => (
        <SourceHighlightLine
          key={index}
          parts={parts}
        />
      ))}
    </>
  );
});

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
  const isSourceMode = editorMode === "source";
  const isReadMode = editorMode === "read";
  const isCollaborative = collaboration !== undefined;
  const sharedDocument = collaboration?.document;
  const hasCollaborationError = Boolean(collaboration?.error);
  const isCollaborationReadOnly = Boolean(collaboration?.isReadOnly);
  const isEditorLocked = isLocked || hasCollaborationError || isCollaborationReadOnly;
  const isTiptapEditable = !isEditorLocked && editorMode === "edit";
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
  const onSelectionChangeRef = useRef(onSelectionChange);
  const shouldEmitSelectionChangeRef = useRef(shouldEmitSelectionChange);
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
  const localSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sourceSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushTiptapSyncRef = useRef<(() => void) | null>(null);
  const sourceMarkdownRef = useRef(
    isCollaborative ? initialCollaborativeContent : normalizedContent,
  );
  const editorModeRef = useRef<MarkdownEditorMode>(editorMode);
  const prevEditorModeRef = useRef<MarkdownEditorMode>(editorMode);
  const isSourceComposingRef = useRef(false);
  const tiptapDirtyFromSourceRef = useRef(false);
  const sourceMirrorRef = useRef<HTMLDivElement>(null);
  const sourceTextareaRef = useRef<HTMLTextAreaElement>(null);
  const sourceUndoStackRef = useRef<SourceTextEditResult[]>([]);
  const sourceRedoStackRef = useRef<SourceTextEditResult[]>([]);
  const sourceSelectionRef = useRef({ start: 0, end: 0 });
  const sourceHighlightCacheRef = useRef(createMarkdownSourceHighlightCache());
  const prevSourceHighlightChunksRef = useRef<HighlightedSourcePart[][][]>([]);
  const sourceTextRafRef = useRef<number | null>(null);
  const lastSourceUndoPushAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lastSourceUndoLengthRef = useRef(0);
  const lastSourceUndoCaretRef = useRef<number | null>(null);
  const sourceSelectionStateRef = useRef<ReturnType<typeof inspectSourceSelection> | null>(null);
  const applySourceCommandRef = useRef<
    (
      transform: (
        text: string,
        selectionStart: number,
        selectionEnd: number,
      ) => SourceTextEditResult,
    ) => void
  >(() => {});
  const handleSourceUndoRef = useRef<() => void>(() => {});
  const handleSourceRedoRef = useRef<() => void>(() => {});
  const hasFootnotesRef = useRef(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const editorContentRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const openFindRef = useRef<() => void>(() => {});
  const openReplaceRef = useRef<() => void>(() => {});
  const pendingSourceScrollRef = useRef(false);
  const searchTermRef = useRef("");
  const activeFootnoteDefPosRef = useRef<number | null>(null);
  const initialScrollTopRef = useRef(scrollTop);
  const latestScrollTopRef = useRef(scrollTop);
  const scrollPositionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHandledScrollSeqRef = useRef(0);
  const positionedScrollSeqRef = useRef(0);
  const skipInitialScrollRestoreRef = useRef(Boolean(scrollRequest));
  const [sourceText, setSourceText] = useState(() =>
    isCollaborative ? initialCollaborativeContent : normalizedContent,
  );
  const [sourceSelection, setSourceSelection] = useState({ start: 0, end: 0 });
  const [sourceHistoryFlags, setSourceHistoryFlags] = useState({ canUndo: false, canRedo: false });
  const [isSourceHighlighterReady, setIsSourceHighlighterReady] = useState(
    isMarkdownSourceHighlighterReady,
  );
  const [pendingExternalLink, setPendingExternalLink] = useState<string | null>(null);
  const [hoveredEditorLink, setHoveredEditorLink] = useState<HoveredEditorLink | null>(null);
  const [hoveredFootnote, setHoveredFootnote] = useState<HoveredFootnote | null>(null);
  const [footnotes, setFootnotes] = useState<CollectedFootnoteItem[]>([]);
  const [isLinkModifierPressed, setIsLinkModifierPressed] = useState(false);
  const [, setRemoteSyncTick] = useState(0);
  const [lineNumbers, setLineNumbers] = useState<MarkdownLineNumberItem[]>([]);
  const [lineNumberDigits, setLineNumberDigits] = useState(1);
  const [findReplaceMode, setFindReplaceMode] = useState<"closed" | "find" | "replace">("closed");
  const [searchTerm, setSearchTerm] = useState("");
  const [replaceTerm, setReplaceTerm] = useState("");
  const [sourceResultIndex, setSourceResultIndex] = useState(0);
  const [editSearchStats, setEditSearchStats] = useState({ count: 0, current: 0 });
  const [footnoteSearchMap, setFootnoteSearchMap] =
    useState<Map<number, FootnoteSearchEntry>>(EMPTY_FOOTNOTE_SEARCH_MAP);
  const [findFocusTrigger, setFindFocusTrigger] = useState(0);
  const [findResetTrigger, setFindResetTrigger] = useState(0);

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
    if (editorMode !== "edit") {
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
  }, [editorMode]);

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

  const handleFootnoteContentUpdate = useCallback((label: string, nextText: string) => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.isDestroyed || isEditorLockedRef.current) return;

    let targetPos: number | null = null;
    let targetSize = 0;
    currentEditor.state.doc.descendants((node, pos) => {
      if (node.type.name === "footnoteDefinition" && String(node.attrs.label ?? "") === label) {
        targetPos = pos;
        targetSize = node.nodeSize;
        return false;
      }
      return undefined;
    });
    if (targetPos === null) return;

    const parsedDoc = nextText ? currentEditor.markdown?.parse(nextText) : null;
    const firstParagraph = parsedDoc?.content?.find((node) => node.type === "paragraph");
    const inlineContent =
      firstParagraph?.content && firstParagraph.content.length > 0
        ? firstParagraph.content
        : nextText
          ? [{ type: "text", text: nextText }]
          : [];

    const nextNodeJson = {
      type: "footnoteDefinition",
      attrs: { label },
      ...(inlineContent.length > 0 ? { content: inlineContent } : {}),
    };
    const nextNode = currentEditor.schema.nodeFromJSON(nextNodeJson);
    const tr = currentEditor.state.tr.replaceWith(targetPos, targetPos + targetSize, nextNode);
    currentEditor.view.dispatch(tr);
  }, []);

  const handleEditorBodyClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (editorModeRef.current !== "read") return;
      const target = event.target;
      if (!(target instanceof Element)) return;

      const footnoteRef = target.closest<HTMLElement>("[data-footnote-ref]");
      if (!footnoteRef || !editorContentRef.current?.contains(footnoteRef)) return;
      const label = footnoteRef.getAttribute("data-footnote-ref");
      if (!label) return;

      event.preventDefault();
      setHoveredFootnote(null);
      jumpToFootnoteDefinition(label);
    },
    [jumpToFootnoteDefinition],
  );

  const openClassifiedLink = useCallback(
    (href: string) => {
      const action = classifyMarkdownLink(href);
      switch (action.kind) {
        case "anchor": {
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

  const handleFootnoteLinkClick = useCallback(
    (href: string, event: React.MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      openClassifiedLink(href);
    },
    [openClassifiedLink],
  );

  const handleEditorLinkClick = useCallback(
    (_view: EditorView, _pos: number, event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return false;

      const link = target.closest("a[href]");
      if (!link) return false;

      const href = link.getAttribute("href");
      if (!href) return false;

      const isEditMode = editorModeRef.current === "edit";
      const isModifierClick = event.metaKey || event.ctrlKey;
      if (isEditMode && !isModifierClick) {
        event.preventDefault();
        return false;
      }

      event.preventDefault();
      setHoveredEditorLink(null);
      openClassifiedLink(href);
      return true;
    },
    [openClassifiedLink],
  );

  const handleEditorLinkMouseOver = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element) || !editorContentRef.current) return;

    const footnoteRef = target.closest<HTMLElement>("[data-footnote-ref]");
    if (footnoteRef && editorContentRef.current.contains(footnoteRef)) {
      const relatedTarget = event.relatedTarget;
      if (relatedTarget instanceof Node && footnoteRef.contains(relatedTarget)) return;

      const label = footnoteRef.getAttribute("data-footnote-ref");
      if (!label) return;
      const rect = footnoteRef.getBoundingClientRect();
      setHoveredEditorLink(null);
      setHoveredFootnote({
        label,
        x: event.clientX,
        top: rect.top,
        bottom: rect.bottom,
      });
      return;
    }

    const link = target.closest("a[href]");
    if (!link || !editorContentRef.current.contains(link)) return;
    if (link.closest(".markdown-footnotes")) return;

    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && link.contains(relatedTarget)) return;

    const rect = link.getBoundingClientRect();
    const href = link.getAttribute("href");
    if (!href) return;

    setHoveredFootnote(null);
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
    if (!(target instanceof Element) || !editorContentRef.current) return;

    const footnoteRef = target.closest<HTMLElement>("[data-footnote-ref]");
    if (footnoteRef && editorContentRef.current.contains(footnoteRef)) {
      const relatedTarget = event.relatedTarget;
      if (relatedTarget instanceof Node && footnoteRef.contains(relatedTarget)) return;
      setHoveredFootnote(null);
      return;
    }

    const link = target.closest("a[href]");
    if (!link || !editorContentRef.current.contains(link)) return;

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
          onFind: () => {
            openFindRef.current();
          },
          onReplace: () => {
            openReplaceRef.current();
          },
          onSave: () => {
            if (hasCollaborationErrorRef.current || isCollaborationReadOnlyRef.current) return;
            if (isLockedRef.current) {
              onLockedActionRef.current?.();
              return;
            }
            flushTiptapSyncRef.current?.();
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
    editable: isTiptapEditable,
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
    if (!editor || editor.isDestroyed) {
      setFootnotes([]);
      return;
    }

    const syncFootnotes = () => {
      if (editor.isDestroyed) return;
      const next = extractDocumentFootnotes(editor.state.doc);
      hasFootnotesRef.current = next.length > 0;
      setFootnotes((prev) => (areCollectedFootnotesEqual(prev, next) ? prev : next));
    };

    const handleTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      if (
        !hasFootnotesRef.current &&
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
    editor.on("transaction", handleTransaction);
    return () => {
      editor.off("transaction", handleTransaction);
    };
  }, [editor]);

  useEffect(() => {
    if (isSourceMode) {
      setHoveredFootnote(null);
      setHoveredEditorLink(null);
    }
  }, [isSourceMode]);

  const closeFindReplace = useCallback(() => {
    searchTermRef.current = "";
    activeFootnoteDefPosRef.current = null;
    setFindReplaceMode("closed");
    setSearchTerm("");
    setReplaceTerm("");
    setSourceResultIndex(0);
    setFootnoteSearchMap(EMPTY_FOOTNOTE_SEARCH_MAP);
    setFindResetTrigger((count) => count + 1);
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

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (findReplaceMode === "closed" || editorMode !== "edit") {
      editor.commands.setSearchTerm("");
      editor.commands.setReplaceTerm("");
      return;
    }
    editor.commands.setSearchTerm(searchTerm);
  }, [editor, editorMode, findReplaceMode, searchTerm]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || editorMode !== "edit" || findReplaceMode === "closed") {
      activeFootnoteDefPosRef.current = null;
      setEditSearchStats((prev) =>
        prev.count === 0 && prev.current === 0 ? prev : { count: 0, current: 0 },
      );
      setFootnoteSearchMap((prev) => (prev.size === 0 ? prev : EMPTY_FOOTNOTE_SEARCH_MAP));
      return;
    }

    const syncStats = () => {
      if (editor.isDestroyed) return;
      const storage = (editor as any).storage.searchAndReplace as
        | {
            results: Array<{ from: number; to: number }>;
            resultIndex: number;
          }
        | undefined;
      const results = storage?.results ?? [];
      const resultIndex = storage?.resultIndex ?? 0;
      const nextCount = results.length;
      const nextCurrent = nextCount > 0 ? resultIndex + 1 : 0;
      setEditSearchStats((prev) =>
        prev.count === nextCount && prev.current === nextCurrent
          ? prev
          : { count: nextCount, current: nextCurrent },
      );

      const { map: nextMap, activeDefPos } = buildFootnoteSearchMap(
        editor.state.doc,
        results,
        resultIndex,
      );
      activeFootnoteDefPosRef.current = activeDefPos;
      setFootnoteSearchMap((prev) => (areFootnoteSearchMapsEqual(prev, nextMap) ? prev : nextMap));
    };

    syncStats();
    editor.on("transaction", syncStats);
    return () => {
      editor.off("transaction", syncStats);
    };
  }, [editor, editorMode, findReplaceMode]);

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

    const flushNonCollaborativeEdit = () => {
      if (localSyncTimerRef.current) {
        clearTimeout(localSyncTimerRef.current);
        localSyncTimerRef.current = null;
      }
      if (editor.isDestroyed || isEditorLockedRef.current) return;
      const markdown = editorRef.current?.getMarkdown();
      if (markdown !== undefined && markdown !== contentSyncedRef.current) {
        contentSyncedRef.current = markdown;
        sourceMarkdownRef.current = markdown;
        onContentChangeRef.current(markdown);
      }
    };

    flushTiptapSyncRef.current = flushNonCollaborativeEdit;

    const onUpdate = ({ transaction }: { transaction: Transaction }) => {
      if (applyingRemoteRef.current || transaction.getMeta(MARKDOWN_COLLABORATION_SYNC_META)) {
        return;
      }
      if (isEditorLockedRef.current) return;
      if (localSyncTimerRef.current) {
        clearTimeout(localSyncTimerRef.current);
      }
      localSyncTimerRef.current = setTimeout(() => {
        localSyncTimerRef.current = null;
        flushNonCollaborativeEdit();
      }, LOCAL_SYNC_DEBOUNCE_MS);
    };

    editor.on("update", onUpdate);
    editor.on("blur", flushNonCollaborativeEdit);
    return () => {
      flushNonCollaborativeEdit();
      if (flushTiptapSyncRef.current === flushNonCollaborativeEdit) {
        flushTiptapSyncRef.current = null;
      }
      editor.off("update", onUpdate);
      editor.off("blur", flushNonCollaborativeEdit);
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

  const cancelPendingSourceTextFrame = useCallback(() => {
    if (sourceTextRafRef.current !== null) {
      window.cancelAnimationFrame(sourceTextRafRef.current);
      sourceTextRafRef.current = null;
    }
  }, []);

  const syncSourceTextareaDom = useCallback((nextValue: string) => {
    const textarea = sourceTextareaRef.current;
    if (!textarea || textarea.value === nextValue) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    textarea.value = nextValue;
    if (document.activeElement === textarea && start !== null && end !== null) {
      textarea.setSelectionRange(
        Math.min(start, nextValue.length),
        Math.min(end, nextValue.length),
      );
    }
  }, []);

  const resetSourceUndoMerge = useCallback(() => {
    lastSourceUndoPushAtRef.current = Number.NEGATIVE_INFINITY;
    lastSourceUndoLengthRef.current = 0;
    lastSourceUndoCaretRef.current = null;
  }, []);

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
      if (localSyncTimerRef.current) {
        clearTimeout(localSyncTimerRef.current);
        localSyncTimerRef.current = null;
      }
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

    flushTiptapSyncRef.current = flushLocalEditsToYText;

    const onUpdate = ({ transaction }: { transaction: Transaction }) => {
      if (applyingRemoteRef.current || transaction.getMeta(MARKDOWN_COLLABORATION_SYNC_META)) {
        return;
      }
      if (isEditorLockedRef.current || editor.view.composing) return;
      if (localSyncTimerRef.current) {
        clearTimeout(localSyncTimerRef.current);
      }
      localSyncTimerRef.current = setTimeout(() => {
        localSyncTimerRef.current = null;
        flushLocalEditsToYText();
      }, LOCAL_SYNC_DEBOUNCE_MS);
    };

    const handleYTextChange = (event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (transaction.origin === MARKDOWN_LOCAL_ORIGIN) return;
      if (editor.isDestroyed) return;
      if (editorModeRef.current === "source") {
        const hasPendingLocalSync = sourceSyncTimerRef.current !== null;
        if (sourceSyncTimerRef.current) {
          clearTimeout(sourceSyncTimerRef.current);
          sourceSyncTimerRef.current = null;
        }
        const prevBase = lastKnownYTextRef.current;
        const localMarkdown = sourceMarkdownRef.current;
        if (
          hasPendingLocalSync &&
          !isSourceComposingRef.current &&
          !isEditorLockedRef.current &&
          localMarkdown !== prevBase
        ) {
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
        tiptapDirtyFromSourceRef.current = true;
        resetSourceUndoMerge();
        sourceUndoStackRef.current = [];
        sourceRedoStackRef.current = [];
        setSourceHistoryFlags({ canUndo: false, canRedo: false });
        cancelPendingSourceTextFrame();
        syncSourceTextareaDom(remoteMarkdown);
        setSourceText(remoteMarkdown);
        onContentChangeRef.current(remoteMarkdown);
        setRemoteSyncTick((tick) => tick + 1);
        return;
      }
      if (editor.view.composing || localSyncTimerRef.current !== null) {
        if (preRemoteYTextRef.current === null) {
          preRemoteYTextRef.current = lastKnownYTextRef.current;
        }
        pendingRemoteDeltasRef.current.push(event.delta as YDeltaOp[]);
        lastKnownYTextRef.current = yText.toString();
        if (!editor.view.composing) {
          flushLocalEditsToYText();
        }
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
    editor.on("blur", flushLocalEditsToYText);
    yText.observe(handleYTextChange);
    dom.addEventListener("compositionend", handleCompositionEnd);

    const latestRemote = yText.toString();
    if (latestRemote !== initialContentRef.current) {
      lastKnownYTextRef.current = latestRemote;
      if (editorModeRef.current === "source") {
        sourceMarkdownRef.current = latestRemote;
        tiptapDirtyFromSourceRef.current = true;
        resetSourceUndoMerge();
        sourceUndoStackRef.current = [];
        sourceRedoStackRef.current = [];
        setSourceHistoryFlags({ canUndo: false, canRedo: false });
        cancelPendingSourceTextFrame();
        syncSourceTextareaDom(latestRemote);
        setSourceText(latestRemote);
      } else {
        applyRemote(latestRemote);
      }
    }

    return () => {
      flushLocalEditsToYText();
      if (flushTiptapSyncRef.current === flushLocalEditsToYText) {
        flushTiptapSyncRef.current = null;
      }
      if (compositionFlushTimerRef.current) {
        clearTimeout(compositionFlushTimerRef.current);
        compositionFlushTimerRef.current = null;
      }
      editor.off("update", onUpdate);
      editor.off("blur", flushLocalEditsToYText);
      yText.unobserve(handleYTextChange);
      dom.removeEventListener("compositionend", handleCompositionEnd);
    };
  }, [
    cancelPendingSourceTextFrame,
    editor,
    resetSourceUndoMerge,
    sharedDocument,
    syncSourceTextareaDom,
  ]);

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(isTiptapEditable, false);
    if ((hasCollaborationError || !isTiptapEditable) && editor.isFocused) {
      editor.commands.blur();
    }
  }, [editor, hasCollaborationError, isTiptapEditable]);

  useEffect(() => {
    if (isCollaborative) return;
    const currentEditor = editorRef.current;
    if (!currentEditor) return;
    if (normalizedContent === contentSyncedRef.current) return;

    contentSyncedRef.current = normalizedContent;
    sourceMarkdownRef.current = normalizedContent;
    if (editorModeRef.current === "source") {
      resetSourceUndoMerge();
      sourceUndoStackRef.current = [];
      sourceRedoStackRef.current = [];
      setSourceHistoryFlags({ canUndo: false, canRedo: false });
      cancelPendingSourceTextFrame();
      syncSourceTextareaDom(normalizedContent);
      setSourceText(normalizedContent);
      tiptapDirtyFromSourceRef.current = true;
      return;
    }
    currentEditor.commands.setContent(normalizedContent, {
      contentType: "markdown",
      emitUpdate: false,
    });
  }, [
    cancelPendingSourceTextFrame,
    normalizedContent,
    editor,
    isCollaborative,
    resetSourceUndoMerge,
    syncSourceTextareaDom,
  ]);

  const flushSourceEditsToYText = useCallback(
    (nextMarkdown: string) => {
      if (!sharedDocument || isEditorLockedRef.current || isSourceComposingRef.current) return;
      const yText = sharedDocument.getText("markdown");
      const currentYText = yText.toString();
      if (nextMarkdown === currentYText) return;
      const localEdits = computeTextEdits(currentYText, nextMarkdown);
      applyEditsToYText(yText, localEdits, MARKDOWN_LOCAL_ORIGIN);
      const updatedYText = yText.toString();
      lastKnownYTextRef.current = updatedYText;
      sourceMarkdownRef.current = updatedYText;
      tiptapDirtyFromSourceRef.current = true;
      onContentChangeRef.current(updatedYText);
    },
    [sharedDocument],
  );

  const flushPendingSourceSync = useCallback(() => {
    if (sourceSyncTimerRef.current) {
      clearTimeout(sourceSyncTimerRef.current);
      sourceSyncTimerRef.current = null;
    }
    if (isEditorLockedRef.current) return;
    const latestSource = sourceMarkdownRef.current;
    if (sharedDocument) {
      if (!isSourceComposingRef.current) {
        flushSourceEditsToYText(latestSource);
      }
    } else if (latestSource !== contentSyncedRef.current) {
      contentSyncedRef.current = latestSource;
      onContentChangeRef.current(latestSource);
    }
  }, [flushSourceEditsToYText, sharedDocument]);

  useEffect(() => {
    return () => {
      if (sourceSyncTimerRef.current) {
        flushPendingSourceSync();
      }
    };
  }, [flushPendingSourceSync]);

  useEffect(() => {
    const prevMode = prevEditorModeRef.current;
    if (prevMode === editorMode) return;
    prevEditorModeRef.current = editorMode;

    if (prevMode === "edit") {
      flushTiptapSyncRef.current?.();
    } else if (prevMode === "source") {
      flushPendingSourceSync();
    }

    if (editorMode === "source") {
      const latestMarkdown = sharedDocument
        ? sharedDocument.getText("markdown").toString()
        : (editorRef.current?.getMarkdown() ?? sourceMarkdownRef.current);
      sourceMarkdownRef.current = latestMarkdown;
      sourceUndoStackRef.current = [];
      sourceRedoStackRef.current = [];
      resetSourceUndoMerge();
      cancelPendingSourceTextFrame();
      setSourceHistoryFlags((prev) =>
        !prev.canUndo && !prev.canRedo ? prev : { canUndo: false, canRedo: false },
      );
      syncSourceTextareaDom(latestMarkdown);
      setSourceText(latestMarkdown);
      setSourceSelection({ start: 0, end: 0 });
      sourceSelectionRef.current = { start: 0, end: 0 };
      return;
    }

    if (prevMode === "source" && tiptapDirtyFromSourceRef.current) {
      const currentEditor = editorRef.current;
      if (currentEditor && !currentEditor.isDestroyed) {
        const latestMarkdown = sharedDocument
          ? sharedDocument.getText("markdown").toString()
          : sourceMarkdownRef.current;
        applyingRemoteRef.current = true;
        try {
          applyRemoteMarkdownToEditor(currentEditor, latestMarkdown);
          const syncedMarkdown = currentEditor.getMarkdown() ?? latestMarkdown;
          lastEditorMarkdownRef.current = syncedMarkdown;
          contentSyncedRef.current = syncedMarkdown;
          sourceMarkdownRef.current = latestMarkdown;
        } finally {
          applyingRemoteRef.current = false;
        }
      }
      tiptapDirtyFromSourceRef.current = false;
    }
  }, [
    cancelPendingSourceTextFrame,
    editorMode,
    flushPendingSourceSync,
    resetSourceUndoMerge,
    sharedDocument,
    syncSourceTextareaDom,
  ]);

  const scheduleSourceUiSync = useCallback(() => {
    if (sourceTextRafRef.current !== null) return;
    sourceTextRafRef.current = window.requestAnimationFrame(() => {
      sourceTextRafRef.current = null;
      const latestText = sourceMarkdownRef.current;
      const latestSel = sourceSelectionRef.current;
      setSourceText((prev) => (prev === latestText ? prev : latestText));
      setSourceSelection((prev) =>
        prev.start === latestSel.start && prev.end === latestSel.end ? prev : latestSel,
      );
    });
  }, []);

  useEffect(() => cancelPendingSourceTextFrame, [cancelPendingSourceTextFrame]);

  const scheduleSourcePersistence = useCallback(() => {
    if (sharedDocument && isSourceComposingRef.current) return;
    if (sourceSyncTimerRef.current) {
      clearTimeout(sourceSyncTimerRef.current);
    }
    sourceSyncTimerRef.current = setTimeout(() => {
      sourceSyncTimerRef.current = null;
      flushPendingSourceSync();
    }, LOCAL_SYNC_DEBOUNCE_MS);
  }, [flushPendingSourceSync, sharedDocument]);

  const commitSourceText = useCallback(
    (nextValue: string) => {
      cancelPendingSourceTextFrame();
      sourceMarkdownRef.current = nextValue;
      tiptapDirtyFromSourceRef.current = true;
      syncSourceTextareaDom(nextValue);
      setSourceText(nextValue);
      scheduleSourcePersistence();
    },
    [cancelPendingSourceTextFrame, scheduleSourcePersistence, syncSourceTextareaDom],
  );

  const syncSourceHistoryFlags = useCallback(() => {
    const canUndo = sourceUndoStackRef.current.length > 0;
    const canRedo = sourceRedoStackRef.current.length > 0;
    setSourceHistoryFlags((prev) =>
      prev.canUndo === canUndo && prev.canRedo === canRedo ? prev : { canUndo, canRedo },
    );
  }, []);

  const pushSourceUndoSnapshot = useCallback(
    (
      text: string,
      selectionStart: number,
      selectionEnd: number,
      merge?: { canMerge: boolean; nextTextLength: number; nextCaret: number },
    ) => {
      const now = performance.now();
      const stack = sourceUndoStackRef.current;
      if (
        merge?.canMerge &&
        stack.length > 0 &&
        now - lastSourceUndoPushAtRef.current < SOURCE_UNDO_MERGE_WINDOW_MS &&
        Math.abs(text.length - lastSourceUndoLengthRef.current) <= 2 &&
        lastSourceUndoCaretRef.current !== null &&
        selectionStart === lastSourceUndoCaretRef.current
      ) {
        lastSourceUndoPushAtRef.current = now;
        lastSourceUndoLengthRef.current = merge.nextTextLength;
        lastSourceUndoCaretRef.current = merge.nextCaret;
        if (sourceRedoStackRef.current.length > 0) {
          sourceRedoStackRef.current = [];
          syncSourceHistoryFlags();
        }
        return;
      }
      const last = stack[stack.length - 1];
      if (last && last.text === text) {
        if (merge) {
          lastSourceUndoPushAtRef.current = now;
          lastSourceUndoLengthRef.current = merge.nextTextLength;
          lastSourceUndoCaretRef.current = merge.nextCaret;
        } else {
          resetSourceUndoMerge();
        }
        if (sourceRedoStackRef.current.length > 0) {
          sourceRedoStackRef.current = [];
          syncSourceHistoryFlags();
        }
        return;
      }
      stack.push({ text, selectionStart, selectionEnd });
      if (stack.length > 100) stack.shift();
      if (merge) {
        lastSourceUndoPushAtRef.current = now;
        lastSourceUndoLengthRef.current = merge.nextTextLength;
        lastSourceUndoCaretRef.current = merge.nextCaret;
      } else {
        resetSourceUndoMerge();
      }
      sourceRedoStackRef.current = [];
      syncSourceHistoryFlags();
    },
    [resetSourceUndoMerge, syncSourceHistoryFlags],
  );

  const restoreSourceSelection = useCallback((selectionStart: number, selectionEnd: number) => {
    sourceSelectionRef.current = { start: selectionStart, end: selectionEnd };
    setSourceSelection({ start: selectionStart, end: selectionEnd });
    window.requestAnimationFrame(() => {
      const textarea = sourceTextareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(selectionStart, selectionEnd);
    });
  }, []);

  const syncSourceSelectionFromElement = useCallback((textarea: HTMLTextAreaElement) => {
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? start;
    sourceSelectionRef.current = { start, end };
    setSourceSelection((prev) => {
      if (prev.start === start && prev.end === end) return prev;
      if (onSelectionChangeRef.current && (shouldEmitSelectionChangeRef.current?.() ?? true)) {
        const range = computePlainTextSelectionRange(textarea.value, start, end);
        onSelectionChangeRef.current({
          from: start,
          to: end,
          text: textarea.value.slice(start, end),
          ...range,
        });
      }
      return { start, end };
    });
  }, []);

  const applySourceCommand = useCallback(
    (
      transform: (
        text: string,
        selectionStart: number,
        selectionEnd: number,
      ) => SourceTextEditResult,
    ) => {
      if (isEditorLockedRef.current) return;
      const textarea = sourceTextareaRef.current;
      const currentText = sourceMarkdownRef.current;
      const currentStart = textarea?.selectionStart ?? sourceSelectionRef.current.start;
      const currentEnd = textarea?.selectionEnd ?? sourceSelectionRef.current.end;
      const result = transform(currentText, currentStart, currentEnd);
      if (result.text !== currentText) {
        pushSourceUndoSnapshot(currentText, currentStart, currentEnd);
        commitSourceText(result.text);
      }
      restoreSourceSelection(result.selectionStart, result.selectionEnd);
    },
    [commitSourceText, pushSourceUndoSnapshot, restoreSourceSelection],
  );

  const handleSourceUndo = useCallback(() => {
    if (isEditorLockedRef.current) return;
    const prev = sourceUndoStackRef.current.pop();
    if (!prev) return;
    resetSourceUndoMerge();
    const textarea = sourceTextareaRef.current;
    sourceRedoStackRef.current.push({
      text: sourceMarkdownRef.current,
      selectionStart: textarea?.selectionStart ?? sourceSelectionRef.current.start,
      selectionEnd: textarea?.selectionEnd ?? sourceSelectionRef.current.end,
    });
    syncSourceHistoryFlags();
    commitSourceText(prev.text);
    restoreSourceSelection(prev.selectionStart, prev.selectionEnd);
  }, [commitSourceText, resetSourceUndoMerge, restoreSourceSelection, syncSourceHistoryFlags]);

  const handleSourceRedo = useCallback(() => {
    if (isEditorLockedRef.current) return;
    const next = sourceRedoStackRef.current.pop();
    if (!next) return;
    resetSourceUndoMerge();
    const textarea = sourceTextareaRef.current;
    sourceUndoStackRef.current.push({
      text: sourceMarkdownRef.current,
      selectionStart: textarea?.selectionStart ?? sourceSelectionRef.current.start,
      selectionEnd: textarea?.selectionEnd ?? sourceSelectionRef.current.end,
    });
    syncSourceHistoryFlags();
    commitSourceText(next.text);
    restoreSourceSelection(next.selectionStart, next.selectionEnd);
  }, [commitSourceText, resetSourceUndoMerge, restoreSourceSelection, syncSourceHistoryFlags]);

  const handleSourceChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      if (isEditorLockedRef.current) return;
      const prevText = sourceMarkdownRef.current;
      const rawValue = event.target.value;
      const nextValue = rawValue.includes("\r") ? rawValue.replace(/\r\n?/g, "\n") : rawValue;
      const nextStart = event.target.selectionStart ?? nextValue.length;
      const nextEnd = event.target.selectionEnd ?? nextStart;
      if (!isSourceComposingRef.current && nextValue !== prevText) {
        const inputType = (event.nativeEvent as InputEvent | undefined)?.inputType;
        const hadSelection = sourceSelectionRef.current.start !== sourceSelectionRef.current.end;
        const isSingleStepInput =
          inputType === "insertText" ||
          inputType === "deleteContentBackward" ||
          inputType === "deleteContentForward";
        const isSmallDelta = Math.abs(nextValue.length - prevText.length) <= 2;
        const merge =
          !hadSelection && isSingleStepInput && isSmallDelta
            ? {
                canMerge:
                  lastSourceUndoCaretRef.current !== null &&
                  sourceSelectionRef.current.start === lastSourceUndoCaretRef.current,
                nextTextLength: nextValue.length,
                nextCaret: nextStart,
              }
            : undefined;
        pushSourceUndoSnapshot(
          prevText,
          sourceSelectionRef.current.start,
          sourceSelectionRef.current.end,
          merge,
        );
      }
      sourceMarkdownRef.current = nextValue;
      tiptapDirtyFromSourceRef.current = true;
      sourceSelectionRef.current = { start: nextStart, end: nextEnd };
      scheduleSourcePersistence();
      scheduleSourceUiSync();
    },
    [pushSourceUndoSnapshot, scheduleSourcePersistence, scheduleSourceUiSync],
  );

  const handleSourceKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isEditorLockedRef.current || isSourceComposingRef.current) return;
      const isMod = event.metaKey || event.ctrlKey;
      if (!isMod || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        if (sourceUndoStackRef.current.length > 0) {
          event.preventDefault();
          handleSourceUndo();
        }
      } else if ((key === "z" && event.shiftKey) || key === "y") {
        if (sourceRedoStackRef.current.length > 0) {
          event.preventDefault();
          handleSourceRedo();
        }
      }
    },
    [handleSourceRedo, handleSourceUndo],
  );

  const handleSourceCompositionStart = useCallback(() => {
    isSourceComposingRef.current = true;
    pushSourceUndoSnapshot(
      sourceMarkdownRef.current,
      sourceSelectionRef.current.start,
      sourceSelectionRef.current.end,
    );
  }, [pushSourceUndoSnapshot]);

  const handleSourceCompositionEnd = useCallback(
    (event: React.CompositionEvent<HTMLTextAreaElement>) => {
      isSourceComposingRef.current = false;
      syncSourceSelectionFromElement(event.currentTarget);
      if (sharedDocument) {
        const nextValue = event.currentTarget.value.replace(/\r\n?/g, "\n");
        flushSourceEditsToYText(nextValue);
      }
    },
    [flushSourceEditsToYText, sharedDocument, syncSourceSelectionFromElement],
  );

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

  useLayoutEffect(() => {
    if (scrollRequest && lastHandledScrollSeqRef.current !== scrollRequest.seq) {
      skipInitialScrollRestoreRef.current = true;
    }
  }, [scrollRequest]);

  useEffect(() => {
    if (!editor || !onScrollPositionChange || skipInitialScrollRestoreRef.current) return;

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
  }, [editor, onScrollPositionChange]);

  const triggerSave = useCallback(() => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    if (isLocked) {
      onLockedAction?.();
      return;
    }
    if (editorModeRef.current === "source") {
      flushPendingSourceSync();
    } else {
      flushTiptapSyncRef.current?.();
    }
    collaboration?.flush();
    onSave();
  }, [
    collaboration,
    flushPendingSourceSync,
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

  const getLiveSourceMarkdown = useCallback(
    (currentEditor: Editor): string => {
      if (editorModeRef.current === "source") {
        return sourceMarkdownRef.current;
      }
      if (sharedDocument) {
        let isComposing = false;
        try {
          isComposing = currentEditor.view.composing;
        } catch {
          isComposing = false;
        }
        if (isComposing || localSyncTimerRef.current !== null) {
          return currentEditor.getMarkdown() ?? sharedDocument.getText("markdown").toString();
        }
        return sharedDocument.getText("markdown").toString();
      }
      if (localSyncTimerRef.current !== null) {
        return currentEditor.getMarkdown() ?? sourceMarkdownRef.current;
      }
      return sourceMarkdownRef.current;
    },
    [sharedDocument],
  );

  useLayoutEffect(() => {
    if (!scrollRequest || scrollRequest.line < 1 || !isActive) return;
    if (lastHandledScrollSeqRef.current === scrollRequest.seq) return;
    if (editorMode !== "source" && (!editor || editor.isDestroyed)) return;

    let frameId: number | null = null;
    let cancelled = false;

    const attemptScroll = (commitAfterAsync = false): boolean => {
      if (cancelled) return true;
      const scrollContainer = scrollContainerRef.current;
      const contentEl = editorContentRef.current;
      if (!scrollContainer || !contentEl) return false;

      if (scrollContainer.clientHeight <= 0) {
        return false;
      }

      let targetTop: number | null = null;
      const containerRect = scrollContainer.getBoundingClientRect();

      if (editorMode === "source") {
        const mirror = sourceMirrorRef.current;
        if (!mirror || mirror.children.length === 0) {
          return false;
        }
        const targetIndex = Math.max(
          0,
          Math.min(scrollRequest.line - 1, mirror.children.length - 1),
        );
        const lineEl = mirror.children[targetIndex] as HTMLElement | undefined;
        if (!lineEl) return false;
        const lineRect = lineEl.getBoundingClientRect();
        const computedLineHeight =
          Number.parseFloat(window.getComputedStyle(lineEl).lineHeight) || lineRect.height || 24;
        const visualHeight = Math.min(lineRect.height || computedLineHeight, computedLineHeight);
        const topInScroll = lineRect.top - containerRect.top + scrollContainer.scrollTop;
        targetTop = Math.max(0, topInScroll - (scrollContainer.clientHeight - visualHeight) / 2);
      } else if (editor && !editor.isDestroyed) {
        if (!editor.view.dom.isConnected) {
          return false;
        }
        const liveMarkdown = getLiveSourceMarkdown(editor);
        const items = measureMarkdownEditorLines(editor, contentEl, liveMarkdown);
        if (items.length === 0) {
          if (liveMarkdown.trim().length > 0 && editor.state.doc.content.size > 0) {
            return false;
          }
          targetTop = 0;
        } else {
          const targetItem =
            items.find((item) => item.lineNumber === scrollRequest.line) ??
            items.find((item) => item.lineNumber > scrollRequest.line) ??
            items[items.length - 1];
          if (targetItem) {
            const contentRect = contentEl.getBoundingClientRect();
            const topInScroll =
              contentRect.top - containerRect.top + scrollContainer.scrollTop + targetItem.top;
            targetTop = Math.max(
              0,
              topInScroll - (scrollContainer.clientHeight - targetItem.height) / 2,
            );
          }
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
    editor,
    editorMode,
    getLiveSourceMarkdown,
    isActive,
    normalizedContent,
    onScrollPositionChange,
    onScrollRequestHandled,
    scrollRequest,
    sourceText,
  ]);

  useEffect(() => {
    if (!scrollRequest || scrollRequest.line < 1 || !isActive) return;
    if (lastHandledScrollSeqRef.current === scrollRequest.seq) return;
    if (positionedScrollSeqRef.current !== scrollRequest.seq) return;

    onScrollPositionChange?.(latestScrollTopRef.current);
    lastHandledScrollSeqRef.current = scrollRequest.seq;
    onScrollRequestHandled?.(scrollRequest.seq);
  }, [isActive, onScrollPositionChange, onScrollRequestHandled, scrollRequest]);

  useEffect(() => {
    if (!controllerRef) return;
    const controller: MarkdownEditorController = {
      getMode: () => editorModeRef.current,
      setMode: (nextMode) => handleEditorModeChange(nextMode),
      getContent: () => {
        if (editorModeRef.current === "source") {
          return sourceMarkdownRef.current;
        }
        if (sharedDocument) {
          flushTiptapSyncRef.current?.();
          return sharedDocument.getText("markdown").toString();
        }
        return editorRef.current?.getMarkdown() ?? sourceMarkdownRef.current;
      },
      getSelection: () => {
        if (editorModeRef.current === "source") {
          const textarea = sourceTextareaRef.current;
          const text = sourceMarkdownRef.current;
          const from = textarea?.selectionStart ?? sourceSelection.start;
          const to = textarea?.selectionEnd ?? sourceSelection.end;
          const range = computePlainTextSelectionRange(text, from, to);
          return { from, to, text: text.slice(from, to), ...range };
        }
        const currentEditor = editorRef.current;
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
          getLiveSourceMarkdown(currentEditor),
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
        if (editorModeRef.current === "source") {
          const textarea = sourceTextareaRef.current;
          pushSourceUndoSnapshot(
            sourceMarkdownRef.current,
            textarea?.selectionStart ?? 0,
            textarea?.selectionEnd ?? 0,
          );
          cancelPendingSourceTextFrame();
          sourceMarkdownRef.current = normalized;
          syncSourceTextareaDom(normalized);
          setSourceText(normalized);
          tiptapDirtyFromSourceRef.current = true;
          flushPendingSourceSync();
          return;
        }
        const currentEditor = editorRef.current;
        if (!currentEditor || currentEditor.isDestroyed) return;
        currentEditor.commands.setContent(normalized, { contentType: "markdown" });
        flushTiptapSyncRef.current?.();
      },
      insertText: (text: string) => {
        if (isEditorLockedRef.current || editorModeRef.current === "read") return;
        if (editorModeRef.current === "source") {
          const textarea = sourceTextareaRef.current;
          const currentText = sourceMarkdownRef.current;
          const start = textarea?.selectionStart ?? currentText.length;
          const end = textarea?.selectionEnd ?? currentText.length;
          pushSourceUndoSnapshot(currentText, start, end);
          const nextValue = currentText.slice(0, start) + text + currentText.slice(end);
          cancelPendingSourceTextFrame();
          sourceMarkdownRef.current = nextValue;
          syncSourceTextareaDom(nextValue);
          setSourceText(nextValue);
          tiptapDirtyFromSourceRef.current = true;
          flushPendingSourceSync();
          restoreSourceSelection(start + text.length, start + text.length);
          return;
        }
        const currentEditor = editorRef.current;
        if (!currentEditor || currentEditor.isDestroyed) return;
        const currentMarkdown =
          (sharedDocument
            ? sharedDocument.getText("markdown").toString()
            : currentEditor.getMarkdown()) ?? sourceMarkdownRef.current;
        currentEditor.commands.setContent(currentMarkdown + text, { contentType: "markdown" });
        flushTiptapSyncRef.current?.();
      },
      flush: () => {
        if (editorModeRef.current === "source") {
          flushPendingSourceSync();
        } else {
          flushTiptapSyncRef.current?.();
        }
      },
    };
    controllerRef.current = controller;
    return () => {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [
    cancelPendingSourceTextFrame,
    controllerRef,
    flushPendingSourceSync,
    getLiveSourceMarkdown,
    handleEditorModeChange,
    pushSourceUndoSnapshot,
    restoreSourceSelection,
    sharedDocument,
    sourceSelection.end,
    sourceSelection.start,
    syncSourceTextareaDom,
  ]);

  useEffect(() => {
    const container = editorContentRef.current;
    if (!container || !selectionSource || !editor || editor.isDestroyed) return;
    return registerSelectionRangeProvider(container, (domRange) => {
      if (editorModeRef.current === "source" || editor.isDestroyed) return null;
      const { from, to } = resolveEditorPositionsFromDomRange(editor, domRange);
      return computeMarkdownSourceSelectionRange(editor, getLiveSourceMarkdown(editor), from, to);
    });
  }, [editor, getLiveSourceMarkdown, selectionSource]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const handleTiptapSelection = () => {
      if (editorModeRef.current === "source" || editor.isDestroyed) return;
      const onSelection = onSelectionChangeRef.current;
      if (!onSelection) return;
      if (shouldEmitSelectionChangeRef.current && !shouldEmitSelectionChangeRef.current()) return;
      const { from, to } = editor.state.selection;
      const range = computeMarkdownSourceSelectionRange(
        editor,
        getLiveSourceMarkdown(editor),
        from,
        to,
      );
      onSelection({
        from,
        to,
        text: editor.state.doc.textBetween(from, to, "\n"),
        ...range,
      });
    };
    editor.on("selectionUpdate", handleTiptapSelection);
    return () => {
      editor.off("selectionUpdate", handleTiptapSelection);
    };
  }, [editor, getLiveSourceMarkdown]);

  const handleTitleBlur = useCallback(() => {
    if (hasChanges && !isEditorLocked && !isSaveBlocked) {
      onSave();
    }
  }, [hasChanges, isEditorLocked, isSaveBlocked, onSave]);

  const updateLineNumbers = useCallback(() => {
    if (!showEffectiveLineNumbers || !editorContentRef.current) {
      setLineNumbers((prev) => (prev.length === 0 ? prev : []));
      setLineNumberDigits(1);
      return;
    }

    if (editorMode === "source") {
      const mirror = sourceMirrorRef.current;
      if (!mirror) {
        setLineNumbers((prev) => (prev.length === 0 ? prev : []));
        setLineNumberDigits(1);
        return;
      }
      const containerRect = editorContentRef.current.getBoundingClientRect();
      const lineElements = mirror.children;
      const nextItems: MarkdownLineNumberItem[] = [];
      for (let index = 0; index < lineElements.length; index += 1) {
        const element = lineElements[index] as HTMLElement;
        const rect = element.getBoundingClientRect();
        nextItems.push({
          lineNumber: index + 1,
          top: rect.top - containerRect.top,
          height: rect.height,
        });
      }
      setLineNumberDigits(getMarkdownLineNumberDigits(Math.max(1, nextItems.length)));
      setLineNumbers((prev) =>
        areMarkdownLineNumberItemsEqual(prev, nextItems) ? prev : nextItems,
      );
      return;
    }

    if (!editor || editor.isDestroyed) {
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
  }, [editor, editorMode, sharedDocument, showEffectiveLineNumbers]);

  useLayoutEffect(() => {
    updateLineNumbers();
  }, [updateLineNumbers]);

  useEffect(() => {
    if (!showEffectiveLineNumbers || editorMode !== "source") return;
    const frameId = window.requestAnimationFrame(() => {
      updateLineNumbers();
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [editorMode, showEffectiveLineNumbers, sourceText, updateLineNumbers]);

  useEffect(() => {
    if (!showEffectiveLineNumbers) return;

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

    const shouldObserveTiptap = editorMode !== "source" && editor && !editor.isDestroyed;
    if (shouldObserveTiptap) {
      editor.on("transaction", handleTransaction);
    }

    let resizeObserver: ResizeObserver | null = null;
    try {
      const targetDom =
        editorMode === "source"
          ? sourceMirrorRef.current
          : shouldObserveTiptap
            ? editor.view.dom
            : null;
      if (targetDom && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(scheduleUpdate);
        resizeObserver.observe(targetDom);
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
      if (shouldObserveTiptap) {
        editor.off("transaction", handleTransaction);
      }
      resizeObserver?.disconnect();
      fontSet?.removeEventListener("loadingdone", scheduleUpdate);
    };
  }, [editor, editorMode, showEffectiveLineNumbers, updateLineNumbers]);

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
  useEffect(() => {
    if (!isSourceMode || isSourceHighlighterReady) return;
    let active = true;
    void ensureMarkdownSourceHighlighter().then(() => {
      if (active && isMarkdownSourceHighlighterReady()) {
        setIsSourceHighlighterReady(true);
      }
    });
    return () => {
      active = false;
    };
  }, [isSourceHighlighterReady, isSourceMode]);

  const highlightSourceInput = sourceText;
  const highlightedSourceLines = useMemo(() => {
    if (!isSourceMode) {
      resetMarkdownSourceHighlightCache(sourceHighlightCacheRef.current);
      return [];
    }
    return highlightMarkdownSourceLinesIncremental(
      highlightSourceInput,
      sourceHighlightCacheRef.current,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightSourceInput, isSourceHighlighterReady, isSourceMode]);
  const isSourceSearchActive =
    isSourceMode && findReplaceMode !== "closed" && searchTerm.length > 0;
  const sourceSearchMatches = useMemo(
    () => (isSourceSearchActive ? findTextMatches(highlightSourceInput, searchTerm) : []),
    [highlightSourceInput, isSourceSearchActive, searchTerm],
  );
  const clampedSourceResultIndex =
    sourceSearchMatches.length === 0
      ? 0
      : Math.min(Math.max(0, sourceResultIndex), sourceSearchMatches.length - 1);
  const highlightedSourceDisplayLines = useMemo(
    () =>
      isSourceSearchActive
        ? applySearchHighlightsToLines(
            highlightedSourceLines,
            sourceSearchMatches,
            clampedSourceResultIndex,
          )
        : highlightedSourceLines,
    [clampedSourceResultIndex, highlightedSourceLines, isSourceSearchActive, sourceSearchMatches],
  );

  const highlightedSourceChunks = useMemo(() => {
    if (!isSourceMode) {
      prevSourceHighlightChunksRef.current = [];
      return [];
    }
    const prevChunks = prevSourceHighlightChunksRef.current;
    const chunkCount = Math.ceil(
      highlightedSourceDisplayLines.length / SOURCE_HIGHLIGHT_CHUNK_SIZE,
    );
    const nextChunks = new Array<HighlightedSourcePart[][]>(chunkCount);

    for (let chunkIdx = 0; chunkIdx < chunkCount; chunkIdx += 1) {
      const start = chunkIdx * SOURCE_HIGHLIGHT_CHUNK_SIZE;
      const end = Math.min(
        start + SOURCE_HIGHLIGHT_CHUNK_SIZE,
        highlightedSourceDisplayLines.length,
      );
      const prevChunk = prevChunks[chunkIdx];
      let same = prevChunk !== undefined && prevChunk.length === end - start;
      if (same && prevChunk) {
        for (let i = 0; i < prevChunk.length; i += 1) {
          if (prevChunk[i] !== highlightedSourceDisplayLines[start + i]) {
            same = false;
            break;
          }
        }
      }
      nextChunks[chunkIdx] =
        same && prevChunk ? prevChunk : highlightedSourceDisplayLines.slice(start, end);
    }

    prevSourceHighlightChunksRef.current = nextChunks;
    return nextChunks;
  }, [highlightedSourceDisplayLines, isSourceMode]);

  const handleSearchTermChange = useCallback((value: string) => {
    searchTermRef.current = value;
    startTransition(() => {
      setSearchTerm(value);
      setSourceResultIndex(0);
    });
  }, []);

  const handleReplaceTermChange = useCallback((value: string) => {
    setReplaceTerm(value);
  }, []);

  const scrollToCurrentEditResult = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.isDestroyed) return;
    const footnoteDefPos = activeFootnoteDefPosRef.current;
    if (footnoteDefPos !== null && editorContentRef.current) {
      const targetEl =
        editorContentRef.current.querySelector<HTMLElement>(
          `.markdown-footnotes [data-footnote-def-pos="${footnoteDefPos}"] [data-search-current="true"]`,
        ) ??
        editorContentRef.current.querySelector<HTMLElement>(
          `.markdown-footnotes [data-footnote-def-pos="${footnoteDefPos}"]`,
        );
      const editorElement = scrollContainerRef.current;
      if (targetEl && editorElement) {
        const editorRect = editorElement.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const relativeTop = targetRect.top - editorRect.top + editorElement.scrollTop;
        editorElement.scrollTo({
          top: Math.max(0, relativeTop - editorRect.height / 2),
          behavior: "smooth",
        });
        return;
      }
    }
    const storage = (currentEditor as any).storage.searchAndReplace as
      | {
          results: Array<{ from: number; to: number }>;
          resultIndex: number;
        }
      | undefined;
    const results = storage?.results ?? [];
    const resultIndex = storage?.resultIndex ?? 0;
    const currentResult = results[resultIndex];
    if (!currentResult) return;

    const coords = currentEditor.view.coordsAtPos(currentResult.from);
    const editorElement = scrollContainerRef.current;
    if (editorElement && coords) {
      const editorRect = editorElement.getBoundingClientRect();
      const relativeTop = coords.top - editorRect.top + editorElement.scrollTop;
      editorElement.scrollTo({
        top: Math.max(0, relativeTop - editorRect.height / 2),
        behavior: "smooth",
      });
    }
  }, []);

  const scrollToCurrentSourceResult = useCallback(() => {
    const scrollContainer = scrollContainerRef.current;
    const currentEl = sourceMirrorRef.current?.querySelector<HTMLElement>(
      '[data-search-current="true"]',
    );
    if (!scrollContainer || !currentEl) return;
    const containerRect = scrollContainer.getBoundingClientRect();
    const targetRect = currentEl.getBoundingClientRect();
    const relativeTop = targetRect.top - containerRect.top + scrollContainer.scrollTop;
    scrollContainer.scrollTo({
      top: Math.max(0, relativeTop - scrollContainer.clientHeight / 2),
      behavior: "smooth",
    });
  }, []);

  const handleFindPrevious = useCallback(() => {
    if (isSourceMode) {
      const count = sourceSearchMatches.length;
      if (count === 0) return;
      if (count === 1) {
        scrollToCurrentSourceResult();
        return;
      }
      pendingSourceScrollRef.current = true;
      setSourceResultIndex((prev) => {
        const current = Math.min(Math.max(0, prev), count - 1);
        return (current - 1 + count) % count;
      });
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.previousSearchResult();
    setTimeout(scrollToCurrentEditResult, 10);
  }, [
    editor,
    isSourceMode,
    scrollToCurrentEditResult,
    scrollToCurrentSourceResult,
    sourceSearchMatches.length,
  ]);

  const handleFindNext = useCallback(() => {
    if (isSourceMode) {
      const count = sourceSearchMatches.length;
      if (count === 0) return;
      if (count === 1) {
        scrollToCurrentSourceResult();
        return;
      }
      pendingSourceScrollRef.current = true;
      setSourceResultIndex((prev) => {
        const current = Math.min(Math.max(0, prev), count - 1);
        return (current + 1) % count;
      });
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.nextSearchResult();
    setTimeout(scrollToCurrentEditResult, 10);
  }, [
    editor,
    isSourceMode,
    scrollToCurrentEditResult,
    scrollToCurrentSourceResult,
    sourceSearchMatches.length,
  ]);

  useEffect(() => {
    if (!pendingSourceScrollRef.current || !isSourceMode) return;
    pendingSourceScrollRef.current = false;
    scrollToCurrentSourceResult();
  }, [
    clampedSourceResultIndex,
    highlightedSourceDisplayLines,
    isSourceMode,
    scrollToCurrentSourceResult,
  ]);

  const handleFindReplace = useCallback(() => {
    if (isEditorLockedRef.current) return;
    const liveSearchTerm = searchTermRef.current;
    if (isSourceMode) {
      const currentText = sourceMarkdownRef.current;
      const matches =
        highlightSourceInput === currentText && searchTerm === liveSearchTerm
          ? sourceSearchMatches
          : findTextMatches(currentText, liveSearchTerm);
      const matchIndex =
        matches.length === 0 ? 0 : Math.min(Math.max(0, sourceResultIndex), matches.length - 1);
      const match = matches[matchIndex];
      if (!match) return;
      const textarea = sourceTextareaRef.current;
      pushSourceUndoSnapshot(
        currentText,
        textarea?.selectionStart ?? sourceSelection.start,
        textarea?.selectionEnd ?? sourceSelection.end,
      );
      commitSourceText(replaceMatchAt(currentText, match, replaceTerm));
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.setSearchTerm(liveSearchTerm);
    editor.commands.setReplaceTerm(replaceTerm);
    editor.commands.replace();
  }, [
    commitSourceText,
    editor,
    highlightSourceInput,
    isSourceMode,
    pushSourceUndoSnapshot,
    replaceTerm,
    searchTerm,
    sourceResultIndex,
    sourceSearchMatches,
    sourceSelection.end,
    sourceSelection.start,
  ]);

  const handleFindReplaceAll = useCallback(() => {
    if (isEditorLockedRef.current) return;
    const liveSearchTerm = searchTermRef.current;
    if (isSourceMode) {
      const currentText = sourceMarkdownRef.current;
      const matches =
        highlightSourceInput === currentText && searchTerm === liveSearchTerm
          ? sourceSearchMatches
          : findTextMatches(currentText, liveSearchTerm);
      if (matches.length === 0) return;
      const textarea = sourceTextareaRef.current;
      pushSourceUndoSnapshot(
        currentText,
        textarea?.selectionStart ?? sourceSelection.start,
        textarea?.selectionEnd ?? sourceSelection.end,
      );
      commitSourceText(replaceAllMatchesInText(currentText, matches, replaceTerm));
      setSourceResultIndex(0);
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.setSearchTerm(liveSearchTerm);
    editor.commands.setReplaceTerm(replaceTerm);
    editor.commands.replaceAll();
  }, [
    commitSourceText,
    editor,
    highlightSourceInput,
    isSourceMode,
    pushSourceUndoSnapshot,
    replaceTerm,
    searchTerm,
    sourceSearchMatches,
    sourceSelection.end,
    sourceSelection.start,
  ]);

  const findResultCount = isSourceMode ? sourceSearchMatches.length : editSearchStats.count;
  const findCurrentIndex = isSourceMode
    ? sourceSearchMatches.length > 0
      ? clampedSourceResultIndex + 1
      : 0
    : editSearchStats.current;
  const sourceSelectionState = useMemo(
    () =>
      isSourceMode
        ? inspectSourceSelection(sourceText, sourceSelection.start, sourceSelection.end)
        : null,
    [isSourceMode, sourceSelection.end, sourceSelection.start, sourceText],
  );
  sourceSelectionStateRef.current = sourceSelectionState;
  applySourceCommandRef.current = applySourceCommand;
  handleSourceUndoRef.current = handleSourceUndo;
  handleSourceRedoRef.current = handleSourceRedo;

  const sourceHasSelection = sourceSelection.end > sourceSelection.start;
  const sourceToolbarKey =
    isSourceMode && sourceSelectionState
      ? [
          sourceSelectionState.headingValue,
          sourceSelectionState.activeMarks.bold ? 1 : 0,
          sourceSelectionState.activeMarks.italic ? 1 : 0,
          sourceSelectionState.activeMarks.strike ? 1 : 0,
          sourceSelectionState.activeMarks.underline ? 1 : 0,
          sourceSelectionState.activeMarks.code ? 1 : 0,
          sourceSelectionState.activeMarks.blockquote ? 1 : 0,
          sourceSelectionState.activeMarks.codeBlock ? 1 : 0,
          sourceSelectionState.activeMarks.link ? 1 : 0,
          sourceSelectionState.activeMarks.footnote ? 1 : 0,
          sourceSelectionState.activeMarks.bulletList ? 1 : 0,
          sourceSelectionState.activeMarks.orderedList ? 1 : 0,
          sourceSelectionState.activeMarks.taskList ? 1 : 0,
          sourceHasSelection ? 1 : 0,
          sourceHistoryFlags.canUndo ? 1 : 0,
          sourceHistoryFlags.canRedo ? 1 : 0,
        ].join("|")
      : "";

  const sourceToolbarAdapter: MarkdownSourceToolbarAdapter | undefined = useMemo(() => {
    if (!sourceToolbarKey || !sourceSelectionStateRef.current) return undefined;
    const state = sourceSelectionStateRef.current;
    return {
      headingValue: state.headingValue,
      activeMarks: state.activeMarks,
      canUndo: sourceHistoryFlags.canUndo,
      canRedo: sourceHistoryFlags.canRedo,
      setHeading: (value) =>
        applySourceCommandRef.current((text, start, end) =>
          setSourceHeading(text, start, end, value),
        ),
      toggleBold: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceInlineWrap(text, start, end, "**"),
        ),
      toggleItalic: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceInlineWrap(text, start, end, "*"),
        ),
      toggleStrike: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceInlineWrap(text, start, end, "~~"),
        ),
      toggleUnderline: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceInlineWrap(text, start, end, "<u>", "</u>"),
        ),
      toggleCode: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceInlineWrap(text, start, end, "`"),
        ),
      toggleBlockquote: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "blockquote"),
        ),
      toggleCodeBlock: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceCodeBlock(text, start, end),
        ),
      getLinkContext: () => ({
        initialHref: sourceSelectionStateRef.current?.linkMatch?.href ?? "",
        hasSelection: sourceSelectionRef.current.end > sourceSelectionRef.current.start,
        isLinkActive: sourceSelectionStateRef.current?.linkMatch !== null,
      }),
      applyLink: (href) =>
        applySourceCommandRef.current((text, start, end) =>
          applySourceLink(text, start, end, href),
        ),
      getFootnoteContext: () => {
        const refMatch = sourceSelectionStateRef.current?.footnoteRefMatch ?? null;
        const maxNumber = Math.max(
          1,
          getMaxFootnoteNumberFromSource(sourceMarkdownRef.current) + 1,
        );
        if (refMatch) {
          return {
            isEditing: true,
            initialLabel: refMatch.label,
            initialContent: findSourceFootnoteDefinitionContent(
              sourceMarkdownRef.current,
              refMatch.label,
            ),
            maxNumber,
          };
        }
        return {
          isEditing: false,
          initialLabel: getNextFootnoteLabelFromSource(sourceMarkdownRef.current),
          initialContent: "",
          maxNumber,
        };
      },
      insertFootnote: (label, footnoteContent) =>
        applySourceCommandRef.current((text, start, end) =>
          insertSourceFootnote(text, start, end, label, footnoteContent),
        ),
      toggleBulletList: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "bulletList"),
        ),
      toggleOrderedList: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "orderedList"),
        ),
      toggleTaskList: () =>
        applySourceCommandRef.current((text, start, end) =>
          toggleSourceLinePrefix(text, start, end, "taskList"),
        ),
      indent: () =>
        applySourceCommandRef.current((text, start, end) => indentSourceLines(text, start, end)),
      outdent: () =>
        applySourceCommandRef.current((text, start, end) => outdentSourceLines(text, start, end)),
      undo: () => handleSourceUndoRef.current(),
      redo: () => handleSourceRedoRef.current(),
    };
  }, [sourceHistoryFlags.canRedo, sourceHistoryFlags.canUndo, sourceToolbarKey]);

  useLayoutEffect(() => {
    if (!isSourceMode) return;
    syncSourceTextareaDom(sourceMarkdownRef.current);
  }, [isSourceMode, sourceText, syncSourceTextareaDom]);
  const wordCount =
    externalWordCount ??
    (isSourceMode ? sourceText.length : (editor?.storage.characterCount?.characters() ?? 0));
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
            editor={editor}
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
            sourceAdapter={sourceToolbarAdapter}
          />
        )}

        <AnimatePresence>
          {findReplaceMode !== "closed" &&
            !isReadMode &&
            !isLocked &&
            !hasCollaborationError &&
            (isSourceMode || editor) && (
              <FindReplacePanel
                key="find-replace-panel"
                replaceTerm={replaceTerm}
                onSearchTermChange={handleSearchTermChange}
                onReplaceTermChange={handleReplaceTermChange}
                resultCount={findResultCount}
                currentIndex={findCurrentIndex}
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
              data-plugin-editor-context-menu={
                !isLocked && editorMode === "edit" ? "true" : undefined
              }
              onClick={!isSourceMode ? handleEditorBodyClick : undefined}
              onMouseOver={!isSourceMode ? handleEditorLinkMouseOver : undefined}
              onMouseOut={!isSourceMode ? handleEditorLinkMouseOut : undefined}
            >
              {showEffectiveLineNumbers && (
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
              {isSourceMode ? (
                <div className="markdown-source-editor">
                  <div
                    ref={sourceMirrorRef}
                    className="markdown-source-editor__highlight"
                    aria-hidden="true"
                  >
                    {highlightedSourceChunks.map((chunk, chunkIndex) => (
                      <SourceHighlightChunk
                        key={chunkIndex}
                        lines={chunk}
                      />
                    ))}
                  </div>
                  <textarea
                    ref={sourceTextareaRef}
                    className="markdown-source-editor__textarea"
                    defaultValue={sourceText}
                    onChange={handleSourceChange}
                    onKeyDown={handleSourceKeyDown}
                    onSelect={(event) => syncSourceSelectionFromElement(event.currentTarget)}
                    onKeyUp={(event) => syncSourceSelectionFromElement(event.currentTarget)}
                    onClick={(event) => syncSourceSelectionFromElement(event.currentTarget)}
                    onFocus={(event) => syncSourceSelectionFromElement(event.currentTarget)}
                    onBlur={flushPendingSourceSync}
                    onCompositionStart={handleSourceCompositionStart}
                    onCompositionEnd={handleSourceCompositionEnd}
                    readOnly={isEditorLocked}
                    placeholder={placeholder}
                    spellCheck={false}
                  />
                </div>
              ) : (
                <>
                  <EditorContent
                    editor={editor}
                    className={`tiptap-editor${showEffectiveLineNumbers ? " tiptap-editor--markdown-line-numbers" : ""}`}
                  />
                  {footnotes.length > 0 && (
                    <section
                      className="markdown-footnotes"
                      aria-label={t("editor.footnotes")}
                    >
                      <hr className="markdown-footnotes__divider" />
                      <ol className="markdown-footnotes__list">
                        {footnotes.map((item) => {
                          const backrefCount = Math.max(1, item.refCount);
                          return (
                            <li
                              key={item.label}
                              className="markdown-footnotes__item"
                              data-footnote-def={item.label}
                              data-footnote-def-pos={item.defPos}
                            >
                              {editorMode === "edit" && !isEditorLocked ? (
                                <div className="markdown-footnotes__item-row">
                                  <EditableFootnoteField
                                    value={item.text}
                                    placeholder={t("editor.footnoteContentEditPlaceholder")}
                                    ariaLabel={`${t("editor.footnotes")} ${item.label}`}
                                    searchRanges={footnoteSearchMap.get(item.defPos)?.ranges}
                                    onCommit={(nextValue) =>
                                      handleFootnoteContentUpdate(item.label, nextValue)
                                    }
                                  />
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
                                          onClick={() =>
                                            jumpToFootnoteReference(item.label, occIndex)
                                          }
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
                                </div>
                              ) : (
                                <>
                                  <span className="markdown-footnotes__text">
                                    {(() => {
                                      const entry =
                                        editorMode === "edit" && findReplaceMode !== "closed"
                                          ? footnoteSearchMap.get(item.defPos)
                                          : undefined;
                                      if (item.content.length > 0) {
                                        return renderFootnoteInlineNodes(
                                          item.content,
                                          handleFootnoteLinkClick,
                                          entry
                                            ? {
                                                ranges: entry.ranges,
                                                offsetState: { current: -entry.leadingTrim },
                                              }
                                            : undefined,
                                        );
                                      }
                                      return entry
                                        ? renderTextWithSearchRanges(item.text, entry.ranges)
                                        : item.text;
                                    })()}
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
                                          onClick={() =>
                                            jumpToFootnoteReference(item.label, occIndex)
                                          }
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
                                </>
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

        {!isLocked && editorMode === "edit" && (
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

        <EditorLinkTooltip
          link={hoveredEditorLink}
          hint={
            editorMode === "edit"
              ? t(isMacPlatform ? "editor.openLinkHintCmd" : "editor.openLinkHintCtrl")
              : undefined
          }
        />

        <FootnoteHoverPanel
          hovered={hoveredFootnote}
          footnote={
            hoveredFootnote
              ? footnotes.find((item) => item.label === hoveredFootnote.label)
              : undefined
          }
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
