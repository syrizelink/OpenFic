import {
  defaultKeymap,
  history,
  historyKeymap,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import {
  EditorView,
  gutters,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view";
import cIcon from "@iconify-icons/material-icon-theme/c";
import consoleIcon from "@iconify-icons/material-icon-theme/console";
import cppIcon from "@iconify-icons/material-icon-theme/cpp";
import csharpIcon from "@iconify-icons/material-icon-theme/csharp";
import cssIcon from "@iconify-icons/material-icon-theme/css";
import databaseIcon from "@iconify-icons/material-icon-theme/database";
import diffIcon from "@iconify-icons/material-icon-theme/diff";
import documentIcon from "@iconify-icons/material-icon-theme/document";
import goIcon from "@iconify-icons/material-icon-theme/go";
import htmlIcon from "@iconify-icons/material-icon-theme/html";
import javaIcon from "@iconify-icons/material-icon-theme/java";
import javascriptIcon from "@iconify-icons/material-icon-theme/javascript";
import jsonIcon from "@iconify-icons/material-icon-theme/json";
import markdownIcon from "@iconify-icons/material-icon-theme/markdown";
import phpIcon from "@iconify-icons/material-icon-theme/php";
import pythonIcon from "@iconify-icons/material-icon-theme/python";
import reactIcon from "@iconify-icons/material-icon-theme/react";
import reactTsIcon from "@iconify-icons/material-icon-theme/react-ts";
import rubyIcon from "@iconify-icons/material-icon-theme/ruby";
import rustIcon from "@iconify-icons/material-icon-theme/rust";
import sassIcon from "@iconify-icons/material-icon-theme/sass";
import texIcon from "@iconify-icons/material-icon-theme/tex";
import typescriptIcon from "@iconify-icons/material-icon-theme/typescript";
import xmlIcon from "@iconify-icons/material-icon-theme/xml";
import yamlIcon from "@iconify-icons/material-icon-theme/yaml";
import { Icon, type IconifyIcon } from "@iconify/react/offline";
import { Tooltip } from "@radix-ui/themes";
import { Check, Copy, WrapText } from "lucide-react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import { writeClipboardText } from "@/lib/clipboard";

import type { SourceTextEditResult } from "../markdown-source-commands";
import type { SearchMatchRange } from "../search-and-replace";
import { LabeledSelect, type SelectOption } from "../select";
import { toast } from "../toast";
import {
  CODE_BLOCK_LANGUAGES,
  PLAIN_TEXT_LANG_VALUE,
  codeBlockInternalAnnotation,
  findClosedFencedCodeContainingPos,
  isCodeBlockWrapped,
  resolveSelectLanguageValue,
  toggleCodeBlockWrapEffect,
} from "./codeblock-widget";
import { createContentLimitExtension, remoteSyncAnnotation } from "./content-limit";
import { createLinkCleanupExtension } from "./link-cleanup";
import { createLivePreviewExtension } from "./live-preview";
import { createSourceMathHighlightExtension } from "./mathblock-widget";
import { searchHighlightField, setSearchHighlightEffect } from "./search-extension";
import { createSmartMarkdownKeymap, type SmartMarkdownCallbacks } from "./smart-editing";
import {
  applySourceEditToActiveTableCell,
  getActiveTableCellEditorView,
  resolveActiveTableCellPendingDoc,
  subscribeActiveTableCellSelection,
  subscribeActiveTableToolbar,
  subscribeTableDraftRecovery,
  subscribeTableModifierLinkClick,
  syncActiveTableReadOnly,
  type ActiveTableToolbarState,
} from "./table-widget";
import {
  baseEditorTheme,
  livePreviewTheme,
  liveSyntaxHighlighting,
  sourceModeTheme,
  sourceSyntaxHighlighting,
} from "./theme";

import "./markdown-cm.css";

export interface CodeMirrorChangeInfo {
  isComposing: boolean;
  charCount: number;
  lineCount: number;
}

export interface CodeMirrorSelectionSnapshot {
  from: number;
  to: number;
  canUndo: boolean;
  canRedo: boolean;
}

export interface CodeMirrorMarkdownHandle {
  getView: () => EditorView | null;
  getValue: () => string;
  setValue: (nextText: string, options?: { remote?: boolean; addToHistory?: boolean }) => void;
  applyMinimalRemoteText: (nextText: string) => void;
  applyEdit: (
    transform: (text: string, selectionStart: number, selectionEnd: number) => SourceTextEditResult,
    options?: { allowTableCell?: boolean },
  ) => void;
  replaceRange: (from: number, to: number, insert: string, userEvent?: string) => void;
  replaceRanges: (edits: ReadonlyArray<{ from: number; to: number; insert: string }>) => void;
  getSelection: () => { from: number; to: number };
  setSelection: (from: number, to?: number) => void;
  undo: () => void;
  redo: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
  focus: () => void;
  blur: () => void;
  scrollToLine: (line: number, scrollContainer: HTMLElement | null) => boolean;
  scrollToOffset: (offset: number, scrollContainer: HTMLElement | null) => boolean;
  setSearchHighlight: (matches: readonly SearchMatchRange[], currentIndex: number) => void;
}

export interface CodeMirrorMarkdownEditorProps {
  initialValue: string;
  mode: "edit" | "source";
  hidden?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  showLineNumbers?: boolean;
  shortcuts?: SmartMarkdownCallbacks;
  onLimitExceeded?: (content: string) => void;
  onChange?: (info: CodeMirrorChangeInfo) => void;
  onSelectionChange?: (snapshot: CodeMirrorSelectionSnapshot) => void;
  onBlur?: () => void;
  onBeforeUnmount?: (value: string, hasPendingComposition: boolean) => void;
  onCompositionEnd?: (value: string) => void;
  onModifierLinkClick?: (href: string, event: MouseEvent) => void;
  onModifierFootnoteClick?: (label: string, event: MouseEvent) => void;
  className?: string;
}

function computeMinimalDiff(
  prev: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  if (prev === next) return null;
  let prefix = 0;
  const minLen = Math.min(prev.length, next.length);
  while (prefix < minLen && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  // Never split UTF-16 surrogate pairs.
  if (prefix > 0 && prefix < prev.length) {
    const code = prev.charCodeAt(prefix - 1);
    if (code >= 0xd800 && code <= 0xdbff) prefix -= 1;
  }
  if (suffix > 0) {
    const curIdx = prev.length - suffix;
    const nextIdx = next.length - suffix;
    if (curIdx > prefix && nextIdx > prefix) {
      const c1 = prev.charCodeAt(curIdx);
      const c2 = next.charCodeAt(nextIdx);
      if ((c1 >= 0xdc00 && c1 <= 0xdfff) || (c2 >= 0xdc00 && c2 <= 0xdfff)) suffix -= 1;
    }
  }
  return {
    from: prefix,
    to: prev.length - suffix,
    insert: next.slice(prefix, next.length - suffix),
  };
}

const CODE_BLOCK_LANGUAGE_ICONS: Record<string, IconifyIcon> = {
  [PLAIN_TEXT_LANG_VALUE]: documentIcon,
  javascript: javascriptIcon,
  typescript: typescriptIcon,
  jsx: reactIcon,
  tsx: reactTsIcon,
  python: pythonIcon,
  html: htmlIcon,
  css: cssIcon,
  scss: sassIcon,
  json: jsonIcon,
  markdown: markdownIcon,
  bash: consoleIcon,
  sql: databaseIcon,
  rust: rustIcon,
  go: goIcon,
  java: javaIcon,
  c: cIcon,
  cpp: cppIcon,
  csharp: csharpIcon,
  php: phpIcon,
  ruby: rubyIcon,
  yaml: yamlIcon,
  xml: xmlIcon,
  diff: diffIcon,
  latex: texIcon,
};

function renderCodeBlockLanguageIcon(langValue: string) {
  const icon = CODE_BLOCK_LANGUAGE_ICONS[langValue] ?? documentIcon;
  return (
    <Icon
      icon={icon}
      width={14}
      height={14}
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    />
  );
}

function TableToolbarSvgIcon({ paths }: { paths: readonly string[] }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths.map((d) => (
        <path
          key={d}
          d={d}
        />
      ))}
    </svg>
  );
}

interface TableToolbarButtonProps {
  label: string;
  paths: readonly string[];
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  onAction: () => void;
}

function TableToolbarButton({
  label,
  paths,
  disabled = false,
  active = false,
  danger = false,
  onAction,
}: TableToolbarButtonProps) {
  return (
    <Tooltip
      content={label}
      disableHoverableContent
    >
      <button
        type="button"
        className={
          danger
            ? "cm-md-table-toolbar__btn cm-md-table-toolbar__btn--danger"
            : "cm-md-table-toolbar__btn"
        }
        aria-label={label}
        disabled={disabled}
        data-active={active ? "true" : undefined}
        onMouseDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (disabled) return;
          onAction();
        }}
      >
        <TableToolbarSvgIcon paths={paths} />
      </button>
    </Tooltip>
  );
}

function createModeExtensions(mode: "edit" | "source") {
  if (mode === "edit") {
    return [
      livePreviewTheme,
      liveSyntaxHighlighting,
      createLivePreviewExtension(),
      createLinkCleanupExtension(),
    ];
  }
  return [sourceModeTheme, sourceSyntaxHighlighting, createSourceMathHighlightExtension()];
}

interface HoveredCodeBlockState {
  openLineFrom: number;
  top: number;
  right: number;
  language: string;
  wrapped: boolean;
}

export const CodeMirrorMarkdownEditor = memo(
  forwardRef<CodeMirrorMarkdownHandle, CodeMirrorMarkdownEditorProps>(
    function CodeMirrorMarkdownEditor(
      {
        initialValue,
        mode,
        hidden = false,
        readOnly = false,
        placeholder = "",
        showLineNumbers = false,
        shortcuts,
        onLimitExceeded,
        onChange,
        onSelectionChange,
        onBlur,
        onBeforeUnmount,
        onCompositionEnd,
        onModifierLinkClick,
        onModifierFootnoteClick,
        className,
      },
      ref,
    ) {
      const { t } = useTranslation();
      const containerRef = useRef<HTMLDivElement>(null);
      const viewRef = useRef<EditorView | null>(null);
      const compartmentsRef = useRef<{
        mode: Compartment;
        editable: Compartment;
        placeholder: Compartment;
        lineNumbers: Compartment;
      } | null>(null);
      const isSelectOpenRef = useRef(false);
      const copyTimerRef = useRef<number | null>(null);
      const pendingScrollRafRef = useRef<number | null>(null);
      const isComposingPendingEndRef = useRef(false);
      const compositionFlushRafRef = useRef<number | null>(null);
      const [hoveredCodeBlock, setHoveredCodeBlock] = useState<HoveredCodeBlockState | null>(null);
      const [activeTableToolbar, setActiveTableToolbar] = useState<ActiveTableToolbarState | null>(
        null,
      );
      const [copiedBlockFrom, setCopiedBlockFrom] = useState<number | null>(null);

      const initialValueRef = useRef(initialValue);
      const initialModeRef = useRef(mode);
      const initialReadOnlyRef = useRef(readOnly);
      const initialPlaceholderRef = useRef(placeholder);
      const initialShowLineNumbersRef = useRef(showLineNumbers);
      const modeRef = useRef(mode);

      const callbacksRef = useRef({
        t,
        shortcuts,
        onLimitExceeded,
        onChange,
        onSelectionChange,
        onBlur,
        onBeforeUnmount,
        onCompositionEnd,
        onModifierLinkClick,
        onModifierFootnoteClick,
      });
      callbacksRef.current = {
        t,
        shortcuts,
        onLimitExceeded,
        onChange,
        onSelectionChange,
        onBlur,
        onBeforeUnmount,
        onCompositionEnd,
        onModifierLinkClick,
        onModifierFootnoteClick,
      };
      modeRef.current = mode;

      useEffect(() => {
        const parent = containerRef.current;
        if (!parent) return;

        const modeCompartment = new Compartment();
        const editableCompartment = new Compartment();
        const placeholderCompartment = new Compartment();
        const lineNumbersCompartment = new Compartment();
        compartmentsRef.current = {
          mode: modeCompartment,
          editable: editableCompartment,
          placeholder: placeholderCompartment,
          lineNumbers: lineNumbersCompartment,
        };

        const emitSelection = (state: EditorState) => {
          const { from, to } = state.selection.main;
          callbacksRef.current.onSelectionChange?.({
            from,
            to,
            canUndo: undoDepth(state) > 0,
            canRedo: redoDepth(state) > 0,
          });
        };

        const view = new EditorView({
          parent,
          state: EditorState.create({
            doc: initialValueRef.current,
            extensions: [
              baseEditorTheme,
              EditorView.lineWrapping,
              history(),
              markdown({
                base: markdownLanguage,
                codeLanguages: languages,
              }),
              searchHighlightField,
              createContentLimitExtension((content) =>
                callbacksRef.current.onLimitExceeded?.(content),
              ),
              createSmartMarkdownKeymap({
                onFind: () => callbacksRef.current.shortcuts?.onFind?.(),
                onReplace: () => callbacksRef.current.shortcuts?.onReplace?.(),
                onSave: () => callbacksRef.current.shortcuts?.onSave?.(),
              }),
              keymap.of([...defaultKeymap, ...historyKeymap]),
              modeCompartment.of(createModeExtensions(initialModeRef.current)),
              editableCompartment.of([
                EditorView.editable.of(!initialReadOnlyRef.current),
                EditorState.readOnly.of(initialReadOnlyRef.current),
              ]),
              placeholderCompartment.of(
                initialPlaceholderRef.current ? cmPlaceholder(initialPlaceholderRef.current) : [],
              ),
              lineNumbersCompartment.of(
                initialShowLineNumbersRef.current
                  ? [gutters({ fixed: false }), lineNumbers(), highlightActiveLineGutter()]
                  : [],
              ),
              EditorView.updateListener.of((update) => {
                if (update.docChanged) {
                  // Keep hovered code-block toolbar pinned to the same block across edits or close it.
                  setHoveredCodeBlock((prev) => {
                    if (!prev) return prev;
                    const mapped = update.changes.mapPos(prev.openLineFrom, 1);
                    const cb = findClosedFencedCodeContainingPos(update.state, mapped);
                    if (!cb || cb.openLineFrom !== mapped) {
                      isSelectOpenRef.current = false;
                      return null;
                    }
                    const wrapped = isCodeBlockWrapped(update.state, cb.openLineFrom);
                    if (
                      prev.openLineFrom === cb.openLineFrom &&
                      prev.language === cb.language &&
                      prev.wrapped === wrapped
                    ) {
                      return prev;
                    }
                    return {
                      ...prev,
                      openLineFrom: cb.openLineFrom,
                      language: cb.language,
                      wrapped,
                    };
                  });
                  const isRemote = update.transactions.some((tr) =>
                    tr.annotation(remoteSyncAnnotation),
                  );
                  if (!isRemote) {
                    callbacksRef.current.onChange?.({
                      isComposing: update.view.composing || isComposingPendingEndRef.current,
                      charCount: update.state.doc.length,
                      lineCount: update.state.doc.lines,
                    });
                  }
                }
                if (update.selectionSet || update.docChanged) {
                  emitSelection(update.state);
                }
              }),
              EditorView.domEventHandlers({
                blur() {
                  callbacksRef.current.onBlur?.();
                  return false;
                },
                compositionend(_event, editorView) {
                  isComposingPendingEndRef.current = true;
                  const runFlush = () => {
                    compositionFlushRafRef.current = null;
                    isComposingPendingEndRef.current = false;
                    if (viewRef.current !== editorView) return;
                    // If a new composition started before this deferred flush ran, let the new one flush.
                    if (editorView.compositionStarted) return;
                    callbacksRef.current.onCompositionEnd?.(editorView.state.doc.toString());
                  };
                  // Desktop CM6 flushes pending composition records in microtask 1;
                  // Android Chrome defers via requestAnimationFrame (`flushSoon`).
                  const isAndroidChrome =
                    typeof navigator !== "undefined" &&
                    /Android/i.test(navigator.userAgent) &&
                    /Chrome/i.test(navigator.userAgent);
                  if (isAndroidChrome) {
                    if (compositionFlushRafRef.current !== null) {
                      window.cancelAnimationFrame(compositionFlushRafRef.current);
                    }
                    compositionFlushRafRef.current = window.requestAnimationFrame(() => {
                      compositionFlushRafRef.current = window.requestAnimationFrame(runFlush);
                    });
                  } else {
                    void Promise.resolve().then(() => {
                      void Promise.resolve().then(runFlush);
                    });
                  }
                  return false;
                },
                click(event) {
                  if (modeRef.current !== "edit") return false;
                  const isModifierClick = event.metaKey || event.ctrlKey;
                  if (!isModifierClick) return false;
                  const target = event.target;
                  if (!(target instanceof Element)) return false;

                  const fnRef = target.closest<HTMLElement>(
                    ".markdown-footnote-ref[data-footnote-ref]",
                  );
                  if (fnRef) {
                    const label = fnRef.getAttribute("data-footnote-ref");
                    if (label) {
                      event.preventDefault();
                      callbacksRef.current.onModifierFootnoteClick?.(label, event);
                      return true;
                    }
                  }

                  const linkEl = target.closest<HTMLElement>(".cm-md-link[data-md-href]");
                  if (linkEl) {
                    const href = linkEl.getAttribute("data-md-href");
                    if (href) {
                      event.preventDefault();
                      callbacksRef.current.onModifierLinkClick?.(href, event);
                      return true;
                    }
                  }
                  return false;
                },
              }),
            ],
          }),
        });

        viewRef.current = view;
        const unsubscribeTableToolbar = subscribeActiveTableToolbar(view, setActiveTableToolbar);
        const unsubscribeTableCellSelection = subscribeActiveTableCellSelection(view, () => {
          if (viewRef.current === view) {
            emitSelection(view.state);
          }
        });
        const unsubscribeDraftRecovery = subscribeTableDraftRecovery(view, (draft) => {
          const translate = callbacksRef.current.t;
          toast.warning(translate("editor.cellDraftRecoveredHint"), {
            duration: 10000,
            action: {
              label: translate("editor.copyDraft"),
              onClick: () => {
                void writeClipboardText(draft).then((copied) => {
                  if (!copied) toast.error(translate("editor.copyFailed"));
                });
              },
            },
          });
        });
        const unsubscribeTableLinkClick = subscribeTableModifierLinkClick(view, (href, event) => {
          callbacksRef.current.onModifierLinkClick?.(href, event);
        });
        emitSelection(view.state);

        const handleFontsLoaded = () => {
          view.requestMeasure();
        };
        const fontSet = typeof document !== "undefined" ? document.fonts : undefined;
        fontSet?.addEventListener("loadingdone", handleFontsLoaded);

        return () => {
          unsubscribeTableToolbar();
          unsubscribeTableCellSelection();
          unsubscribeDraftRecovery();
          unsubscribeTableLinkClick();
          fontSet?.removeEventListener("loadingdone", handleFontsLoaded);
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
            copyTimerRef.current = null;
          }
          if (pendingScrollRafRef.current !== null) {
            window.cancelAnimationFrame(pendingScrollRafRef.current);
            pendingScrollRafRef.current = null;
          }
          if (compositionFlushRafRef.current !== null) {
            window.cancelAnimationFrame(compositionFlushRafRef.current);
            compositionFlushRafRef.current = null;
          }
          isComposingPendingEndRef.current = false;
          view.destroy();
          viewRef.current = null;
          compartmentsRef.current = null;
        };
      }, []);

      // Flush latest buffer during layout cleanup, strictly before parent passive cleanups run.
      useLayoutEffect(() => {
        return () => {
          const view = viewRef.current;
          if (view) {
            const pendingCell = resolveActiveTableCellPendingDoc(view);
            callbacksRef.current.onBeforeUnmount?.(
              pendingCell?.text ?? view.state.doc.toString(),
              Boolean(pendingCell?.hadComposition) ||
                isComposingPendingEndRef.current ||
                view.compositionStarted,
            );
          }
        };
      }, []);

      const prevHiddenRef = useRef(hidden);
      useEffect(() => {
        if (hidden) {
          isSelectOpenRef.current = false;
          setHoveredCodeBlock(null);
          setActiveTableToolbar(null);
        }
        const wasHidden = prevHiddenRef.current;
        prevHiddenRef.current = hidden;
        if (wasHidden && !hidden) {
          const frameId = window.requestAnimationFrame(() => {
            viewRef.current?.requestMeasure();
          });
          return () => window.cancelAnimationFrame(frameId);
        }
        return undefined;
      }, [hidden]);

      useEffect(() => {
        if (mode !== "edit") {
          isSelectOpenRef.current = false;
          setHoveredCodeBlock(null);
          setActiveTableToolbar(null);
        }
        const view = viewRef.current;
        const comps = compartmentsRef.current;
        if (!view || !comps) return;
        view.dispatch({
          effects: comps.mode.reconfigure(createModeExtensions(mode)),
        });
      }, [mode]);

      useEffect(() => {
        const view = viewRef.current;
        const comps = compartmentsRef.current;
        if (!view || !comps) return;
        view.dispatch({
          effects: comps.editable.reconfigure([
            EditorView.editable.of(!readOnly),
            EditorState.readOnly.of(readOnly),
          ]),
        });
        syncActiveTableReadOnly(view);
      }, [readOnly]);

      useEffect(() => {
        const view = viewRef.current;
        const comps = compartmentsRef.current;
        if (!view || !comps) return;
        view.dispatch({
          effects: comps.placeholder.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
        });
      }, [placeholder]);

      useEffect(() => {
        const view = viewRef.current;
        const comps = compartmentsRef.current;
        if (!view || !comps) return;
        view.dispatch({
          effects: comps.lineNumbers.reconfigure(
            showLineNumbers
              ? [gutters({ fixed: false }), lineNumbers(), highlightActiveLineGutter()]
              : [],
          ),
        });
      }, [showLineNumbers]);

      useImperativeHandle(
        ref,
        () => ({
          getView: () => viewRef.current,
          getValue: () => viewRef.current?.state.doc.toString() ?? "",
          setValue: (nextText, options) => {
            const view = viewRef.current;
            if (!view) return;
            const current = view.state.doc.toString();
            if (current === nextText) return;
            const diff = computeMinimalDiff(current, nextText);
            if (!diff) return;
            const annotations = [];
            if (options?.remote !== false) annotations.push(remoteSyncAnnotation.of(true));
            if (options?.addToHistory === false)
              annotations.push(Transaction.addToHistory.of(false));
            view.dispatch({
              changes: diff,
              annotations,
            });
          },
          applyMinimalRemoteText: (nextText) => {
            const view = viewRef.current;
            if (!view) return;
            const current = view.state.doc.toString();
            if (current === nextText) return;
            const diff = computeMinimalDiff(current, nextText);
            if (!diff) return;
            view.dispatch({
              changes: diff,
              annotations: [remoteSyncAnnotation.of(true), Transaction.addToHistory.of(false)],
            });
          },
          applyEdit: (transform, options) => {
            const view = viewRef.current;
            if (!view || view.state.readOnly) return;
            if (modeRef.current === "edit" && getActiveTableCellEditorView(view)) {
              if (options?.allowTableCell) {
                applySourceEditToActiveTableCell(view, transform);
              }
              return;
            }
            const current = view.state.doc.toString();
            const { from, to } = view.state.selection.main;
            const result = transform(current, from, to);
            const diff = computeMinimalDiff(current, result.text);
            view.dispatch({
              ...(diff ? { changes: diff } : {}),
              selection: { anchor: result.selectionStart, head: result.selectionEnd },
              scrollIntoView: true,
              userEvent: "input",
            });
            view.focus();
          },
          replaceRange: (from, to, insert, userEvent = "input") => {
            const view = viewRef.current;
            if (!view || view.state.readOnly) return;
            const normalizedInsert = insert.replace(/\r\n?/g, "\n");
            const len = view.state.doc.length;
            const clampedFrom = Math.max(0, Math.min(from, len));
            const clampedTo = Math.max(clampedFrom, Math.min(to, len));
            view.dispatch({
              changes: { from: clampedFrom, to: clampedTo, insert: normalizedInsert },
              selection: { anchor: clampedFrom + normalizedInsert.length },
              scrollIntoView: true,
              userEvent,
            });
          },
          replaceRanges: (edits) => {
            const view = viewRef.current;
            if (!view || view.state.readOnly || edits.length === 0) return;
            const len = view.state.doc.length;
            const changes = edits.map((edit) => {
              const from = Math.max(0, Math.min(edit.from, len));
              const to = Math.max(from, Math.min(edit.to, len));
              return { from, to, insert: edit.insert };
            });
            view.dispatch({
              changes,
              userEvent: "input",
            });
          },
          getSelection: () => {
            const view = viewRef.current;
            if (!view) return { from: 0, to: 0 };
            const { from, to } = view.state.selection.main;
            return { from, to };
          },
          setSelection: (from, to = from) => {
            const view = viewRef.current;
            if (!view) return;
            const len = view.state.doc.length;
            view.dispatch({
              selection: {
                anchor: Math.max(0, Math.min(from, len)),
                head: Math.max(0, Math.min(to, len)),
              },
              scrollIntoView: true,
            });
          },
          undo: () => {
            const view = viewRef.current;
            if (!view || view.state.readOnly) return;
            undo(view);
            view.focus();
          },
          redo: () => {
            const view = viewRef.current;
            if (!view || view.state.readOnly) return;
            redo(view);
            view.focus();
          },
          canUndo: () => (viewRef.current ? undoDepth(viewRef.current.state) > 0 : false),
          canRedo: () => (viewRef.current ? redoDepth(viewRef.current.state) > 0 : false),
          focus: () => {
            viewRef.current?.focus();
          },
          blur: () => {
            viewRef.current?.contentDOM.blur();
          },
          scrollToLine: (line, scrollContainer) => {
            const view = viewRef.current;
            if (!view || !scrollContainer || scrollContainer.clientHeight <= 0) return false;
            if (pendingScrollRafRef.current !== null) {
              window.cancelAnimationFrame(pendingScrollRafRef.current);
              pendingScrollRafRef.current = null;
            }
            const lineNum = Math.max(1, Math.min(line, view.state.doc.lines));
            const targetLine = view.state.doc.line(lineNum);
            const containerRect = scrollContainer.getBoundingClientRect();
            const coords = view.coordsAtPos(targetLine.from);
            const maxScrollTop = Math.max(
              0,
              scrollContainer.scrollHeight - scrollContainer.clientHeight,
            );
            if (coords) {
              const topInScroll = coords.top - containerRect.top + scrollContainer.scrollTop;
              const lineHeight = Math.max(1, coords.bottom - coords.top);
              const targetTop = Math.max(
                0,
                topInScroll - (scrollContainer.clientHeight - lineHeight) / 2,
              );
              scrollContainer.scrollTop = Math.min(targetTop, maxScrollTop);
              return true;
            }
            // Fallback to HeightMap coordinates when target is outside the rendered viewport.
            const block = view.lineBlockAt(targetLine.from);
            const topInScroll =
              block.top + view.documentTop - containerRect.top + scrollContainer.scrollTop;
            const lineHeight = Math.max(1, block.height);
            const targetTop = Math.max(
              0,
              topInScroll - (scrollContainer.clientHeight - lineHeight) / 2,
            );
            scrollContainer.scrollTop = Math.min(targetTop, maxScrollTop);
            const inViewport =
              targetLine.from >= view.viewport.from && targetLine.from <= view.viewport.to;
            if (inViewport) return true;
            view.requestMeasure();
            return false;
          },
          scrollToOffset: (offset, scrollContainer) => {
            const view = viewRef.current;
            if (!view || !scrollContainer || scrollContainer.clientHeight <= 0) return false;
            if (pendingScrollRafRef.current !== null) {
              window.cancelAnimationFrame(pendingScrollRafRef.current);
              pendingScrollRafRef.current = null;
            }
            const startDoc = view.state.doc;
            const clamped = Math.max(0, Math.min(offset, startDoc.length));
            const containerRect = scrollContainer.getBoundingClientRect();
            const maxScrollTop = Math.max(
              0,
              scrollContainer.scrollHeight - scrollContainer.clientHeight,
            );
            const coords = view.coordsAtPos(clamped);
            if (coords) {
              const topInScroll = coords.top - containerRect.top + scrollContainer.scrollTop;
              const lineHeight = Math.max(1, coords.bottom - coords.top);
              const targetTop = Math.max(
                0,
                topInScroll - (scrollContainer.clientHeight - lineHeight) / 2,
              );
              scrollContainer.scrollTo({
                top: Math.min(targetTop, maxScrollTop),
                behavior: "smooth",
              });
              return true;
            }
            // Jump via HeightMap so CM6 renders the distant match, then refine with exact coordinates.
            const block = view.lineBlockAt(clamped);
            const topInScroll =
              block.top + view.documentTop - containerRect.top + scrollContainer.scrollTop;
            const lineHeight = Math.max(1, block.height);
            const targetTop = Math.max(
              0,
              topInScroll - (scrollContainer.clientHeight - lineHeight) / 2,
            );
            scrollContainer.scrollTop = Math.min(targetTop, maxScrollTop);
            view.requestMeasure();
            pendingScrollRafRef.current = window.requestAnimationFrame(() => {
              pendingScrollRafRef.current = null;
              if (viewRef.current !== view || !scrollContainer.isConnected) return;
              if (view.state.doc !== startDoc) return;
              const safePos = Math.max(0, Math.min(clamped, view.state.doc.length));
              const refined = view.coordsAtPos(safePos);
              if (!refined) return;
              const nextRect = scrollContainer.getBoundingClientRect();
              const nextTopInScroll = refined.top - nextRect.top + scrollContainer.scrollTop;
              const nextLineHeight = Math.max(1, refined.bottom - refined.top);
              const nextTargetTop = Math.max(
                0,
                nextTopInScroll - (scrollContainer.clientHeight - nextLineHeight) / 2,
              );
              const nextMaxScrollTop = Math.max(
                0,
                scrollContainer.scrollHeight - scrollContainer.clientHeight,
              );
              scrollContainer.scrollTop = Math.min(nextTargetTop, nextMaxScrollTop);
            });
            return true;
          },
          setSearchHighlight: (matches, currentIndex) => {
            const view = viewRef.current;
            if (!view) return;
            view.dispatch({
              effects: setSearchHighlightEffect.of({ matches, currentIndex }),
            });
          },
        }),
        [],
      );

      const handleContainerMouseMove = useCallback(
        (event: React.MouseEvent<HTMLDivElement>) => {
          if (mode !== "edit" || isSelectOpenRef.current) return;
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (target.closest(".cm-md-codeblock-floating-toolbar")) return;

          const container = containerRef.current;
          const view = viewRef.current;
          if (!container || !view) return;

          const codeEl = target.closest<HTMLElement>(
            ".cm-md-codeblock-header, .cm-md-codeblock-line, .cm-md-codeblock-footer",
          );
          if (!codeEl || !container.contains(codeEl)) {
            setHoveredCodeBlock((prev) => (prev ? null : prev));
            return;
          }

          let cb = null;
          try {
            const pos = view.posAtDOM(codeEl);
            cb =
              findClosedFencedCodeContainingPos(view.state, pos) ??
              findClosedFencedCodeContainingPos(view.state, Math.max(0, pos - 1));
          } catch {
            return;
          }
          if (!cb) {
            setHoveredCodeBlock((prev) => (prev ? null : prev));
            return;
          }

          let headerEl: Element | null = codeEl.closest(".cm-md-codeblock-footer-wrap") ?? codeEl;
          while (headerEl && !headerEl.classList.contains("cm-md-codeblock-header")) {
            headerEl = headerEl.previousElementSibling;
          }
          if (!(headerEl instanceof HTMLElement)) {
            setHoveredCodeBlock((prev) => (prev ? null : prev));
            return;
          }

          const containerRect = container.getBoundingClientRect();
          const headerRect = headerEl.getBoundingClientRect();
          const top = Math.round(headerRect.top - containerRect.top + 8);
          const right = Math.round(Math.max(8, containerRect.right - headerRect.right + 8));
          const wrapped = isCodeBlockWrapped(view.state, cb.openLineFrom);

          setHoveredCodeBlock((prev) => {
            if (
              prev &&
              prev.openLineFrom === cb.openLineFrom &&
              prev.top === top &&
              prev.right === right &&
              prev.language === cb.language &&
              prev.wrapped === wrapped
            ) {
              return prev;
            }
            return { openLineFrom: cb.openLineFrom, top, right, language: cb.language, wrapped };
          });
        },
        [mode],
      );

      const handleContainerMouseLeave = useCallback(() => {
        if (!isSelectOpenRef.current) {
          setHoveredCodeBlock(null);
        }
      }, []);

      const resolvedCodeBlockLang = useMemo(
        () => resolveSelectLanguageValue(hoveredCodeBlock?.language ?? ""),
        [hoveredCodeBlock?.language],
      );

      const codeBlockLanguageOptions = useMemo<SelectOption[]>(() => {
        const base = CODE_BLOCK_LANGUAGES.map((opt) => {
          const value = opt.value || PLAIN_TEXT_LANG_VALUE;
          return {
            value,
            label: opt.value ? opt.label : t("editor.codeBlockControls.plainText"),
            prefix: renderCodeBlockLanguageIcon(value),
          };
        });
        if (resolvedCodeBlockLang.custom) {
          base.push({
            value: resolvedCodeBlockLang.value,
            label: resolvedCodeBlockLang.value,
            prefix: renderCodeBlockLanguageIcon(resolvedCodeBlockLang.value),
          });
        }
        return base;
      }, [resolvedCodeBlockLang, t]);

      const handleCodeBlockLanguageChange = useCallback(
        (nextValue: string) => {
          const view = viewRef.current;
          if (!view || view.state.readOnly || !hoveredCodeBlock) return;
          const cb = findClosedFencedCodeContainingPos(view.state, hoveredCodeBlock.openLineFrom);
          if (!cb || cb.openLineFrom !== hoveredCodeBlock.openLineFrom) return;
          const lang = nextValue === PLAIN_TEXT_LANG_VALUE ? "" : nextValue;
          const nextOpenLine = `${cb.prefix}${cb.fence}${lang}`;
          view.dispatch({
            changes: { from: cb.openLineFrom, to: cb.openLineTo, insert: nextOpenLine },
            annotations: codeBlockInternalAnnotation.of(true),
            userEvent: "input",
          });
          setHoveredCodeBlock((prev) => (prev ? { ...prev, language: lang } : prev));
          view.focus();
        },
        [hoveredCodeBlock],
      );

      const handleCodeBlockToggleWrap = useCallback(() => {
        const view = viewRef.current;
        if (!view || !hoveredCodeBlock) return;
        const cb = findClosedFencedCodeContainingPos(view.state, hoveredCodeBlock.openLineFrom);
        if (!cb || cb.openLineFrom !== hoveredCodeBlock.openLineFrom) return;
        view.dispatch({
          effects: toggleCodeBlockWrapEffect.of(cb.openLineFrom),
        });
        view.requestMeasure();
        setHoveredCodeBlock((prev) => (prev ? { ...prev, wrapped: !prev.wrapped } : prev));
      }, [hoveredCodeBlock]);

      const handleCodeBlockCopy = useCallback(() => {
        const view = viewRef.current;
        if (!view || !hoveredCodeBlock) return;
        const cb = findClosedFencedCodeContainingPos(view.state, hoveredCodeBlock.openLineFrom);
        if (!cb || cb.openLineFrom !== hoveredCodeBlock.openLineFrom) return;
        let bodyText = "";
        if (cb.hasBody) {
          const firstLine = view.state.doc.line(cb.firstBodyLine);
          const lastLine = view.state.doc.line(cb.lastBodyLine);
          const rawBody = view.state.doc.sliceString(firstLine.from, lastLine.to);
          bodyText = cb.prefix
            ? rawBody
                .split("\n")
                .map((line) => (line.startsWith(cb.prefix) ? line.slice(cb.prefix.length) : line))
                .join("\n")
            : rawBody;
        }
        void writeClipboardText(bodyText).then((copied) => {
          if (!copied) {
            toast.error(t("editor.copyFailed"));
            return;
          }
          setCopiedBlockFrom(cb.openLineFrom);
          if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = null;
            setCopiedBlockFrom(null);
          }, 1500);
        });
      }, [hoveredCodeBlock, t]);

      const rootClassName = [
        "cm-markdown-editor",
        mode === "edit" ? "cm-markdown-live" : "cm-markdown-source",
        showLineNumbers ? "cm-markdown-editor--line-numbers" : "",
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ");

      const isHoveredBlockCopied =
        hoveredCodeBlock !== null && copiedBlockFrom === hoveredCodeBlock.openLineFrom;

      return (
        <div
          ref={containerRef}
          className={rootClassName}
          style={hidden ? { display: "none" } : undefined}
          onMouseMove={handleContainerMouseMove}
          onMouseLeave={handleContainerMouseLeave}
        >
          {mode === "edit" && activeTableToolbar && !readOnly && (
            <div
              className="cm-md-table-toolbar"
              role="toolbar"
              style={{ top: activeTableToolbar.top, right: activeTableToolbar.right }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <TableToolbarButton
                label={t("editor.table.insertRowAbove")}
                paths={["M4 18h16", "M4 13h16", "M12 4v6", "M9 7l3-3 3 3"]}
                onAction={activeTableToolbar.actions.insertRowAbove}
              />
              <TableToolbarButton
                label={t("editor.table.insertRowBelow")}
                paths={["M4 6h16", "M4 11h16", "M12 14v6", "M9 17l3 3 3-3"]}
                onAction={activeTableToolbar.actions.insertRowBelow}
              />
              <TableToolbarButton
                label={t("editor.table.insertColLeft")}
                paths={["M18 4v16", "M13 4v16", "M4 12h6", "M7 9l-3 3 3 3"]}
                onAction={activeTableToolbar.actions.insertColLeft}
              />
              <TableToolbarButton
                label={t("editor.table.insertColRight")}
                paths={["M6 4v16", "M11 4v16", "M14 12h6", "M17 9l3 3-3 3"]}
                onAction={activeTableToolbar.actions.insertColRight}
              />
              <span
                className="cm-md-table-toolbar__sep"
                aria-hidden="true"
              />
              <TableToolbarButton
                label={t("editor.table.alignLeft")}
                paths={["M3 6h18", "M3 12h12", "M3 18h15"]}
                active={activeTableToolbar.alignment === "left"}
                onAction={activeTableToolbar.actions.alignLeft}
              />
              <TableToolbarButton
                label={t("editor.table.alignCenter")}
                paths={["M3 6h18", "M6 12h12", "M4 18h16"]}
                active={activeTableToolbar.alignment === "center"}
                onAction={activeTableToolbar.actions.alignCenter}
              />
              <TableToolbarButton
                label={t("editor.table.alignRight")}
                paths={["M3 6h18", "M9 12h12", "M6 18h15"]}
                active={activeTableToolbar.alignment === "right"}
                onAction={activeTableToolbar.actions.alignRight}
              />
              <span
                className="cm-md-table-toolbar__sep"
                aria-hidden="true"
              />
              <TableToolbarButton
                label={t("editor.table.deleteRow")}
                paths={["M3 12h18", "M8 7l8 10", "M16 7l-8 10"]}
                disabled={activeTableToolbar.isHeader}
                danger
                onAction={activeTableToolbar.actions.deleteRow}
              />
              <TableToolbarButton
                label={t("editor.table.deleteCol")}
                paths={["M12 3v18", "M7 8l10 8", "M17 8l-10 8"]}
                disabled={!activeTableToolbar.canDeleteCol}
                danger
                onAction={activeTableToolbar.actions.deleteCol}
              />
            </div>
          )}
          {mode === "edit" && hoveredCodeBlock && (
            <div
              className="cm-md-codeblock-floating-toolbar"
              style={{ top: hoveredCodeBlock.top, right: hoveredCodeBlock.right }}
              onMouseDown={(event) => event.stopPropagation()}
            >
              <LabeledSelect
                size="1"
                value={resolvedCodeBlockLang.value}
                options={codeBlockLanguageOptions}
                onChange={handleCodeBlockLanguageChange}
                disabled={readOnly}
                triggerClassName="cm-md-codeblock-select-trigger"
                contentClassName="cm-md-codeblock-select-content"
                triggerAriaLabel={t("editor.codeBlockControls.selectLanguage")}
                onOpenChange={(open) => {
                  isSelectOpenRef.current = open;
                }}
                onContentCloseAutoFocus={(event) => {
                  event.preventDefault();
                  viewRef.current?.focus();
                }}
              />
              <button
                type="button"
                className="cm-md-codeblock-btn"
                data-active={hoveredCodeBlock.wrapped ? "true" : undefined}
                title={t("editor.codeBlockControls.toggleWrap")}
                aria-label={t("editor.codeBlockControls.toggleWrap")}
                aria-pressed={hoveredCodeBlock.wrapped}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={handleCodeBlockToggleWrap}
              >
                <WrapText
                  size={14}
                  aria-hidden="true"
                />
              </button>
              <button
                type="button"
                className="cm-md-codeblock-btn"
                data-copied={isHoveredBlockCopied ? "true" : undefined}
                title={
                  isHoveredBlockCopied
                    ? t("editor.codeBlockControls.copied")
                    : t("editor.codeBlockControls.copy")
                }
                aria-label={
                  isHoveredBlockCopied
                    ? t("editor.codeBlockControls.copied")
                    : t("editor.codeBlockControls.copy")
                }
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={handleCodeBlockCopy}
              >
                {isHoveredBlockCopied ? (
                  <Check
                    size={14}
                    aria-hidden="true"
                  />
                ) : (
                  <Copy
                    size={14}
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>
          )}
        </div>
      );
    },
  ),
);
