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
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";

import type { SourceTextEditResult } from "../markdown-source-commands";
import type { SearchMatchRange } from "../search-and-replace";
import { createContentLimitExtension, remoteSyncAnnotation } from "./content-limit";
import { createLinkCleanupExtension } from "./link-cleanup";
import { createLivePreviewExtension } from "./live-preview";
import { searchHighlightField, setSearchHighlightEffect } from "./search-extension";
import { createSmartMarkdownKeymap, type SmartMarkdownCallbacks } from "./smart-editing";
import {
  baseEditorTheme,
  livePreviewTheme,
  liveSyntaxHighlighting,
  sourceModeTheme,
  sourceSyntaxHighlighting,
} from "./theme";

import "./markdown-cm.css";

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
  ) => void;
  replaceRange: (from: number, to: number, insert: string) => void;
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
  onChange?: (value: string, isComposing: boolean) => void;
  onSelectionChange?: (snapshot: CodeMirrorSelectionSnapshot) => void;
  onBlur?: () => void;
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

function createModeExtensions(mode: "edit" | "source") {
  if (mode === "edit") {
    return [
      livePreviewTheme,
      liveSyntaxHighlighting,
      createLivePreviewExtension(),
      createLinkCleanupExtension(),
    ];
  }
  return [sourceModeTheme, sourceSyntaxHighlighting];
}

export const CodeMirrorMarkdownEditor = forwardRef<
  CodeMirrorMarkdownHandle,
  CodeMirrorMarkdownEditorProps
>(function CodeMirrorMarkdownEditor(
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
    onCompositionEnd,
    onModifierLinkClick,
    onModifierFootnoteClick,
    className,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentsRef = useRef<{
    mode: Compartment;
    editable: Compartment;
    placeholder: Compartment;
    lineNumbers: Compartment;
  } | null>(null);

  const initialValueRef = useRef(initialValue);
  const initialModeRef = useRef(mode);
  const initialReadOnlyRef = useRef(readOnly);
  const initialPlaceholderRef = useRef(placeholder);
  const initialShowLineNumbersRef = useRef(showLineNumbers);
  const modeRef = useRef(mode);

  const callbacksRef = useRef({
    shortcuts,
    onLimitExceeded,
    onChange,
    onSelectionChange,
    onBlur,
    onCompositionEnd,
    onModifierLinkClick,
    onModifierFootnoteClick,
  });
  callbacksRef.current = {
    shortcuts,
    onLimitExceeded,
    onChange,
    onSelectionChange,
    onBlur,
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
          createContentLimitExtension((content) => callbacksRef.current.onLimitExceeded?.(content)),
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
            initialShowLineNumbersRef.current ? [gutters({ fixed: false }), lineNumbers()] : [],
          ),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const isRemote = update.transactions.some((tr) =>
                tr.annotation(remoteSyncAnnotation),
              );
              if (!isRemote) {
                callbacksRef.current.onChange?.(update.state.doc.toString(), update.view.composing);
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
              callbacksRef.current.onCompositionEnd?.(editorView.state.doc.toString());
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
    emitSelection(view.state);

    const handleFontsLoaded = () => {
      view.requestMeasure();
    };
    const fontSet = typeof document !== "undefined" ? document.fonts : undefined;
    fontSet?.addEventListener("loadingdone", handleFontsLoaded);

    return () => {
      fontSet?.removeEventListener("loadingdone", handleFontsLoaded);
      view.destroy();
      viewRef.current = null;
      compartmentsRef.current = null;
    };
  }, []);

  const prevHiddenRef = useRef(hidden);
  useEffect(() => {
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
        showLineNumbers ? [gutters({ fixed: false }), lineNumbers()] : [],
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
        if (options?.addToHistory === false) annotations.push(Transaction.addToHistory.of(false));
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
      applyEdit: (transform) => {
        const view = viewRef.current;
        if (!view || view.state.readOnly) return;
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
      replaceRange: (from, to, insert) => {
        const view = viewRef.current;
        if (!view || view.state.readOnly) return;
        const len = view.state.doc.length;
        const clampedFrom = Math.max(0, Math.min(from, len));
        const clampedTo = Math.max(clampedFrom, Math.min(to, len));
        view.dispatch({
          changes: { from: clampedFrom, to: clampedTo, insert },
          selection: { anchor: clampedFrom + insert.length },
          scrollIntoView: true,
          userEvent: "input",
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
        const lineNum = Math.max(1, Math.min(line, view.state.doc.lines));
        const targetLine = view.state.doc.line(lineNum);
        const coords = view.coordsAtPos(targetLine.from);
        if (!coords) return false;
        const containerRect = scrollContainer.getBoundingClientRect();
        const topInScroll = coords.top - containerRect.top + scrollContainer.scrollTop;
        const lineHeight = Math.max(1, coords.bottom - coords.top);
        const targetTop = Math.max(
          0,
          topInScroll - (scrollContainer.clientHeight - lineHeight) / 2,
        );
        const maxScrollTop = Math.max(
          0,
          scrollContainer.scrollHeight - scrollContainer.clientHeight,
        );
        scrollContainer.scrollTop = Math.min(targetTop, maxScrollTop);
        return true;
      },
      scrollToOffset: (offset, scrollContainer) => {
        const view = viewRef.current;
        if (!view || !scrollContainer || scrollContainer.clientHeight <= 0) return false;
        const clamped = Math.max(0, Math.min(offset, view.state.doc.length));
        const coords = view.coordsAtPos(clamped);
        if (!coords) return false;
        const containerRect = scrollContainer.getBoundingClientRect();
        const topInScroll = coords.top - containerRect.top + scrollContainer.scrollTop;
        const lineHeight = Math.max(1, coords.bottom - coords.top);
        const targetTop = Math.max(
          0,
          topInScroll - (scrollContainer.clientHeight - lineHeight) / 2,
        );
        const maxScrollTop = Math.max(
          0,
          scrollContainer.scrollHeight - scrollContainer.clientHeight,
        );
        scrollContainer.scrollTo({
          top: Math.min(targetTop, maxScrollTop),
          behavior: "smooth",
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

  const rootClassName = [
    "cm-markdown-editor",
    mode === "edit" ? "cm-markdown-live" : "cm-markdown-source",
    showLineNumbers ? "cm-markdown-editor--line-numbers" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={containerRef}
      className={rootClassName}
      style={hidden ? { display: "none" } : undefined}
    />
  );
});
