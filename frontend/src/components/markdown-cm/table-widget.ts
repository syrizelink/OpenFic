import { defaultKeymap, redo, undo } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { EditorState, StateEffect, StateField, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  type DecorationSet,
  type KeyBinding,
  type ViewUpdate,
} from "@codemirror/view";

import {
  computeTextEdits,
  textEditsToDelta,
  transformEditsThroughDelta,
  type TextEdit,
} from "../markdown-collaboration-sync";
import { findInlineMathSpansOnLine, renderLatexIntoElement } from "../markdown-math";
import {
  toggleSourceInlineWrap,
  toggleSourceLinkInline,
  type SourceTextEditResult,
} from "../markdown-source-commands";
import { appendLatexSyntaxDecorations } from "./mathblock-widget";
import {
  buildCellReplacement,
  deleteTableColumn,
  deleteTableRow,
  insertTableColumn,
  insertTableRow,
  parseMarkdownTable,
  sanitizeCellInput,
  setTableColumnAlignment,
  type ParsedTable,
  type TableAlignment,
  type TableMutationResult,
} from "./table-utils";

interface ActiveCellCoord {
  row: number;
  col: number;
}

interface PendingTableRestore {
  tableFrom: number;
  row: number;
  col: number;
  caretStart: number | null;
  caretEnd: number | null;
}

let pendingRestore: PendingTableRestore | null = null;

function cellMarkdownToEditorDoc(raw: string): string {
  return raw.replace(/<br\s*\/?>/gi, "\n");
}

function editorDocToCellMarkdown(doc: string): string {
  return doc.replace(/\r\n?/g, "\n").replace(/\n/g, "<br>");
}

export interface ActiveTableCellAnchor {
  from: number;
  to: number;
  deleted: boolean;
}

export const setActiveTableCellAnchorEffect = StateEffect.define<ActiveTableCellAnchor | null>();

export const activeTableCellAnchorField = StateField.define<ActiveTableCellAnchor | null>({
  create: () => null,
  update(prev, tr) {
    let next = prev;
    if (next && tr.docChanged) {
      let deleted = next.deleted;
      if (!deleted) {
        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          if (
            (fromA <= next!.from && toA >= next!.to && inserted.length === 0) ||
            (fromA < next!.to && toA > next!.from && (fromA < next!.from || toA > next!.to))
          ) {
            deleted = true;
          }
        });
      }
      const nextFrom = tr.changes.mapPos(next.from, -1);
      const nextTo = Math.max(nextFrom, tr.changes.mapPos(next.to, 1));
      next = { from: nextFrom, to: nextTo, deleted };
    }
    for (const effect of tr.effects) {
      if (effect.is(setActiveTableCellAnchorEffect)) {
        next = effect.value;
      }
    }
    return next;
  },
});

// Maps a caret offset from unescaped cell editor text following commit order:
// encode newlines to `<br>` first (preserving leading/trailing newlines across `trim()`),
// then trim horizontal whitespace, escape unescaped `|`, and decode `<br>` back to `\n`.
function mapCellCaretToEscapedDoc(rawDoc: string, pos: number): number {
  let start = 0;
  while (
    start < rawDoc.length &&
    rawDoc[start] !== "\n" &&
    rawDoc[start] !== "\r" &&
    /\s/.test(rawDoc[start])
  ) {
    start += 1;
  }
  let end = rawDoc.length;
  while (
    end > start &&
    rawDoc[end - 1] !== "\n" &&
    rawDoc[end - 1] !== "\r" &&
    /\s/.test(rawDoc[end - 1])
  ) {
    end -= 1;
  }
  if (start >= end) return 0;
  const clampedPos = Math.max(start, Math.min(pos, end));
  let out = 0;
  let backslashes = 0;
  for (let i = start; i < clampedPos; i += 1) {
    const ch = rawDoc[i];
    if (ch === "\r" && rawDoc[i + 1] === "\n") {
      backslashes = 0;
      continue;
    }
    if (ch === "\\") {
      backslashes += 1;
      out += 1;
      continue;
    }
    if (ch === "|" && backslashes % 2 === 0) {
      out += 2;
    } else {
      out += 1;
    }
    backslashes = 0;
  }
  return out;
}

function appendInlineMarkdownSegment(parent: HTMLElement, text: string): void {
  const pattern =
    /(<br\s*\/?>|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|<u>[\s\S]*?<\/u>|\[[^\]]+\]\([^)]+\))/gi;
  let lastIndex = 0;
  let match = pattern.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (/^<br\s*\/?>$/i.test(token)) {
      parent.appendChild(document.createElement("br"));
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const el = document.createElement("code");
      el.textContent = token.slice(1, -1);
      parent.appendChild(el);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const el = document.createElement("strong");
      appendInlineMarkdownSegment(el, token.slice(2, -2));
      parent.appendChild(el);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      const el = document.createElement("em");
      appendInlineMarkdownSegment(el, token.slice(1, -1));
      parent.appendChild(el);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      const el = document.createElement("s");
      appendInlineMarkdownSegment(el, token.slice(2, -2));
      parent.appendChild(el);
    } else if (token.toLowerCase().startsWith("<u>") && token.toLowerCase().endsWith("</u>")) {
      const el = document.createElement("u");
      appendInlineMarkdownSegment(el, token.slice(3, -4));
      parent.appendChild(el);
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const el = document.createElement("a");
        el.href = linkMatch[2];
        el.textContent = linkMatch[1];
        el.addEventListener("click", (event) => event.preventDefault());
        parent.appendChild(el);
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    } else {
      parent.appendChild(document.createTextNode(token));
    }
    lastIndex = match.index + token.length;
    match = pattern.exec(text);
  }

  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  if (!text.includes("$")) {
    appendInlineMarkdownSegment(parent, text);
    return;
  }
  const mathSpans = findInlineMathSpansOnLine(text, 0);
  if (mathSpans.length === 0) {
    appendInlineMarkdownSegment(parent, text);
    return;
  }
  let cursor = 0;
  for (const span of mathSpans) {
    if (span.from > cursor) {
      appendInlineMarkdownSegment(parent, text.slice(cursor, span.from));
    }
    const el = document.createElement("span");
    el.className = "cm-md-math-inline";
    renderLatexIntoElement(el, span.latex, false);
    parent.appendChild(el);
    cursor = span.to;
  }
  if (cursor < text.length) {
    appendInlineMarkdownSegment(parent, text.slice(cursor));
  }
}

class CellInlineMathWidget extends WidgetType {
  readonly latex: string;

  constructor(latex: string) {
    super();
    this.latex = latex;
  }

  eq(other: CellInlineMathWidget): boolean {
    return this.latex === other.latex;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-math-inline";
    renderLatexIntoElement(span, this.latex, false);
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const cellSyntaxMark = Decoration.mark({ class: "cm-md-syntax" });
const cellStrongMark = Decoration.mark({ class: "cm-md-strong" });
const cellEmphasisMark = Decoration.mark({ class: "cm-md-emphasis" });
const cellStrikeMark = Decoration.mark({ class: "cm-md-strike" });
const cellUnderlineMark = Decoration.mark({ class: "cm-md-underline" });
const cellInlineCodeMark = Decoration.mark({ class: "cm-md-inline-code" });
const cellLinkUrlMark = Decoration.mark({ class: "cm-md-syntax cm-md-link-url" });
const cellMathRawMark = Decoration.mark({ class: "cm-md-math-inline-raw" });
const cellHideMark = Decoration.replace({});

function cellSelectionTouchesRange(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

function parseCellLinkParts(raw: string, base: number) {
  if (!raw.startsWith("[")) return null;
  let depth = 1;
  let closeBracket = 1;
  while (closeBracket < raw.length && depth > 0) {
    const ch = raw.charCodeAt(closeBracket);
    if (ch === 92) {
      closeBracket += 2;
      continue;
    }
    if (ch === 91) depth += 1;
    else if (ch === 93) depth -= 1;
    if (depth > 0) closeBracket += 1;
  }
  if (depth !== 0 || closeBracket >= raw.length) return null;
  if (raw.charCodeAt(closeBracket + 1) !== 40) return null;

  let closeParen = closeBracket + 2;
  let parenDepth = 1;
  while (closeParen < raw.length && parenDepth > 0) {
    const ch = raw.charCodeAt(closeParen);
    if (ch === 92) {
      closeParen += 2;
      continue;
    }
    if (ch === 40) parenDepth += 1;
    else if (ch === 41) parenDepth -= 1;
    if (parenDepth > 0) closeParen += 1;
  }
  if (parenDepth !== 0) return null;

  const destRaw = raw.slice(closeBracket + 2, closeParen).trim();
  const hrefMatch = /^<([^>]+)>|^(\S+)/.exec(destRaw);
  const href = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? "") : destRaw;

  return {
    openBracketFrom: base,
    openBracketTo: base + 1,
    labelFrom: base + 1,
    labelTo: base + closeBracket,
    closeBracketAndOpenParenFrom: base + closeBracket,
    closeBracketAndOpenParenTo: base + closeBracket + 2,
    urlFrom: base + closeBracket + 2,
    urlTo: base + closeParen,
    closeParenFrom: base + closeParen,
    closeParenTo: base + closeParen + 1,
    href,
  };
}

function buildCellLiveDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const decos: Range<Decoration>[] = [];
  const inlineCodeRanges: Array<{ from: number; to: number }> = [];

  syntaxTree(state).iterate({
    enter(node) {
      const { name, from, to } = node;
      if (name === "StrongEmphasis") {
        const touching = cellSelectionTouchesRange(state, from, to);
        const marks = node.node.getChildren("EmphasisMark");
        const innerFrom = marks[0] ? marks[0].to : from;
        const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
        if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
          decos.push(cellStrongMark.range(innerFrom, innerTo));
        }
        for (const mark of marks) {
          if (mark.to > mark.from && doc.lineAt(mark.from).number === doc.lineAt(mark.to).number) {
            decos.push((touching ? cellSyntaxMark : cellHideMark).range(mark.from, mark.to));
          }
        }
        return undefined;
      }

      if (name === "Emphasis") {
        const touching = cellSelectionTouchesRange(state, from, to);
        const marks = node.node.getChildren("EmphasisMark");
        const innerFrom = marks[0] ? marks[0].to : from;
        const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
        if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
          decos.push(cellEmphasisMark.range(innerFrom, innerTo));
        }
        for (const mark of marks) {
          if (mark.to > mark.from && doc.lineAt(mark.from).number === doc.lineAt(mark.to).number) {
            decos.push((touching ? cellSyntaxMark : cellHideMark).range(mark.from, mark.to));
          }
        }
        return undefined;
      }

      if (name === "Strikethrough") {
        const touching = cellSelectionTouchesRange(state, from, to);
        const marks = node.node.getChildren("StrikethroughMark");
        const innerFrom = marks[0] ? marks[0].to : from;
        const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
        if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
          decos.push(cellStrikeMark.range(innerFrom, innerTo));
        }
        for (const mark of marks) {
          if (mark.to > mark.from && doc.lineAt(mark.from).number === doc.lineAt(mark.to).number) {
            decos.push((touching ? cellSyntaxMark : cellHideMark).range(mark.from, mark.to));
          }
        }
        return undefined;
      }

      if (name === "InlineCode") {
        inlineCodeRanges.push({ from, to });
        const touching = cellSelectionTouchesRange(state, from, to);
        const marks = node.node.getChildren("CodeMark");
        const innerFrom = marks[0] ? marks[0].to : from;
        const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
        if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
          decos.push(cellInlineCodeMark.range(innerFrom, innerTo));
        }
        for (const mark of marks) {
          if (mark.to > mark.from && doc.lineAt(mark.from).number === doc.lineAt(mark.to).number) {
            decos.push((touching ? cellSyntaxMark : cellHideMark).range(mark.from, mark.to));
          }
        }
        return false;
      }

      if (name === "Link") {
        if (doc.lineAt(from).number !== doc.lineAt(to).number) return undefined;
        if (from > 0 && doc.sliceString(from - 1, from) === "!") return false;
        const parts = parseCellLinkParts(doc.sliceString(from, to), from);
        if (!parts) return undefined;
        const touching = cellSelectionTouchesRange(state, from, to);
        if (parts.labelTo > parts.labelFrom) {
          decos.push(
            Decoration.mark({
              class: "cm-md-link",
              attributes: { "data-md-href": parts.href },
            }).range(parts.labelFrom, parts.labelTo),
          );
        }
        if (touching) {
          decos.push(cellSyntaxMark.range(parts.openBracketFrom, parts.openBracketTo));
          decos.push(
            cellSyntaxMark.range(
              parts.closeBracketAndOpenParenFrom,
              parts.closeBracketAndOpenParenTo,
            ),
          );
          if (parts.urlTo > parts.urlFrom) {
            decos.push(cellLinkUrlMark.range(parts.urlFrom, parts.urlTo));
          }
          decos.push(cellSyntaxMark.range(parts.closeParenFrom, parts.closeParenTo));
        } else {
          decos.push(cellHideMark.range(parts.openBracketFrom, parts.openBracketTo));
          decos.push(cellHideMark.range(parts.closeBracketAndOpenParenFrom, parts.closeParenTo));
        }
        return undefined;
      }

      return undefined;
    },
  });

  const isInsideInlineCode = (absPos: number) =>
    inlineCodeRanges.some((r) => absPos >= r.from && absPos < r.to);

  for (let ln = 1; ln <= doc.lines; ln += 1) {
    const line = doc.line(ln);
    const text = line.text;

    if (text.includes("$")) {
      const spans = findInlineMathSpansOnLine(text, line.from);
      for (const span of spans) {
        if (isInsideInlineCode(span.from)) continue;
        if (cellSelectionTouchesRange(state, span.from, span.to)) {
          decos.push(cellSyntaxMark.range(span.from, span.from + 1));
          if (span.to - 1 > span.from + 1) {
            decos.push(cellMathRawMark.range(span.from + 1, span.to - 1));
            appendLatexSyntaxDecorations(
              text.slice(span.from - line.from + 1, span.to - line.from - 1),
              span.from + 1,
              decos,
            );
          }
          decos.push(cellSyntaxMark.range(span.to - 1, span.to));
        } else {
          decos.push(
            Decoration.replace({
              widget: new CellInlineMathWidget(span.latex),
            }).range(span.from, span.to),
          );
        }
      }
    }

    if (text.includes("<u>")) {
      const underlineRegex = /<u>([^<\n]*)<\/u>/g;
      let uMatch = underlineRegex.exec(text);
      while (uMatch !== null) {
        const uFrom = line.from + uMatch.index;
        const uTo = uFrom + uMatch[0].length;
        if (!isInsideInlineCode(uFrom)) {
          const innerFrom = uFrom + 3;
          const innerTo = uTo - 4;
          const touching = cellSelectionTouchesRange(state, uFrom, uTo);
          if (innerTo > innerFrom) {
            decos.push(cellUnderlineMark.range(innerFrom, innerTo));
          }
          decos.push((touching ? cellSyntaxMark : cellHideMark).range(uFrom, innerFrom));
          decos.push((touching ? cellSyntaxMark : cellHideMark).range(innerTo, uTo));
        }
        uMatch = underlineRegex.exec(text);
      }
    }
  }

  return decos.length > 0 ? Decoration.set(decos, true) : Decoration.none;
}

function createTableCellLivePreview() {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildCellLiveDecorations(view);
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.selectionSet ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          this.decorations = buildCellLiveDecorations(update.view);
        }
      }
    },
    {
      decorations: (value) => value.decorations,
    },
  );
}

const tableCellEditorTheme = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    fontSize: "inherit",
    fontWeight: "inherit",
    lineHeight: "1.55",
    textAlign: "inherit",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "visible",
    fontFamily: "inherit",
    lineHeight: "1.55",
  },
  ".cm-content": {
    padding: "0",
    minHeight: "1.55em",
    caretColor: "var(--accent-10, currentColor)",
    textAlign: "inherit",
  },
  ".cm-line": {
    padding: "0",
    margin: "0",
    lineHeight: "1.55",
    textAlign: "inherit",
  },
});

function dispatchCellSourceEdit(
  cellView: EditorView,
  transform: (text: string, start: number, end: number) => SourceTextEditResult,
): boolean {
  const text = cellView.state.doc.toString();
  const { from, to } = cellView.state.selection.main;
  const result = transform(text, from, to);
  if (result.text === text && result.selectionStart === from && result.selectionEnd === to) {
    return false;
  }
  cellView.dispatch({
    changes: { from: 0, to: text.length, insert: result.text },
    selection: { anchor: result.selectionStart, head: result.selectionEnd },
    userEvent: "input",
  });
  return true;
}

export interface ActiveTableToolbarState {
  tableFrom: number;
  top: number;
  right: number;
  isHeader: boolean;
  canDeleteCol: boolean;
  alignment: TableAlignment;
  actions: {
    insertRowAbove: () => void;
    insertRowBelow: () => void;
    insertColLeft: () => void;
    insertColRight: () => void;
    alignLeft: () => void;
    alignCenter: () => void;
    alignRight: () => void;
    deleteRow: () => void;
    deleteCol: () => void;
  };
}

type TableToolbarListener = (state: ActiveTableToolbarState | null) => void;

const tableToolbarListeners = new WeakMap<EditorView, TableToolbarListener>();
const tableCellSelectionListeners = new WeakMap<EditorView, () => void>();
const tableDraftRecoveryListeners = new WeakMap<EditorView, (draft: string) => void>();
const tableModifierLinkClickListeners = new WeakMap<
  EditorView,
  (href: string, event: MouseEvent) => void
>();
const activeTableControllers = new WeakMap<EditorView, TableController>();

export function subscribeTableModifierLinkClick(
  view: EditorView,
  listener: (href: string, event: MouseEvent) => void,
): () => void {
  tableModifierLinkClickListeners.set(view, listener);
  return () => {
    if (tableModifierLinkClickListeners.get(view) === listener) {
      tableModifierLinkClickListeners.delete(view);
    }
  };
}

export function subscribeTableDraftRecovery(
  view: EditorView,
  listener: (draft: string) => void,
): () => void {
  tableDraftRecoveryListeners.set(view, listener);
  return () => {
    if (tableDraftRecoveryListeners.get(view) === listener) {
      tableDraftRecoveryListeners.delete(view);
    }
  };
}

export function subscribeActiveTableToolbar(
  view: EditorView,
  listener: TableToolbarListener,
): () => void {
  tableToolbarListeners.set(view, listener);
  const ctrl = activeTableControllers.get(view);
  listener(ctrl ? ctrl.buildToolbarState() : null);
  return () => {
    if (tableToolbarListeners.get(view) === listener) {
      tableToolbarListeners.delete(view);
    }
  };
}

export function subscribeActiveTableCellSelection(
  view: EditorView,
  listener: () => void,
): () => void {
  tableCellSelectionListeners.set(view, listener);
  return () => {
    if (tableCellSelectionListeners.get(view) === listener) {
      tableCellSelectionListeners.delete(view);
    }
  };
}

export function getActiveTableCellEditorView(
  view: EditorView | null | undefined,
): EditorView | null {
  if (!view) return null;
  const ctrl = activeTableControllers.get(view);
  return ctrl?.activeCellView ?? null;
}

export function getActiveTableCellSelectionInOuterDoc(
  view: EditorView | null | undefined,
): { from: number; to: number; text: string } | null {
  if (!view) return null;
  const ctrl = activeTableControllers.get(view);
  const cv = ctrl?.activeCellView;
  if (!ctrl || !cv) return null;
  const anchor = view.state.field(activeTableCellAnchorField, false);
  if (!anchor || anchor.deleted) return null;
  const rawSlice = view.state.sliceDoc(anchor.from, anchor.to);
  const leadingSpaces = rawSlice.length - rawSlice.trimStart().length;
  const cellDoc = cv.state.doc.toString();
  const sel = cv.state.selection.main;
  const mapOffset = (pos: number): number => {
    let extra = 0;
    const clamped = Math.max(0, Math.min(pos, cellDoc.length));
    for (let i = 0; i < clamped; i += 1) {
      if (cellDoc[i] === "\n") extra += 3; // `<br>` (4 chars) vs `\n` (1 char)
    }
    return anchor.from + leadingSpaces + clamped + extra;
  };
  const from = Math.max(anchor.from, Math.min(mapOffset(sel.from), anchor.to));
  const to = Math.max(from, Math.min(mapOffset(sel.to), anchor.to));
  return { from, to, text: cv.state.sliceDoc(sel.from, sel.to) };
}

export function resolveActiveTableCellPendingDoc(
  view: EditorView | null | undefined,
): { text: string; hadComposition: boolean } | null {
  if (!view || view.state.readOnly) return null;
  const ctrl = activeTableControllers.get(view);
  const cv = ctrl?.activeCellView;
  if (!ctrl || !ctrl.activeCell || !cv || !ctrl.parsed) return null;
  const hadComposition =
    ctrl.isComposing || ctrl.composingBaseDoc !== null || cv.compositionStarted || cv.composing;
  if (!hadComposition) return null;

  const { row, col } = ctrl.activeCell;
  const rawCellDoc = cv.state.doc.toString();
  const anchor = view.state.field(activeTableCellAnchorField, false);
  if (anchor?.deleted) {
    tableDraftRecoveryListeners.get(view)?.(rawCellDoc);
    return null;
  }

  let cellDoc = rawCellDoc;
  if (ctrl.composingBaseDoc !== null) {
    const latestRemoteDoc = cellMarkdownToEditorDoc(ctrl.parsed.allRows[row]?.[col]?.text ?? "");
    if (latestRemoteDoc !== ctrl.composingBaseDoc) {
      const remoteDelta = textEditsToDelta(
        computeTextEdits(ctrl.composingBaseDoc, latestRemoteDoc),
        ctrl.composingBaseDoc.length,
      );
      const localEdits = computeTextEdits(ctrl.composingBaseDoc, cellDoc);
      cellDoc = applyTextEditsToString(
        latestRemoteDoc,
        transformEditsThroughDelta(localEdits, remoteDelta),
      );
    }
  }

  const replacement = buildCellReplacement(
    ctrl.raw,
    ctrl.from,
    row,
    col,
    editorDocToCellMarkdown(cellDoc),
  );
  if (!replacement) return null;
  const outerDoc = view.state.doc.toString();
  const nextDoc =
    outerDoc.slice(0, replacement.from) + replacement.insert + outerDoc.slice(replacement.to);
  if (nextDoc === outerDoc) return null;
  return { text: nextDoc, hadComposition: true };
}

export function applySourceEditToActiveTableCell(
  view: EditorView | null | undefined,
  transform: (text: string, selectionStart: number, selectionEnd: number) => SourceTextEditResult,
): boolean {
  const cv = getActiveTableCellEditorView(view);
  if (!cv || view?.state.readOnly) return false;
  return dispatchCellSourceEdit(cv, transform);
}

export function syncActiveTableReadOnly(view: EditorView): void {
  const ctrl = activeTableControllers.get(view);
  if (!ctrl) return;
  ctrl.handleReadOnlyChange();
}

function applyTextEditsToString(base: string, edits: ReadonlyArray<TextEdit>): string {
  let result = base;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const edit = edits[i]!;
    const start = Math.max(0, Math.min(edit.start, result.length));
    const end = Math.max(start, Math.min(start + edit.deleteCount, result.length));
    result = result.slice(0, start) + edit.insert + result.slice(end);
  }
  return result;
}

export interface TableCellContextSnapshot {
  tableFrom: number;
  row: number;
  col: number;
  selFrom: number;
  selTo: number;
  selectedText: string;
  cellDoc: string;
}

export function captureActiveTableCellContext(
  view: EditorView | null | undefined,
  target?: EventTarget | null,
): TableCellContextSnapshot | null {
  if (!view) return null;
  const ctrl = activeTableControllers.get(view);
  if (!ctrl?.activeCell || !ctrl.activeCellView) return null;
  if (target instanceof Node && !ctrl.wrap.contains(target)) return null;
  const { from, to } = ctrl.activeCellView.state.selection.main;
  return {
    tableFrom: ctrl.from,
    row: ctrl.activeCell.row,
    col: ctrl.activeCell.col,
    selFrom: from,
    selTo: to,
    selectedText: ctrl.activeCellView.state.sliceDoc(from, to),
    cellDoc: ctrl.activeCellView.state.doc.toString(),
  };
}

export function replaceTableCellContextRange(
  view: EditorView | null | undefined,
  snapshot: TableCellContextSnapshot,
  insert: string,
): boolean {
  if (!view || view.state.readOnly) return false;
  const ctrl = activeTableControllers.get(view);
  const normalizedInsert = insert.replace(/\r\n?/g, "\n");
  if (
    ctrl?.activeCellView &&
    ctrl.from === snapshot.tableFrom &&
    ctrl.activeCell?.row === snapshot.row &&
    ctrl.activeCell?.col === snapshot.col
  ) {
    const cv = ctrl.activeCellView;
    // Refuse replacing via stale offsets if the cell changed while the menu/clipboard was open.
    if (cv.state.doc.toString() !== snapshot.cellDoc) {
      return false;
    }
    const len = cv.state.doc.length;
    const from = Math.max(0, Math.min(snapshot.selFrom, len));
    const to = Math.max(from, Math.min(snapshot.selTo, len));
    cv.dispatch({
      changes: { from, to, insert: normalizedInsert },
      selection: { anchor: from + normalizedInsert.length },
      userEvent: "input",
    });
    cv.focus();
    return true;
  }

  // Fallback when clicking the context menu blurred/destroyed the cell EditorView before onClick.
  const wrap = view.dom.querySelector<HTMLElement>(
    `.cm-md-table-widget-wrap[data-table-from="${snapshot.tableFrom}"]`,
  );
  const fallbackCtrl = wrap ? tableControllers.get(wrap) : undefined;
  const parsed = fallbackCtrl?.parsed;
  if (!fallbackCtrl || !parsed) return false;
  const cellText = parsed.allRows[snapshot.row]?.[snapshot.col]?.text ?? "";
  const cellDoc = cellMarkdownToEditorDoc(cellText);
  if (cellDoc !== snapshot.cellDoc) {
    return false;
  }
  const from = Math.max(0, Math.min(snapshot.selFrom, cellDoc.length));
  const to = Math.max(from, Math.min(snapshot.selTo, cellDoc.length));
  const nextDoc = cellDoc.slice(0, from) + normalizedInsert + cellDoc.slice(to);
  const nextMd = editorDocToCellMarkdown(nextDoc);
  const replacement = buildCellReplacement(
    fallbackCtrl.raw,
    fallbackCtrl.from,
    snapshot.row,
    snapshot.col,
    nextMd,
  );
  if (!replacement) return false;
  pendingRestore = {
    tableFrom: fallbackCtrl.from,
    row: snapshot.row,
    col: snapshot.col,
    caretStart: from + normalizedInsert.length,
    caretEnd: from + normalizedInsert.length,
  };
  const prevDoc = view.state.doc;
  view.dispatch({ changes: replacement, userEvent: "input" });
  if (view.state.doc === prevDoc) {
    pendingRestore = null;
    return false;
  }
  return true;
}

class TableController {
  readonly wrap: HTMLElement;
  readonly table: HTMLTableElement;

  view: EditorView;
  raw: string;
  from: number;
  to: number;
  parsed: ParsedTable | null = null;
  rowElements: HTMLTableCellElement[][] = [];
  activeCell: ActiveCellCoord | null = null;
  activeCellView: EditorView | null = null;
  isComposing = false;
  composingBaseDoc: string | null = null;
  unmatchedComposingDraft: { row: number; col: number; baseDoc: string; localDoc: string } | null =
    null;
  compositionFlushRaf: number | null = null;
  suppressCellCommit = false;
  pendingFocus: ActiveCellCoord | null = null;

  constructor(view: EditorView, raw: string, from: number, to: number) {
    this.view = view;
    this.raw = raw;
    this.from = from;
    this.to = to;

    this.wrap = document.createElement("div");
    this.wrap.className = "cm-md-table-widget-wrap";
    this.wrap.setAttribute("data-table-from", String(from));

    this.table = document.createElement("table");
    this.table.className = "cm-md-table-widget";
    this.table.addEventListener("click", (event) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (!(event.target instanceof Element)) return;
      const linkEl = event.target.closest<HTMLElement>("a[href], .cm-md-link[data-md-href]");
      if (!linkEl) return;
      const href = linkEl.getAttribute("data-md-href") ?? linkEl.getAttribute("href");
      if (!href) return;
      event.preventDefault();
      event.stopPropagation();
      tableModifierLinkClickListeners.get(this.view)?.(href, event);
    });
    this.wrap.appendChild(this.table);

    this.rebuildTable();
    this.tryConsumePendingRestore();
  }

  buildToolbarState(): ActiveTableToolbarState | null {
    const active = this.activeCell;
    const parsed = this.parsed;
    if (!active || !parsed || this.view.state.readOnly) return null;

    const container = this.view.dom.parentElement;
    if (!container) return null;
    const containerRect = container.getBoundingClientRect();
    const wrapRect = this.wrap.getBoundingClientRect();
    if (wrapRect.height === 0) return null;

    return {
      tableFrom: this.from,
      top: Math.round(wrapRect.top - containerRect.top),
      right: Math.round(Math.max(0, containerRect.right - wrapRect.right)),
      isHeader: active.row === 0,
      canDeleteCol: parsed.cols > 1,
      alignment: parsed.alignments[active.col] ?? null,
      actions: {
        insertRowAbove: () => this.runMutation((raw, r) => insertTableRow(raw, r, "above")),
        insertRowBelow: () => this.runMutation((raw, r) => insertTableRow(raw, r, "below")),
        insertColLeft: () => this.runMutation((raw, _r, c) => insertTableColumn(raw, c, "left")),
        insertColRight: () => this.runMutation((raw, _r, c) => insertTableColumn(raw, c, "right")),
        alignLeft: () => this.runMutation((raw, _r, c) => setTableColumnAlignment(raw, c, "left")),
        alignCenter: () =>
          this.runMutation((raw, _r, c) => setTableColumnAlignment(raw, c, "center")),
        alignRight: () =>
          this.runMutation((raw, _r, c) => setTableColumnAlignment(raw, c, "right")),
        deleteRow: () => this.runMutation((raw, r) => deleteTableRow(raw, r)),
        deleteCol: () => this.runMutation((raw, _r, c) => deleteTableColumn(raw, c)),
      },
    };
  }

  private updateToolbarState(): void {
    const nextState = this.buildToolbarState();
    const listener = tableToolbarListeners.get(this.view);
    if (!nextState) {
      delete this.wrap.dataset.tableActive;
      if (activeTableControllers.get(this.view) === this) {
        activeTableControllers.delete(this.view);
        listener?.(null);
      }
      return;
    }

    this.wrap.dataset.tableActive = "true";
    activeTableControllers.set(this.view, this);
    listener?.(nextState);
  }

  handleReadOnlyChange(): void {
    if (this.view.state.readOnly && this.activeCell) {
      this.deactivateActiveCell();
      return;
    }
    this.updateToolbarState();
  }

  private runMutation(
    mutator: (raw: string, row: number, col: number) => TableMutationResult | null,
  ): void {
    if (this.view.state.readOnly || !this.activeCell) return;
    const { row, col } = this.activeCell;
    const result = mutator(this.raw, row, col);
    if (!result) return;

    this.pendingFocus = { row: result.targetRow, col: result.targetCol };
    pendingRestore = {
      tableFrom: this.from,
      row: result.targetRow,
      col: result.targetCol,
      caretStart: 0,
      caretEnd: 0,
    };

    const prevDoc = this.view.state.doc;
    this.view.dispatch({
      changes: { from: this.from, to: this.to, insert: result.nextRaw },
      userEvent: "input",
    });
    if (this.view.state.doc === prevDoc) {
      this.pendingFocus = null;
      pendingRestore = null;
      return;
    }

    queueMicrotask(() => {
      if (this.pendingFocus) {
        const target = this.pendingFocus;
        this.pendingFocus = null;
        this.activateCell(target.row, target.col, "end");
      }
    });
  }

  private rebuildTable(): void {
    this.parsed = parseMarkdownTable(this.raw);
    this.rowElements = [];
    this.table.replaceChildren();

    if (!this.parsed) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.textContent = this.raw;
      tr.appendChild(td);
      this.table.appendChild(tr);
      return;
    }

    const { cols, alignments, header, body } = this.parsed;

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    const headerCells: HTMLTableCellElement[] = [];
    for (let c = 0; c < cols; c += 1) {
      const th = document.createElement("th");
      const align = alignments[c];
      if (align) th.style.textAlign = align;
      appendInlineMarkdown(th, header[c]?.text ?? "");
      this.bindCellEvents(th, 0, c);
      headRow.appendChild(th);
      headerCells.push(th);
    }
    thead.appendChild(headRow);
    this.table.appendChild(thead);
    this.rowElements.push(headerCells);

    if (body.length > 0) {
      const tbody = document.createElement("tbody");
      body.forEach((row, bodyIdx) => {
        const rowIdx = bodyIdx + 1;
        const tr = document.createElement("tr");
        const rowCells: HTMLTableCellElement[] = [];
        for (let c = 0; c < cols; c += 1) {
          const td = document.createElement("td");
          const align = alignments[c];
          if (align) td.style.textAlign = align;
          appendInlineMarkdown(td, row[c]?.text ?? "");
          this.bindCellEvents(td, rowIdx, c);
          tr.appendChild(td);
          rowCells.push(td);
        }
        tbody.appendChild(tr);
        this.rowElements.push(rowCells);
      });
      this.table.appendChild(tbody);
    }

    this.updateToolbarState();
  }

  private bindCellEvents(cell: HTMLTableCellElement, row: number, col: number): void {
    cell.addEventListener("mousedown", (event) => {
      if (this.activeCell && this.activeCell.row === row && this.activeCell.col === col) {
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        event.target instanceof Element &&
        event.target.closest("a[href]")
      ) {
        event.stopPropagation();
        return;
      }
      if (this.view.state.readOnly) return;
      event.preventDefault();
      event.stopPropagation();
      this.activateCell(row, col, "end", null, null, { x: event.clientX, y: event.clientY });
    });
  }

  private tryConsumePendingRestore(): void {
    if (!pendingRestore || pendingRestore.tableFrom !== this.from) return;
    const restore = pendingRestore;
    pendingRestore = null;
    queueMicrotask(() => {
      this.activateCell(restore.row, restore.col, "end", restore.caretStart, restore.caretEnd);
    });
  }

  update(view: EditorView, raw: string, from: number, to: number): void {
    const rawChanged = raw !== this.raw;
    this.view = view;
    this.from = from;
    this.to = to;
    this.wrap.setAttribute("data-table-from", String(from));
    if (view.state.readOnly && this.activeCell) {
      this.deactivateActiveCell();
    }
    if (!rawChanged) {
      this.tryConsumePendingRestore();
      return;
    }
    this.raw = raw;

    const nextParsed = parseMarkdownTable(raw);
    const sameShape =
      this.parsed !== null &&
      nextParsed !== null &&
      this.parsed.cols === nextParsed.cols &&
      this.parsed.allRows.length === nextParsed.allRows.length;

    if (!sameShape) {
      const prevActive = this.pendingFocus ?? this.activeCell;
      const prevSel = this.activeCellView?.state.selection.main;
      const prevCaretStart = prevSel ? prevSel.anchor : null;
      const prevCaretEnd = prevSel ? prevSel.head : null;
      const pendingComposing =
        this.activeCell &&
        this.activeCellView &&
        (this.isComposing || this.composingBaseDoc !== null)
          ? {
              row: this.activeCell.row,
              col: this.activeCell.col,
              baseDoc: this.composingBaseDoc ?? this.activeCellView.state.doc.toString(),
              localDoc: this.activeCellView.state.doc.toString(),
            }
          : null;
      const hadCompositionFlag = this.isComposing;
      this.destroyActiveCellView();
      this.activeCell = null;
      this.pendingFocus = null;
      this.rebuildTable();
      if (prevActive && nextParsed) {
        let targetRow = Math.min(prevActive.row, nextParsed.allRows.length - 1);
        let targetCol = Math.min(prevActive.col, nextParsed.cols - 1);
        let matchedSurvivingCell = false;
        if (pendingComposing) {
          // Resolve surviving cell strictly from the outer ChangeSet-mapped anchor rather than text heuristics.
          const anchor = view.state.field(activeTableCellAnchorField, false);
          if (anchor && !anchor.deleted) {
            outerLoop: for (let r = 0; r < nextParsed.allRows.length; r += 1) {
              const rowCells = nextParsed.allRows[r] ?? [];
              for (let c = 0; c < rowCells.length; c += 1) {
                const cell = rowCells[c];
                if (!cell) continue;
                const cellFrom = this.from + cell.rawStart;
                const cellTo = this.from + cell.rawEnd;
                // Require the entire mapped anchor to remain inside a single cell; never guess across multi-cell diffs.
                if (anchor.from >= cellFrom && anchor.to <= cellTo) {
                  targetRow = r;
                  targetCol = c;
                  matchedSurvivingCell = true;
                  break outerLoop;
                }
              }
            }
          }
        }
        if (pendingComposing && !matchedSurvivingCell) {
          // Preserve draft via recovery callback and never write into an unrelated neighboring cell.
          this.unmatchedComposingDraft = pendingComposing;
          this.isComposing = false;
          this.composingBaseDoc = null;
          queueMicrotask(() => {
            if (this.view.state.field(activeTableCellAnchorField, false)) {
              this.view.dispatch({ effects: setActiveTableCellAnchorEffect.of(null) });
            }
            tableDraftRecoveryListeners.get(this.view)?.(pendingComposing.localDoc);
          });
          this.tryConsumePendingRestore();
          return;
        }
        this.activateCell(targetRow, targetCol, "end", prevCaretStart, prevCaretEnd, null, true);
        if (pendingComposing && matchedSurvivingCell && this.activeCellView) {
          const latestRemoteDoc = cellMarkdownToEditorDoc(
            nextParsed.allRows[targetRow]?.[targetCol]?.text ?? "",
          );
          const remoteDelta = textEditsToDelta(
            computeTextEdits(pendingComposing.baseDoc, latestRemoteDoc),
            pendingComposing.baseDoc.length,
          );
          const localEdits = computeTextEdits(pendingComposing.baseDoc, pendingComposing.localDoc);
          const mergedDoc = applyTextEditsToString(
            latestRemoteDoc,
            transformEditsThroughDelta(localEdits, remoteDelta),
          );
          const cv = this.activeCellView;
          const cur = cv.state.doc.toString();
          if (mergedDoc !== cur) {
            this.suppressCellCommit = true;
            try {
              cv.dispatch({
                changes: { from: 0, to: cur.length, insert: mergedDoc },
                selection: {
                  anchor: Math.min(prevCaretStart ?? mergedDoc.length, mergedDoc.length),
                  head: Math.min(prevCaretEnd ?? mergedDoc.length, mergedDoc.length),
                },
              });
            } finally {
              this.suppressCellCommit = false;
            }
          }
          if (hadCompositionFlag) {
            this.isComposing = true;
            // Advance baseline to the already-merged remote version so subsequent commits don't double-apply remote edits.
            this.composingBaseDoc = latestRemoteDoc;
          } else {
            this.composingBaseDoc = null;
            const tableFrom = this.from;
            const rawSnapshot = this.raw;
            queueMicrotask(() => {
              if (this.view.state.readOnly || this.raw !== rawSnapshot) return;
              const replacement = buildCellReplacement(
                this.raw,
                tableFrom,
                targetRow,
                targetCol,
                editorDocToCellMarkdown(mergedDoc),
              );
              if (!replacement) return;
              if (this.view.state.sliceDoc(replacement.from, replacement.to) === replacement.insert)
                return;
              this.view.dispatch({ changes: replacement, userEvent: "input" });
            });
          }
        }
      }
      this.tryConsumePendingRestore();
      return;
    }

    this.parsed = nextParsed;
    for (let r = 0; r < nextParsed.allRows.length; r += 1) {
      for (let c = 0; c < nextParsed.cols; c += 1) {
        const cellEl = this.rowElements[r]?.[c];
        if (!cellEl) continue;
        const align = nextParsed.alignments[c];
        cellEl.style.textAlign = align ?? "";

        const cellText = nextParsed.allRows[r]?.[c]?.text ?? "";
        const isActive =
          this.activeCell !== null && this.activeCell.row === r && this.activeCell.col === c;
        if (isActive && this.activeCellView) {
          const desiredDoc = cellMarkdownToEditorDoc(cellText);
          const currentDoc = this.activeCellView.state.doc.toString();
          if (!this.isComposing && this.composingBaseDoc === null && currentDoc !== desiredDoc) {
            const sel = this.activeCellView.state.selection.main;
            const isLocalEscapeSync =
              desiredDoc ===
              cellMarkdownToEditorDoc(
                sanitizeCellInput(editorDocToCellMarkdown(currentDoc).trim()),
              );
            const anchor = isLocalEscapeSync
              ? Math.min(mapCellCaretToEscapedDoc(currentDoc, sel.anchor), desiredDoc.length)
              : Math.min(sel.anchor, desiredDoc.length);
            const head = isLocalEscapeSync
              ? Math.min(mapCellCaretToEscapedDoc(currentDoc, sel.head), desiredDoc.length)
              : Math.min(sel.head, desiredDoc.length);
            this.activeCellView.dispatch({
              changes: { from: 0, to: currentDoc.length, insert: desiredDoc },
              selection: { anchor, head },
            });
          }
        } else {
          cellEl.replaceChildren();
          appendInlineMarkdown(cellEl, cellText);
        }
      }
    }

    this.updateToolbarState();
    this.tryConsumePendingRestore();
  }

  private destroyActiveCellView(): void {
    if (this.compositionFlushRaf !== null) {
      window.cancelAnimationFrame(this.compositionFlushRaf);
      this.compositionFlushRaf = null;
    }
    if (this.activeCellView) {
      this.activeCellView.destroy();
      this.activeCellView = null;
    }
  }

  activateCell(
    row: number,
    col: number,
    caretMode: "start" | "end" = "end",
    explicitStart: number | null = null,
    explicitEnd: number | null = null,
    clickCoords: { x: number; y: number } | null = null,
    deferAnchorSync = false,
  ): void {
    if (this.view.state.readOnly || !this.parsed) return;
    const clampedRow = Math.max(0, Math.min(row, this.parsed.allRows.length - 1));
    const clampedCol = Math.max(0, Math.min(col, this.parsed.cols - 1));
    const cellEl = this.rowElements[clampedRow]?.[clampedCol];
    if (!cellEl) return;

    if (
      this.activeCell &&
      (this.activeCell.row !== clampedRow || this.activeCell.col !== clampedCol)
    ) {
      this.deactivateActiveCell(deferAnchorSync);
    } else if (this.activeCellView) {
      this.destroyActiveCellView();
    }

    this.activeCell = { row: clampedRow, col: clampedCol };
    const parsedCell = this.parsed.allRows[clampedRow]?.[clampedCol];
    if (parsedCell) {
      const anchorEffect = setActiveTableCellAnchorEffect.of({
        from: this.from + parsedCell.rawStart,
        to: this.from + parsedCell.rawEnd,
        deleted: false,
      });
      if (deferAnchorSync) {
        queueMicrotask(() => {
          if (
            this.activeCell?.row === clampedRow &&
            this.activeCell?.col === clampedCol &&
            this.parsed?.allRows[clampedRow]?.[clampedCol]
          ) {
            const currentCell = this.parsed.allRows[clampedRow][clampedCol];
            this.view.dispatch({
              effects: setActiveTableCellAnchorEffect.of({
                from: this.from + currentCell.rawStart,
                to: this.from + currentCell.rawEnd,
                deleted: false,
              }),
            });
          }
        });
      } else {
        this.view.dispatch({ effects: anchorEffect });
      }
    }
    const cellText = this.parsed.allRows[clampedRow]?.[clampedCol]?.text ?? "";
    const mount = document.createElement("div");
    mount.className = "cm-md-table-cell-editor";
    cellEl.replaceChildren(mount);

    let cellViewRef: EditorView | null = null;
    const commit = (mergeWithRemote = false) => {
      if (this.suppressCellCommit || this.view.state.readOnly || !this.activeCell || !cellViewRef) {
        return;
      }
      const { row: activeRow, col: activeCol } = this.activeCell;
      let cellDoc = cellViewRef.state.doc.toString();
      const acceptedText = this.parsed?.allRows[activeRow]?.[activeCol]?.text ?? "";
      const latestRemoteDoc = cellMarkdownToEditorDoc(acceptedText);

      // Preserve intervening remote cell edits when finishing IME composition.
      if (mergeWithRemote && this.composingBaseDoc !== null) {
        const baseDoc = this.composingBaseDoc;
        this.composingBaseDoc = null;
        if (latestRemoteDoc !== baseDoc) {
          const remoteDelta = textEditsToDelta(
            computeTextEdits(baseDoc, latestRemoteDoc),
            baseDoc.length,
          );
          const localEdits = computeTextEdits(baseDoc, cellDoc);
          const transformed = transformEditsThroughDelta(localEdits, remoteDelta);
          const mergedDoc = applyTextEditsToString(latestRemoteDoc, transformed);
          if (mergedDoc !== cellDoc) {
            const sel = cellViewRef.state.selection.main;
            this.suppressCellCommit = true;
            try {
              cellViewRef.dispatch({
                changes: { from: 0, to: cellDoc.length, insert: mergedDoc },
                selection: {
                  anchor: Math.min(sel.anchor, mergedDoc.length),
                  head: Math.min(sel.head, mergedDoc.length),
                },
              });
            } finally {
              this.suppressCellCommit = false;
            }
            cellDoc = mergedDoc;
          }
        }
      }

      const cellMd = editorDocToCellMarkdown(cellDoc);
      const replacement = buildCellReplacement(this.raw, this.from, activeRow, activeCol, cellMd);
      if (!replacement) return;
      const currentSlice = this.view.state.sliceDoc(replacement.from, replacement.to);
      if (currentSlice === replacement.insert) return;
      const sel = cellViewRef.state.selection.main;
      const mappedAnchor = mapCellCaretToEscapedDoc(cellDoc, sel.anchor);
      const mappedHead = mapCellCaretToEscapedDoc(cellDoc, sel.head);
      pendingRestore = {
        tableFrom: this.from,
        row: activeRow,
        col: activeCol,
        caretStart: mappedAnchor,
        caretEnd: mappedHead,
      };
      const prevDoc = this.view.state.doc;
      this.view.dispatch({
        changes: replacement,
        effects: setActiveTableCellAnchorEffect.of({
          from: replacement.from,
          to: replacement.from + replacement.insert.length,
          deleted: false,
        }),
        userEvent: "input",
      });
      // Roll back the cell editor when the outer transaction is rejected (e.g. content limit / readOnly).
      if (this.view.state.doc === prevDoc) {
        pendingRestore = null;
        const desiredDoc = cellMarkdownToEditorDoc(
          this.parsed?.allRows[activeRow]?.[activeCol]?.text ?? "",
        );
        const currentCellDoc = cellViewRef.state.doc.toString();
        if (currentCellDoc !== desiredDoc) {
          this.suppressCellCommit = true;
          try {
            cellViewRef.dispatch({
              changes: { from: 0, to: currentCellDoc.length, insert: desiredDoc },
              selection: {
                anchor: Math.min(sel.anchor, desiredDoc.length),
                head: Math.min(sel.head, desiredDoc.length),
              },
            });
          } finally {
            this.suppressCellCommit = false;
          }
        }
      }
    };

    const cellKeyBindings: KeyBinding[] = [
      // Shared undo/redo stack with outer CM6 buffer.
      {
        key: "Mod-z",
        run: () => {
          undo(this.view);
          return true;
        },
      },
      {
        key: "Mod-Shift-z",
        run: () => {
          redo(this.view);
          return true;
        },
      },
      {
        key: "Mod-y",
        run: () => {
          redo(this.view);
          return true;
        },
      },
      // Inline formatting inside WYSIWYG cell.
      {
        key: "Mod-b",
        run: (cv) => dispatchCellSourceEdit(cv, (t, s, e) => toggleSourceInlineWrap(t, s, e, "**")),
      },
      {
        key: "Mod-i",
        run: (cv) => dispatchCellSourceEdit(cv, (t, s, e) => toggleSourceInlineWrap(t, s, e, "*")),
      },
      {
        key: "Mod-u",
        run: (cv) =>
          dispatchCellSourceEdit(cv, (t, s, e) => toggleSourceInlineWrap(t, s, e, "<u>", "</u>")),
      },
      {
        key: "Mod-Shift-x",
        run: (cv) => dispatchCellSourceEdit(cv, (t, s, e) => toggleSourceInlineWrap(t, s, e, "~~")),
      },
      {
        key: "Mod-e",
        run: (cv) => dispatchCellSourceEdit(cv, (t, s, e) => toggleSourceInlineWrap(t, s, e, "`")),
      },
      {
        key: "Mod-k",
        run: (cv) => dispatchCellSourceEdit(cv, (t, s, e) => toggleSourceLinkInline(t, s, e)),
      },
      // Winc table structural shortcuts.
      {
        key: "Mod-Enter",
        run: () => {
          commit();
          this.runMutation((raw, r) => insertTableRow(raw, r, "below"));
          return true;
        },
      },
      {
        key: "Mod-Shift-Backspace",
        run: () => {
          commit();
          this.runMutation((raw, r) => deleteTableRow(raw, r));
          return true;
        },
      },
      {
        key: "Shift-Enter",
        run: (cv) => {
          const sel = cv.state.selection.main;
          cv.dispatch({
            changes: { from: sel.from, to: sel.to, insert: "\n" },
            selection: { anchor: sel.from + 1 },
            userEvent: "input",
          });
          return true;
        },
      },
      {
        key: "Alt-Enter",
        run: () => {
          commit();
          this.exitTable("after");
          return true;
        },
      },
      {
        key: "Escape",
        run: () => {
          commit();
          this.exitTable("after");
          return true;
        },
      },
      {
        key: "Tab",
        run: () => {
          if (!this.parsed) return false;
          commit();
          const rowCount = this.parsed.allRows.length;
          const colCount = this.parsed.cols;
          if (clampedCol + 1 < colCount) {
            this.activateCell(clampedRow, clampedCol + 1, "start");
          } else if (clampedRow + 1 < rowCount) {
            this.activateCell(clampedRow + 1, 0, "start");
          } else {
            this.runMutation((raw, r) => insertTableRow(raw, r, "below"));
          }
          return true;
        },
      },
      {
        key: "Shift-Tab",
        run: () => {
          if (!this.parsed) return false;
          commit();
          const colCount = this.parsed.cols;
          if (clampedCol > 0) {
            this.activateCell(clampedRow, clampedCol - 1, "end");
          } else if (clampedRow > 0) {
            this.activateCell(clampedRow - 1, colCount - 1, "end");
          } else {
            this.exitTable("before");
          }
          return true;
        },
      },
      {
        key: "Enter",
        run: () => {
          if (!this.parsed) return false;
          commit();
          if (clampedRow + 1 < this.parsed.allRows.length) {
            this.activateCell(clampedRow + 1, clampedCol, "end");
          } else {
            this.runMutation((raw, r) => {
              const mutated = insertTableRow(raw, r, "below");
              return mutated ? { ...mutated, targetCol: clampedCol } : null;
            });
          }
          return true;
        },
      },
      {
        key: "ArrowUp",
        run: (cv) => {
          if (cv.composing) return false;
          const lineNum = cv.state.doc.lineAt(cv.state.selection.main.head).number;
          if (lineNum > 1) return false;
          commit();
          if (clampedRow > 0) {
            this.activateCell(clampedRow - 1, clampedCol, "end");
          } else {
            this.exitTable("before");
          }
          return true;
        },
      },
      {
        key: "ArrowDown",
        run: (cv) => {
          if (cv.composing || !this.parsed) return false;
          const lineNum = cv.state.doc.lineAt(cv.state.selection.main.head).number;
          if (lineNum < cv.state.doc.lines) return false;
          commit();
          if (clampedRow + 1 < this.parsed.allRows.length) {
            this.activateCell(clampedRow + 1, clampedCol, "start");
          } else {
            this.exitTable("after");
          }
          return true;
        },
      },
    ];

    const initialDoc = cellMarkdownToEditorDoc(cellText);
    const cellView = new EditorView({
      parent: mount,
      state: EditorState.create({
        doc: initialDoc,
        extensions: [
          tableCellEditorTheme,
          EditorView.lineWrapping,
          markdown({ base: markdownLanguage }),
          createTableCellLivePreview(),
          keymap.of([...cellKeyBindings, ...defaultKeymap]),
          EditorView.updateListener.of((update) => {
            if (
              update.docChanged &&
              !this.suppressCellCommit &&
              !this.isComposing &&
              !update.view.composing
            ) {
              commit();
            }
            if (update.selectionSet || update.docChanged) {
              tableCellSelectionListeners.get(this.view)?.();
            }
          }),
          EditorView.domEventHandlers({
            compositionstart: () => {
              this.isComposing = true;
              // Preserve the earliest uncommitted base across overlapping Android IME compositions.
              if (this.composingBaseDoc === null) {
                this.composingBaseDoc = cellView.state.doc.toString();
              }
              return false;
            },
            compositionend: () => {
              const finishComposition = () => {
                this.compositionFlushRaf = null;
                if (this.activeCellView !== cellView) return;
                // A newer composition started before this deferred flush; let it commit with the preserved base.
                if (cellView.compositionStarted) return;
                this.isComposing = false;
                commit(true);
              };
              const isAndroidChrome =
                typeof navigator !== "undefined" &&
                /Android/i.test(navigator.userAgent) &&
                /Chrome/i.test(navigator.userAgent);
              if (isAndroidChrome) {
                if (this.compositionFlushRaf !== null) {
                  window.cancelAnimationFrame(this.compositionFlushRaf);
                }
                this.compositionFlushRaf = window.requestAnimationFrame(() => {
                  this.compositionFlushRaf = window.requestAnimationFrame(finishComposition);
                });
              } else {
                void Promise.resolve().then(() => {
                  void Promise.resolve().then(finishComposition);
                });
              }
              return false;
            },
            blur: () => {
              if (this.activeCellView !== cellView) return false;
              const hadComposition = this.composingBaseDoc !== null;
              this.isComposing = false;
              commit(hadComposition);
              this.deactivateActiveCell();
              return false;
            },
            mousedown: (event) => {
              event.stopPropagation();
              return false;
            },
          }),
        ],
      }),
    });

    cellViewRef = cellView;
    this.activeCellView = cellView;
    this.updateToolbarState();
    tableCellSelectionListeners.get(this.view)?.();

    cellView.focus();
    const len = cellView.state.doc.length;
    if (explicitStart !== null && explicitEnd !== null) {
      cellView.dispatch({
        selection: {
          anchor: Math.max(0, Math.min(explicitStart, len)),
          head: Math.max(0, Math.min(explicitEnd, len)),
        },
      });
    } else if (clickCoords) {
      const hitPos = cellView.posAtCoords(clickCoords);
      const anchor = hitPos !== null ? Math.max(0, Math.min(hitPos, len)) : len;
      cellView.dispatch({ selection: { anchor } });
    } else {
      cellView.dispatch({ selection: { anchor: caretMode === "start" ? 0 : len } });
    }
  }

  private deactivateActiveCell(deferAnchorSync = false): void {
    if (!this.activeCell) return;
    const { row, col } = this.activeCell;
    const cellEl = this.rowElements[row]?.[col];
    this.isComposing = false;
    this.composingBaseDoc = null;
    this.destroyActiveCellView();
    this.activeCell = null;
    if (deferAnchorSync) {
      queueMicrotask(() => {
        if (!this.activeCell && this.view.state.field(activeTableCellAnchorField, false)) {
          this.view.dispatch({ effects: setActiveTableCellAnchorEffect.of(null) });
        }
      });
    } else if (this.view.state.field(activeTableCellAnchorField, false)) {
      this.view.dispatch({ effects: setActiveTableCellAnchorEffect.of(null) });
    }
    if (cellEl && this.parsed) {
      cellEl.replaceChildren();
      appendInlineMarkdown(cellEl, this.parsed.allRows[row]?.[col]?.text ?? "");
    }
    this.updateToolbarState();
    tableCellSelectionListeners.get(this.view)?.();
  }

  private exitTable(side: "before" | "after"): void {
    const view = this.view;
    const doc = view.state.doc;
    this.deactivateActiveCell();

    if (side === "before") {
      const startLine = doc.lineAt(this.from);
      if (startLine.number > 1) {
        const prevLine = doc.line(startLine.number - 1);
        view.dispatch({
          selection: { anchor: prevLine.to },
          scrollIntoView: true,
        });
      } else {
        view.dispatch({
          changes: { from: 0, to: 0, insert: "\n" },
          selection: { anchor: 0 },
          scrollIntoView: true,
          userEvent: "input",
        });
      }
      view.focus();
      return;
    }

    const endLine = doc.lineAt(Math.min(this.to, doc.length));
    if (endLine.number < doc.lines) {
      const nextLine = doc.line(endLine.number + 1);
      view.dispatch({
        selection: { anchor: nextLine.from },
        scrollIntoView: true,
      });
    } else {
      view.dispatch({
        changes: { from: endLine.to, to: endLine.to, insert: "\n" },
        selection: { anchor: endLine.to + 1 },
        scrollIntoView: true,
        userEvent: "input",
      });
    }
    view.focus();
  }

  destroy(): void {
    this.destroyActiveCellView();
    this.activeCell = null;
    if (activeTableControllers.get(this.view) === this) {
      activeTableControllers.delete(this.view);
      tableToolbarListeners.get(this.view)?.(null);
    }
  }
}

const tableControllers = new WeakMap<HTMLElement, TableController>();

export function focusTableCellFromOutside(
  view: EditorView,
  tableFrom: number,
  edge: "start" | "end",
): boolean {
  const wrap = view.dom.querySelector<HTMLElement>(
    `.cm-md-table-widget-wrap[data-table-from="${tableFrom}"]`,
  );
  if (!wrap) return false;
  const ctrl = tableControllers.get(wrap);
  if (!ctrl || !ctrl.parsed) return false;
  const row = edge === "start" ? 0 : Math.max(0, ctrl.parsed.allRows.length - 1);
  ctrl.activateCell(row, 0, edge === "start" ? "start" : "end");
  return true;
}

export class TableWidget extends WidgetType {
  readonly raw: string;
  readonly from: number;
  readonly to: number;
  readonly rowCount: number;

  constructor(raw: string, from: number, to: number) {
    super();
    this.raw = raw;
    this.from = from;
    this.to = to;
    this.rowCount = Math.max(1, raw.split("\n").length - 1);
  }

  get estimatedHeight(): number {
    return Math.max(72, this.rowCount * 38 + 16);
  }

  eq(other: TableWidget): boolean {
    return this.raw === other.raw && this.from === other.from && this.to === other.to;
  }

  toDOM(view: EditorView): HTMLElement {
    const ctrl = new TableController(view, this.raw, this.from, this.to);
    tableControllers.set(ctrl.wrap, ctrl);
    return ctrl.wrap;
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const ctrl = tableControllers.get(dom);
    if (!ctrl) return false;
    ctrl.update(view, this.raw, this.from, this.to);
    return true;
  }

  destroy(dom: HTMLElement): void {
    const ctrl = tableControllers.get(dom);
    ctrl?.destroy();
  }

  ignoreEvent(): boolean {
    return true;
  }
}
