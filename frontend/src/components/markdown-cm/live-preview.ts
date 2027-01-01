import { syntaxTree } from "@codemirror/language";
import {
  RangeSet,
  RangeSetBuilder,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutterLineClass,
  lineNumberWidgetMarker,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

import {
  findBlockMathSpansInDoc,
  findInlineMathSpansOnLine,
  renderLatexIntoElement,
  type BlockMathSpan,
} from "../markdown-math";
import {
  CodeBlockFooterWidget,
  CodeBlockHeaderWidget,
  codeBlockWrapField,
  liveCodeBlockGuard,
  parseClosedFencedCodeAt,
  type ParsedFencedCodeBlock,
} from "./codeblock-widget";
import {
  BlockMathWidget,
  MathBlockFooterPreviewWidget,
  MathBlockHeaderWidget,
  appendLatexSyntaxDecorations,
  createLiveMathBlockGuard,
} from "./mathblock-widget";
import { isValidMarkdownTable } from "./table-utils";
import { TableWidget, activeTableCellAnchorField } from "./table-widget";

class SimpleLineGutterMarker extends GutterMarker {
  readonly elementClass: string;

  constructor(elementClass: string) {
    super();
    this.elementClass = elementClass;
  }

  eq(other: SimpleLineGutterMarker): boolean {
    return this.elementClass === other.elementClass;
  }
}

const HEADING_GUTTER_MARKERS = new Map<string, SimpleLineGutterMarker>();
function getHeadingGutterMarker(
  level: number,
  topVariant: "first" | "after-blank" | "after-block",
): SimpleLineGutterMarker {
  const key = `${level}:${topVariant}`;
  let marker = HEADING_GUTTER_MARKERS.get(key);
  if (!marker) {
    marker = new SimpleLineGutterMarker(
      `cm-md-gutter-heading cm-md-gutter-heading-${level} cm-md-gutter-heading-${topVariant}`,
    );
    HEADING_GUTTER_MARKERS.set(key, marker);
  }
  return marker;
}

const LIST_GUTTER_MARKER = new SimpleLineGutterMarker("cm-md-gutter-list");
const CODE_LINE_GUTTER_MARKER = new SimpleLineGutterMarker("cm-md-gutter-code");
const COLLAPSED_BLANK_GUTTER_MARKER = new SimpleLineGutterMarker("cm-md-gutter-collapsed-blank");
const HR_GUTTER_MARKER = new SimpleLineGutterMarker("cm-md-gutter-hr");
const HR_BEFORE_TIGHT_GUTTER_MARKER = new SimpleLineGutterMarker(
  "cm-md-gutter-hr cm-md-gutter-hr-before-tight",
);
const HR_AFTER_TIGHT_GUTTER_MARKER = new SimpleLineGutterMarker(
  "cm-md-gutter-hr cm-md-gutter-hr-after-tight",
);
const HR_BOTH_TIGHT_GUTTER_MARKER = new SimpleLineGutterMarker(
  "cm-md-gutter-hr cm-md-gutter-hr-before-tight cm-md-gutter-hr-after-tight",
);

function isBlankLine(doc: EditorState["doc"], lineNumber: number): boolean {
  return doc.line(lineNumber).text.trim().length === 0;
}

function isCollapsedSeparatorBlankLineInDoc(
  doc: EditorState["doc"],
  lineNumber: number,
  codeLines: ReadonlySet<number>,
  mathBlockLines: ReadonlySet<number>,
): boolean {
  if (lineNumber <= 1 || lineNumber >= doc.lines) return false;
  if (codeLines.has(lineNumber) || mathBlockLines.has(lineNumber)) return false;
  if (!isBlankLine(doc, lineNumber)) return false;
  // 1. Leading separator immediately after a non-blank line (Winc blank.rs).
  if (!isBlankLine(doc, lineNumber - 1)) return true;
  // 2. Trailing separator immediately before a non-blank line when preceded by
  //    at least one visible empty paragraph (3+ consecutive blank lines), so an
  //    empty paragraph keeps identical bottom spacing before and after typing.
  return lineNumber >= 3 && isBlankLine(doc, lineNumber - 2) && !isBlankLine(doc, lineNumber + 1);
}

function getHeadingTopVariant(
  _doc: EditorState["doc"],
  lineNumber: number,
  _codeLines: ReadonlySet<number>,
  _mathBlockLines: ReadonlySet<number>,
): "first" | "after-blank" | "after-block" {
  return lineNumber === 1 ? "first" : "after-block";
}

function getNextVisibleLineNumber(
  doc: EditorState["doc"],
  lineNumber: number,
  codeLines: ReadonlySet<number>,
  mathBlockLines: ReadonlySet<number>,
): number | null {
  if (lineNumber >= doc.lines) return null;
  const next = lineNumber + 1;
  if (isCollapsedSeparatorBlankLineInDoc(doc, next, codeLines, mathBlockLines)) {
    return next < doc.lines ? next + 1 : null;
  }
  return next;
}

function isHeadingOrHrLine(doc: EditorState["doc"], lineNumber: number): boolean {
  const text = doc.line(lineNumber).text;
  return /^\s{0,3}#{1,6}(\s|$)/.test(text) || /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(text);
}

function needsTightBlockEndGap(
  doc: EditorState["doc"],
  lineNumber: number,
  codeLines: ReadonlySet<number>,
  mathBlockLines: ReadonlySet<number>,
): boolean {
  const nextVisible = getNextVisibleLineNumber(doc, lineNumber, codeLines, mathBlockLines);
  if (nextVisible === null) return false;
  return !isHeadingOrHrLine(doc, nextVisible);
}

function isHrBeforeTight(
  doc: EditorState["doc"],
  lineNumber: number,
  codeLines: ReadonlySet<number>,
  mathBlockLines: ReadonlySet<number>,
): boolean {
  if (lineNumber <= 1) return false;
  const prev = lineNumber - 1;
  if (isCollapsedSeparatorBlankLineInDoc(doc, prev, codeLines, mathBlockLines)) {
    return prev > 1;
  }
  return true;
}

function isHrAfterTight(
  doc: EditorState["doc"],
  lineNumber: number,
  codeLines: ReadonlySet<number>,
  mathBlockLines: ReadonlySet<number>,
): boolean {
  return getNextVisibleLineNumber(doc, lineNumber, codeLines, mathBlockLines) !== null;
}

interface LivePreviewStructure {
  tables: Array<{ from: number; to: number; raw: string }>;
  fencedCodes: ParsedFencedCodeBlock[];
  codeLines: Set<number>;
  mathBlocks: BlockMathSpan[];
  mathBlockLines: Set<number>;
  footnoteRefOccurrences: ReadonlyMap<number, number>;
  headingGutters: RangeSet<GutterMarker>;
}

function computeLivePreviewStructure(state: EditorState): LivePreviewStructure {
  const doc = state.doc;
  const tables: Array<{ from: number; to: number; raw: string }> = [];
  const fencedCodes: ParsedFencedCodeBlock[] = [];
  const codeLines = new Set<number>();
  const indentedCodeLines = new Set<number>();
  const gutterMarkersByLine = new Map<number, { from: number; marker: GutterMarker }>();

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "Table") {
        const raw = doc.sliceString(node.from, node.to);
        if (isValidMarkdownTable(raw)) {
          tables.push({ from: node.from, to: node.to, raw });
        }
        return false;
      }

      if (node.name === "CodeBlock") {
        const startLine = doc.lineAt(node.from).number;
        const endLine = doc.lineAt(node.to).number;
        for (let ln = startLine; ln <= endLine; ln += 1) {
          indentedCodeLines.add(ln);
        }
        return false;
      }

      if (node.name === "FencedCode") {
        const startLine = doc.lineAt(node.from).number;
        const endLine = doc.lineAt(node.to).number;
        for (let ln = startLine; ln <= endLine; ln += 1) {
          codeLines.add(ln);
          const line = doc.line(ln);
          gutterMarkersByLine.set(ln, { from: line.from, marker: CODE_LINE_GUTTER_MARKER });
        }
        const cb = parseClosedFencedCodeAt(doc, node.from, node.to);
        if (cb) {
          fencedCodes.push(cb);
        }
        return false;
      }

      if (node.name.startsWith("ATXHeading")) {
        const level = Number.parseInt(node.name.slice("ATXHeading".length), 10);
        if (level >= 1 && level <= 6) {
          const line = doc.lineAt(node.from);
          const topVariant =
            line.number === 1
              ? "first"
              : isBlankLine(doc, line.number - 1)
                ? "after-blank"
                : "after-block";
          gutterMarkersByLine.set(line.number, {
            from: line.from,
            marker: getHeadingGutterMarker(level, topVariant),
          });
        }
        return false;
      }

      if (node.name === "ListMark") {
        const line = doc.lineAt(node.from);
        if (!gutterMarkersByLine.has(line.number)) {
          gutterMarkersByLine.set(line.number, { from: line.from, marker: LIST_GUTTER_MARKER });
        }
        return false;
      }

      if (node.name === "HorizontalRule") {
        const line = doc.lineAt(node.from);
        const beforeTight = line.number > 1 && !isBlankLine(doc, line.number - 1);
        const afterTight = line.number < doc.lines && !isBlankLine(doc, line.number + 1);
        const marker =
          beforeTight && afterTight
            ? HR_BOTH_TIGHT_GUTTER_MARKER
            : beforeTight
              ? HR_BEFORE_TIGHT_GUTTER_MARKER
              : afterTight
                ? HR_AFTER_TIGHT_GUTTER_MARKER
                : HR_GUTTER_MARKER;
        gutterMarkersByLine.set(line.number, { from: line.from, marker });
        return false;
      }

      return undefined;
    },
  });

  const mathExcludedLines =
    indentedCodeLines.size > 0 ? new Set([...codeLines, ...indentedCodeLines]) : codeLines;
  const mathBlocks = findBlockMathSpansInDoc(doc, mathExcludedLines);
  const mathBlockLines = new Set<number>();
  for (const block of mathBlocks) {
    for (let ln = block.startLine; ln <= block.endLine; ln += 1) {
      mathBlockLines.add(ln);
      if (block.isMultiline && ln > block.startLine && ln < block.endLine) {
        const line = doc.line(ln);
        gutterMarkersByLine.set(ln, { from: line.from, marker: CODE_LINE_GUTTER_MARKER });
      }
    }
  }

  // Re-evaluate heading/hr gutter top variants after codeLines & mathBlockLines are complete,
  // collect inline/indented code ranges for stable document-wide footnote occurrence indexing,
  // and collapse single separator blank lines between blocks (Winc blank.rs).
  const headingLines: Array<{ ln: number; level: number }> = [];
  const hrLines: number[] = [];
  const excludedFootnoteRanges: Array<{ from: number; to: number }> = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === "FencedCode" || node.name === "Table") {
        return false;
      }
      if (node.name === "CodeBlock" || node.name === "InlineCode") {
        excludedFootnoteRanges.push({ from: node.from, to: node.to });
        return false;
      }
      if (node.name.startsWith("ATXHeading")) {
        const level = Number.parseInt(node.name.slice("ATXHeading".length), 10);
        if (level >= 1 && level <= 6) {
          headingLines.push({ ln: doc.lineAt(node.from).number, level });
        }
        return undefined;
      }
      if (node.name === "HorizontalRule") {
        hrLines.push(doc.lineAt(node.from).number);
        return false;
      }
      return undefined;
    },
  });
  const footnoteRefOccurrences = new Map<number, number>();
  const fnRefCounts = new Map<string, number>();
  let excludedRangeIdx = 0;
  for (let ln = 1; ln <= doc.lines; ln += 1) {
    if (codeLines.has(ln) || indentedCodeLines.has(ln) || mathBlockLines.has(ln)) continue;
    const line = doc.line(ln);
    if (!line.text.includes("[^")) continue;
    const fnRefRegex = /\[\^([^\]\s]+)\](?!:)/g;
    let fMatch = fnRefRegex.exec(line.text);
    while (fMatch !== null) {
      const fFrom = line.from + fMatch.index;
      while (
        excludedRangeIdx < excludedFootnoteRanges.length &&
        excludedFootnoteRanges[excludedRangeIdx].to <= fFrom
      ) {
        excludedRangeIdx += 1;
      }
      const ex = excludedFootnoteRanges[excludedRangeIdx];
      const insideExcluded = ex !== undefined && fFrom >= ex.from && fFrom < ex.to;
      if (!insideExcluded) {
        const label = fMatch[1];
        const occ = fnRefCounts.get(label) ?? 0;
        footnoteRefOccurrences.set(fFrom, occ);
        fnRefCounts.set(label, occ + 1);
      }
      fMatch = fnRefRegex.exec(line.text);
    }
  }
  for (const { ln, level } of headingLines) {
    const line = doc.line(ln);
    const topVariant = getHeadingTopVariant(doc, ln, codeLines, mathBlockLines);
    gutterMarkersByLine.set(ln, {
      from: line.from,
      marker: getHeadingGutterMarker(level, topVariant),
    });
  }
  for (const ln of hrLines) {
    const line = doc.line(ln);
    const beforeTight = isHrBeforeTight(doc, ln, codeLines, mathBlockLines);
    const afterTight = isHrAfterTight(doc, ln, codeLines, mathBlockLines);
    const marker =
      beforeTight && afterTight
        ? HR_BOTH_TIGHT_GUTTER_MARKER
        : beforeTight
          ? HR_BEFORE_TIGHT_GUTTER_MARKER
          : afterTight
            ? HR_AFTER_TIGHT_GUTTER_MARKER
            : HR_GUTTER_MARKER;
    gutterMarkersByLine.set(ln, { from: line.from, marker });
  }
  for (let ln = 2; ln < doc.lines; ln += 1) {
    if (
      !gutterMarkersByLine.has(ln) &&
      isCollapsedSeparatorBlankLineInDoc(doc, ln, codeLines, mathBlockLines)
    ) {
      gutterMarkersByLine.set(ln, {
        from: doc.line(ln).from,
        marker: COLLAPSED_BLANK_GUTTER_MARKER,
      });
    }
  }

  const headingGutterBuilder = new RangeSetBuilder<GutterMarker>();
  const sortedEntries = Array.from(gutterMarkersByLine.values()).sort((a, b) => a.from - b.from);
  for (const entry of sortedEntries) {
    headingGutterBuilder.add(entry.from, entry.from, entry.marker);
  }

  return {
    tables,
    fencedCodes,
    codeLines,
    mathBlocks,
    mathBlockLines,
    footnoteRefOccurrences,
    headingGutters: headingGutterBuilder.finish(),
  };
}

function getActiveEmptyCaretLine(state: EditorState): number | null {
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return null;
  const line = state.doc.lineAt(state.selection.main.head);
  if (line.text.trim().length !== 0 || state.selection.main.head !== line.from) return null;
  return line.number;
}

function getTrailingCollapsedLineForActiveEmpty(
  doc: EditorState["doc"],
  activeEmptyLine: number | null,
  codeLines: ReadonlySet<number>,
  mathBlockLines: ReadonlySet<number>,
): number | null {
  if (activeEmptyLine === null || activeEmptyLine <= 1 || activeEmptyLine + 2 > doc.lines) {
    return null;
  }
  const trailingLine = activeEmptyLine + 1;
  if (codeLines.has(trailingLine) || mathBlockLines.has(trailingLine)) return null;
  if (!isBlankLine(doc, trailingLine)) return null;
  if (isBlankLine(doc, trailingLine + 1)) return null;
  if (
    isCollapsedSeparatorBlankLineInDoc(doc, trailingLine, codeLines, mathBlockLines) ||
    !isCollapsedSeparatorBlankLineInDoc(doc, activeEmptyLine, codeLines, mathBlockLines)
  ) {
    return null;
  }
  return trailingLine;
}

interface ActiveTrailingBlankState {
  trailingLine: number | null;
  gutters: RangeSet<GutterMarker>;
}

function computeActiveTrailingBlankState(state: EditorState): ActiveTrailingBlankState {
  const structure = state.field(livePreviewStructureField);
  const activeEmptyLine = getActiveEmptyCaretLine(state);
  const trailingLine = getTrailingCollapsedLineForActiveEmpty(
    state.doc,
    activeEmptyLine,
    structure.codeLines,
    structure.mathBlockLines,
  );
  if (trailingLine === null) {
    return { trailingLine: null, gutters: RangeSet.empty };
  }
  const builder = new RangeSetBuilder<GutterMarker>();
  const pos = state.doc.line(trailingLine).from;
  builder.add(pos, pos, COLLAPSED_BLANK_GUTTER_MARKER);
  return { trailingLine, gutters: builder.finish() };
}

const activeTrailingBlankGutterField = StateField.define<ActiveTrailingBlankState>({
  create(state) {
    return computeActiveTrailingBlankState(state);
  },
  update(prev, tr) {
    if (!tr.docChanged && !tr.selection) return prev;
    const structure = tr.state.field(livePreviewStructureField);
    const nextTrailing = getTrailingCollapsedLineForActiveEmpty(
      tr.state.doc,
      getActiveEmptyCaretLine(tr.state),
      structure.codeLines,
      structure.mathBlockLines,
    );
    if (
      !tr.docChanged &&
      nextTrailing === prev.trailingLine &&
      syntaxTree(tr.startState) === syntaxTree(tr.state)
    ) {
      return prev;
    }
    return computeActiveTrailingBlankState(tr.state);
  },
  provide: (field) => gutterLineClass.from(field, (s) => s.gutters),
});

const livePreviewStructureField = StateField.define<LivePreviewStructure>({
  create(state) {
    return computeLivePreviewStructure(state);
  },
  update(prev, tr) {
    if (!tr.docChanged && syntaxTree(tr.startState) === syntaxTree(tr.state)) {
      return prev;
    }
    return computeLivePreviewStructure(tr.state);
  },
  provide: (field) => gutterLineClass.from(field, (s) => s.headingGutters),
});

function selectionTouchesRange(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

class BulletWidget extends WidgetType {
  readonly level: number;

  constructor(level = 0) {
    super();
    this.level = level;
  }

  eq(other: BulletWidget): boolean {
    return this.level === other.level;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-bullet-widget";
    span.setAttribute("data-bullet-level", String(this.level));
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class HorizontalRuleWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-hr-widget";
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class FootnoteRefWidget extends WidgetType {
  readonly label: string;
  readonly occ: number;

  constructor(label: string, occ: number) {
    super();
    this.label = label;
    this.occ = occ;
  }

  eq(other: FootnoteRefWidget): boolean {
    return this.label === other.label && this.occ === other.occ;
  }

  toDOM(): HTMLElement {
    const sup = document.createElement("sup");
    sup.className = "markdown-footnote-ref";
    sup.setAttribute("data-footnote-ref", this.label);
    sup.setAttribute("data-footnote-occ", String(this.occ));
    sup.setAttribute("data-footnote-ref-key", `${this.label}:${this.occ}`);
    sup.textContent = this.label;
    return sup;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

class TaskCheckboxWidget extends WidgetType {
  readonly checked: boolean;
  readonly markerPos: number;

  constructor(checked: boolean, markerPos: number) {
    super();
    this.checked = checked;
    this.markerPos = markerPos;
  }

  eq(other: TaskCheckboxWidget): boolean {
    return this.checked === other.checked && this.markerPos === other.markerPos;
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("span");
    box.className = "cm-md-task-checkbox";
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(this.checked));
    box.setAttribute("data-checked", String(this.checked));
    box.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (view.state.readOnly) return;
      const doc = view.state.doc;
      if (this.markerPos + 1 > doc.length) return;
      const currentChar = doc.sliceString(this.markerPos, this.markerPos + 1);
      const nextChar = currentChar === " " ? "x" : " ";
      view.dispatch({
        changes: { from: this.markerPos, to: this.markerPos + 1, insert: nextChar },
        userEvent: "input",
      });
    });
    return box;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class InlineMathWidget extends WidgetType {
  readonly latex: string;

  constructor(latex: string) {
    super();
    this.latex = latex;
  }

  eq(other: InlineMathWidget): boolean {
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

function computeTouchedMathKey(state: EditorState, mathBlocks: readonly BlockMathSpan[]): string {
  if (mathBlocks.length === 0) return "";
  const doc = state.doc;
  let key = "";
  for (let i = 0; i < mathBlocks.length; i += 1) {
    const block = mathBlocks[i];
    const startLineFrom = doc.line(block.startLine).from;
    const endLineTo = doc.line(block.endLine).to;
    if (selectionTouchesRange(state, startLineFrom, endLineTo)) {
      key = key ? `${key},${i}` : String(i);
    }
  }
  return key;
}

function buildBlockDecorationsFromStructure(
  state: EditorState,
  structure: LivePreviewStructure,
): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const doc = state.doc;

  for (const table of structure.tables) {
    ranges.push(
      Decoration.replace({
        widget: new TableWidget(table.raw, table.from, table.to),
        block: true,
      }).range(table.from, table.to),
    );
  }

  for (const cb of structure.fencedCodes) {
    ranges.push(
      Decoration.replace({
        widget: new CodeBlockHeaderWidget(cb.hasBody),
        block: true,
      }).range(cb.openLineFrom, cb.openLineTo),
    );
    ranges.push(
      Decoration.replace({
        widget: new CodeBlockFooterWidget(cb.hasBody),
        block: true,
      }).range(cb.closeLineFrom, cb.closeLineTo),
    );
  }

  for (const block of structure.mathBlocks) {
    const startLine = doc.line(block.startLine);
    const endLine = doc.line(block.endLine);
    if (selectionTouchesRange(state, startLine.from, endLine.to)) {
      if (block.isMultiline) {
        ranges.push(
          Decoration.replace({
            widget: new MathBlockHeaderWidget(),
            block: true,
          }).range(startLine.from, startLine.to),
        );
        ranges.push(
          Decoration.replace({
            widget: new MathBlockFooterPreviewWidget(block.latex, true),
            block: true,
          }).range(endLine.from, endLine.to),
        );
      } else {
        ranges.push(
          Decoration.widget({
            widget: new MathBlockFooterPreviewWidget(block.latex, false),
            block: true,
            side: 1,
          }).range(block.to),
        );
      }
    } else {
      ranges.push(
        Decoration.replace({
          widget: new BlockMathWidget(block.latex),
          block: true,
        }).range(block.from, block.to),
      );
    }
  }

  return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
}

interface LivePreviewBlockState {
  decorations: DecorationSet;
  structure: LivePreviewStructure;
  touchedMathKey: string;
  readOnly: boolean;
}

const livePreviewBlockField = StateField.define<LivePreviewBlockState>({
  create(state) {
    const structure = state.field(livePreviewStructureField);
    return {
      decorations: buildBlockDecorationsFromStructure(state, structure),
      structure,
      touchedMathKey: computeTouchedMathKey(state, structure.mathBlocks),
      readOnly: state.readOnly,
    };
  },
  update(prev, tr) {
    const structure = tr.state.field(livePreviewStructureField);
    const touchedMathKey = computeTouchedMathKey(tr.state, structure.mathBlocks);
    if (
      structure === prev.structure &&
      touchedMathKey === prev.touchedMathKey &&
      tr.state.readOnly === prev.readOnly
    ) {
      return prev;
    }
    return {
      decorations: buildBlockDecorationsFromStructure(tr.state, structure),
      structure,
      touchedMathKey,
      readOnly: tr.state.readOnly,
    };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

const syntaxMark = Decoration.mark({ class: "cm-md-syntax" });
const headingMark = Decoration.mark({ class: "cm-md-syntax cm-md-heading-mark" });
const strongMark = Decoration.mark({ class: "cm-md-strong" });
const emphasisMark = Decoration.mark({ class: "cm-md-emphasis" });
const strikeMark = Decoration.mark({ class: "cm-md-strike" });
const underlineMark = Decoration.mark({ class: "cm-md-underline" });
const inlineCodeMark = Decoration.mark({ class: "cm-md-inline-code" });
const linkUrlMark = Decoration.mark({ class: "cm-md-syntax cm-md-link-url" });
const footnoteLabelMark = Decoration.mark({ class: "cm-md-footnote-label" });
const footnoteDefLine = Decoration.line({ class: "cm-md-footnote-def-line" });
const footnoteDefEndLine = Decoration.line({ class: "cm-md-footnote-def-line cm-md-footnote-end" });
const blockquoteLine = Decoration.line({ class: "cm-md-blockquote" });
const blockEndLine = Decoration.line({ class: "cm-md-block-end" });
const hrBeforeTightLine = Decoration.line({ class: "cm-md-hr-before-tight" });
const hrAfterTightLine = Decoration.line({ class: "cm-md-hr-after-tight" });
const collapsedBlankLine = Decoration.line({ class: "cm-md-collapsed-blank" });
const listNumberMark = Decoration.mark({ class: "cm-md-list-number" });
const taskDoneMark = Decoration.mark({ class: "cm-md-task-done" });
const hrLine = Decoration.line({ class: "cm-md-hr-line" });
const mathInlineRawMark = Decoration.mark({ class: "cm-md-math-inline-raw" });
const mathBlockLine = Decoration.line({ class: "cm-md-math-block-line" });
const mathBlockSingleLine = Decoration.line({
  class: "cm-md-math-block-line cm-md-math-block-single",
});
const codeBlockLine = Decoration.line({ class: "cm-md-codeblock-line" });
const codeBlockNoWrapLine = Decoration.line({
  class: "cm-md-codeblock-line cm-md-codeblock-nowrap",
});
const codeBlockFirstLine = Decoration.line({ class: "cm-md-codeblock-line cm-md-codeblock-first" });
const codeBlockLastLine = Decoration.line({ class: "cm-md-codeblock-line cm-md-codeblock-last" });
const replaceHidden = Decoration.replace({});

function computeIndentDepth(leadingWhitespace: string): number {
  let cols = 0;
  for (let i = 0; i < leadingWhitespace.length; i += 1) {
    cols += leadingWhitespace.charCodeAt(i) === 9 ? 2 : 1;
  }
  return Math.min(6, Math.floor(cols / 2));
}

function parseLinkParts(raw: string, base: number) {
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
  if (raw.charCodeAt(closeBracket + 1) !== 40 /* ( */) return null;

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

function buildInlineDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const structure = state.field(livePreviewStructureField);
  const decos: Range<Decoration>[] = [];
  const handledTaskListMarks = new Set<number>();
  const inlineCodeRanges: Array<{ from: number; to: number }> = [];

  const tree = syntaxTree(state);
  const unwrappedCodeBlocks = state.field(codeBlockWrapField, false);

  // Style touched block math lines ONCE (outside the visibleRanges loop).
  const viewportFrom = view.viewport.from;
  const viewportTo = view.viewport.to;
  for (const block of structure.mathBlocks) {
    if (block.to < viewportFrom || block.from > viewportTo) continue;
    const startLineFrom = doc.line(block.startLine).from;
    const endLineTo = doc.line(block.endLine).to;
    if (!selectionTouchesRange(state, startLineFrom, endLineTo)) continue;

    if (!block.isMultiline) {
      const line = doc.line(block.startLine);
      decos.push(mathBlockSingleLine.range(line.from));
      if (block.innerFrom > block.from) {
        decos.push(replaceHidden.range(block.from, block.innerFrom));
      }
      if (block.innerTo > block.innerFrom) {
        appendLatexSyntaxDecorations(
          doc.sliceString(block.innerFrom, block.innerTo),
          block.innerFrom,
          decos,
        );
      }
      if (block.to > block.innerTo) {
        decos.push(replaceHidden.range(block.innerTo, block.to));
      }
    } else if (block.endLine >= block.startLine + 2) {
      for (let ln = block.startLine + 1; ln <= block.endLine - 1; ln += 1) {
        const line = doc.line(ln);
        decos.push(mathBlockLine.range(line.from));
        if (line.to >= viewportFrom && line.from <= viewportTo) {
          appendLatexSyntaxDecorations(line.text, line.from, decos);
        }
      }
    }
  }

  for (const visibleRange of view.visibleRanges) {
    tree.iterate({
      from: visibleRange.from,
      to: visibleRange.to,
      enter(node) {
        const { name, from, to } = node;

        // Track fenced code blocks so we can style lines & skip inline regex scans inside.
        if (name === "FencedCode") {
          const startLine = doc.lineAt(from);
          const endLine = doc.lineAt(to);

          const cb = parseClosedFencedCodeAt(doc, from, to);
          if (cb) {
            if (cb.hasBody) {
              const lineDeco = unwrappedCodeBlocks?.has(cb.openLineFrom)
                ? codeBlockNoWrapLine
                : codeBlockLine;
              for (let ln = cb.firstBodyLine; ln <= cb.lastBodyLine; ln += 1) {
                const line = doc.line(ln);
                decos.push(lineDeco.range(line.from));
              }
            }
            return false;
          }

          // Fallback for unclosed / malformed fenced code blocks so source stays editable.
          for (let ln = startLine.number; ln <= endLine.number; ln += 1) {
            const line = doc.line(ln);
            const isFirst = ln === startLine.number;
            const isLast = ln === endLine.number;
            decos.push(
              (isFirst ? codeBlockFirstLine : isLast ? codeBlockLastLine : codeBlockLine).range(
                line.from,
              ),
            );
            if (isFirst && line.to > line.from) {
              decos.push(syntaxMark.range(line.from, line.to));
            }
          }
          return false;
        }

        // Valid GFM tables are rendered in place by livePreviewBlockField's TableWidget.
        if (name === "Table") {
          const raw = doc.sliceString(from, to);
          if (isValidMarkdownTable(raw)) {
            return false;
          }
          return undefined;
        }

        // Top-level Paragraphs — add Winc block-bottom gap when followed tightly by another block.
        if (name === "Paragraph" && node.node.parent?.name === "Document") {
          const endLine = doc.lineAt(to);
          if (
            needsTightBlockEndGap(
              doc,
              endLine.number,
              structure.codeLines,
              structure.mathBlockLines,
            ) &&
            !structure.codeLines.has(endLine.number) &&
            !structure.mathBlockLines.has(endLine.number)
          ) {
            decos.push(blockEndLine.range(endLine.from));
          }
          return undefined;
        }

        // ATX Headings (# .. ######)
        if (name.startsWith("ATXHeading")) {
          const level = Number.parseInt(name.slice("ATXHeading".length), 10);
          if (level >= 1 && level <= 6) {
            const line = doc.lineAt(from);
            const topVariant = getHeadingTopVariant(
              doc,
              line.number,
              structure.codeLines,
              structure.mathBlockLines,
            );
            const topClass = `cm-md-heading-${topVariant}`;
            const bottomClass = needsTightBlockEndGap(
              doc,
              line.number,
              structure.codeLines,
              structure.mathBlockLines,
            )
              ? "cm-md-heading-before-block"
              : "cm-md-heading-before-blank";
            decos.push(
              Decoration.line({
                class: `cm-md-heading cm-md-heading-${level} ${topClass} ${bottomClass}`,
              }).range(line.from),
            );
            const headerMark = node.node.getChild("HeaderMark");
            if (headerMark) {
              const markEnd =
                headerMark.to < line.to && doc.sliceString(headerMark.to, headerMark.to + 1) === " "
                  ? headerMark.to + 1
                  : headerMark.to;
              const active = selectionTouchesRange(state, line.from, line.to);
              if (markEnd > headerMark.from) {
                decos.push((active ? headingMark : replaceHidden).range(headerMark.from, markEnd));
              }
            }
          }
          return undefined;
        }

        // Horizontal Rule (--- / *** / ___) — fixed height prevents jump on reveal!
        if (name === "HorizontalRule") {
          const line = doc.lineAt(from);
          decos.push(hrLine.range(line.from));
          if (isHrBeforeTight(doc, line.number, structure.codeLines, structure.mathBlockLines)) {
            decos.push(hrBeforeTightLine.range(line.from));
          }
          if (isHrAfterTight(doc, line.number, structure.codeLines, structure.mathBlockLines)) {
            decos.push(hrAfterTightLine.range(line.from));
          }
          const active = selectionTouchesRange(state, line.from, line.to);
          if (active) {
            if (line.to > line.from) {
              decos.push(syntaxMark.range(line.from, line.to));
            }
          } else if (line.to > line.from) {
            decos.push(
              Decoration.replace({
                widget: new HorizontalRuleWidget(),
              }).range(line.from, line.to),
            );
          }
          return false;
        }

        // Blockquotes
        if (name === "Blockquote") {
          const startLine = doc.lineAt(from);
          const endLine = doc.lineAt(to);
          for (let ln = startLine.number; ln <= endLine.number; ln += 1) {
            const line = doc.line(ln);
            decos.push(blockquoteLine.range(line.from));
          }
          if (
            node.node.parent?.name === "Document" &&
            needsTightBlockEndGap(
              doc,
              endLine.number,
              structure.codeLines,
              structure.mathBlockLines,
            )
          ) {
            decos.push(blockEndLine.range(endLine.from));
          }
          return undefined;
        }

        if (name === "QuoteMark") {
          const line = doc.lineAt(from);
          const markEnd = to < line.to && doc.sliceString(to, to + 1) === " " ? to + 1 : to;
          const active = selectionTouchesRange(state, line.from, line.to);
          if (markEnd > from) {
            decos.push((active ? syntaxMark : replaceHidden).range(from, markEnd));
          }
          return false;
        }

        // Top-level list bottom spacing when followed tightly by a non-list block.
        if (
          (name === "BulletList" || name === "OrderedList") &&
          node.node.parent?.name === "Document"
        ) {
          const endLine = doc.lineAt(to);
          if (
            needsTightBlockEndGap(
              doc,
              endLine.number,
              structure.codeLines,
              structure.mathBlockLines,
            )
          ) {
            decos.push(blockEndLine.range(endLine.from));
          }
          return undefined;
        }

        // Task list items
        if (name === "Task") {
          const line = doc.lineAt(from);
          const taskMatch = /^(\s*)([-*+]\s+\[)([ xX])(\]\s?)/.exec(line.text);
          if (taskMatch) {
            const depth = computeIndentDepth(taskMatch[1]);
            const prefixFrom = line.from;
            const markerStart = line.from + taskMatch[1].length;
            const prefixTo =
              markerStart + taskMatch[2].length + taskMatch[3].length + taskMatch[4].length;
            const markerPos = markerStart + taskMatch[2].length;
            const isChecked = taskMatch[3] !== " ";
            const listMarkNode = node.node.parent?.getChild("ListMark");
            if (listMarkNode) {
              handledTaskListMarks.add(listMarkNode.from);
            }
            decos.push(
              Decoration.line({
                class: "cm-md-list-line cm-md-task-line",
                attributes: { style: `--cm-list-depth: ${depth}` },
              }).range(line.from),
            );
            const touchingMarker = selectionTouchesRange(state, prefixFrom, prefixTo);
            if (touchingMarker) {
              decos.push(syntaxMark.range(prefixFrom, prefixTo));
            } else {
              decos.push(
                Decoration.replace({
                  widget: new TaskCheckboxWidget(isChecked, markerPos),
                }).range(prefixFrom, prefixTo),
              );
            }
            if (isChecked && prefixTo < line.to) {
              decos.push(taskDoneMark.range(prefixTo, line.to));
            }
          }
          return undefined;
        }

        // Non-task list marks
        if (name === "ListMark") {
          if (handledTaskListMarks.has(from)) return false;
          const line = doc.lineAt(from);
          if (/^\s*[-*+]\s+\[[ xX]\]/.test(line.text)) return false;
          const text = doc.sliceString(from, to);
          if (text === "-" || text === "*" || text === "+") {
            let bulletNesting = 0;
            for (let anc = node.node.parent; anc; anc = anc.parent) {
              if (anc.name === "BulletList") bulletNesting += 1;
            }
            const bulletLevel = Math.max(0, Math.min(2, bulletNesting - 1));
            const bulletMatch = /^(\s*)([-*+])(\s+)/.exec(line.text);
            if (bulletMatch) {
              const depth = computeIndentDepth(bulletMatch[1]);
              const markWithSpaceTo = line.from + bulletMatch[0].length;
              decos.push(
                Decoration.line({
                  class: "cm-md-list-line cm-md-bullet-line",
                  attributes: { style: `--cm-list-depth: ${depth}` },
                }).range(line.from),
              );
              const touching = selectionTouchesRange(state, line.from, markWithSpaceTo);
              if (touching) {
                decos.push(syntaxMark.range(line.from, markWithSpaceTo));
              } else {
                decos.push(
                  Decoration.replace({
                    widget: new BulletWidget(bulletLevel),
                  }).range(line.from, markWithSpaceTo),
                );
              }
            } else {
              const touching = selectionTouchesRange(state, from, to);
              if (touching) {
                decos.push(syntaxMark.range(from, to));
              } else {
                decos.push(
                  Decoration.replace({
                    widget: new BulletWidget(bulletLevel),
                  }).range(from, to),
                );
              }
            }
          } else {
            const orderedMatch = /^(\s*)(\d+[.)])(\s+)/.exec(line.text);
            if (orderedMatch) {
              const depth = computeIndentDepth(orderedMatch[1]);
              const indentEnd = line.from + orderedMatch[1].length;
              decos.push(
                Decoration.line({
                  class: "cm-md-list-line cm-md-ordered-line",
                  attributes: { style: `--cm-list-depth: ${depth}` },
                }).range(line.from),
              );
              if (indentEnd > line.from && !selectionTouchesRange(state, line.from, indentEnd)) {
                decos.push(replaceHidden.range(line.from, indentEnd));
              }
            }
            decos.push(listNumberMark.range(from, to));
          }
          return false;
        }

        // Skip inline Markdown syntax decorations inside LaTeX math block lines so raw source stays intact.
        if (
          (name === "StrongEmphasis" ||
            name === "Emphasis" ||
            name === "Strikethrough" ||
            name === "InlineCode" ||
            name === "Link") &&
          structure.mathBlockLines.has(doc.lineAt(from).number) &&
          structure.mathBlockLines.has(doc.lineAt(to).number)
        ) {
          return false;
        }

        // StrongEmphasis (**text** or __text__)
        if (name === "StrongEmphasis") {
          const touching = selectionTouchesRange(state, from, to);
          const marks = node.node.getChildren("EmphasisMark");
          const innerFrom = marks[0] ? marks[0].to : from;
          const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
          if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
            decos.push(strongMark.range(innerFrom, innerTo));
          }
          for (const mark of marks) {
            if (
              mark.to > mark.from &&
              doc.lineAt(mark.from).number === doc.lineAt(mark.to).number
            ) {
              decos.push((touching ? syntaxMark : replaceHidden).range(mark.from, mark.to));
            }
          }
          return undefined;
        }

        // Emphasis (*text* or _text_)
        if (name === "Emphasis") {
          const touching = selectionTouchesRange(state, from, to);
          const marks = node.node.getChildren("EmphasisMark");
          const innerFrom = marks[0] ? marks[0].to : from;
          const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
          if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
            decos.push(emphasisMark.range(innerFrom, innerTo));
          }
          for (const mark of marks) {
            if (
              mark.to > mark.from &&
              doc.lineAt(mark.from).number === doc.lineAt(mark.to).number
            ) {
              decos.push((touching ? syntaxMark : replaceHidden).range(mark.from, mark.to));
            }
          }
          return undefined;
        }

        // Strikethrough (~~text~~)
        if (name === "Strikethrough") {
          const touching = selectionTouchesRange(state, from, to);
          const marks = node.node.getChildren("StrikethroughMark");
          const innerFrom = marks[0] ? marks[0].to : from;
          const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
          if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
            decos.push(strikeMark.range(innerFrom, innerTo));
          }
          for (const mark of marks) {
            if (
              mark.to > mark.from &&
              doc.lineAt(mark.from).number === doc.lineAt(mark.to).number
            ) {
              decos.push((touching ? syntaxMark : replaceHidden).range(mark.from, mark.to));
            }
          }
          return undefined;
        }

        // InlineCode (`code`)
        if (name === "InlineCode") {
          inlineCodeRanges.push({ from, to });
          const touching = selectionTouchesRange(state, from, to);
          const marks = node.node.getChildren("CodeMark");
          const innerFrom = marks[0] ? marks[0].to : from;
          const innerTo = marks[marks.length - 1] ? marks[marks.length - 1].from : to;
          if (innerTo > innerFrom && doc.lineAt(innerFrom).number === doc.lineAt(innerTo).number) {
            decos.push(inlineCodeMark.range(innerFrom, innerTo));
          }
          for (const mark of marks) {
            if (
              mark.to > mark.from &&
              doc.lineAt(mark.from).number === doc.lineAt(mark.to).number
            ) {
              decos.push((touching ? syntaxMark : replaceHidden).range(mark.from, mark.to));
            }
          }
          return false;
        }

        // Inline Link ([text](url))
        if (name === "Link") {
          if (doc.lineAt(from).number !== doc.lineAt(to).number) return undefined;
          // Ignore image links (`![alt](src)`).
          if (from > 0 && doc.sliceString(from - 1, from) === "!") return false;
          const raw = doc.sliceString(from, to);
          const parts = parseLinkParts(raw, from);
          if (!parts) return undefined;
          const touching = selectionTouchesRange(state, from, to);
          if (parts.labelTo > parts.labelFrom) {
            decos.push(
              Decoration.mark({
                class: "cm-md-link",
                attributes: { "data-md-href": parts.href },
              }).range(parts.labelFrom, parts.labelTo),
            );
          }
          if (touching) {
            decos.push(syntaxMark.range(parts.openBracketFrom, parts.openBracketTo));
            decos.push(
              syntaxMark.range(
                parts.closeBracketAndOpenParenFrom,
                parts.closeBracketAndOpenParenTo,
              ),
            );
            if (parts.urlTo > parts.urlFrom) {
              decos.push(linkUrlMark.range(parts.urlFrom, parts.urlTo));
            }
            decos.push(syntaxMark.range(parts.closeParenFrom, parts.closeParenTo));
          } else {
            decos.push(replaceHidden.range(parts.openBracketFrom, parts.openBracketTo));
            decos.push(replaceHidden.range(parts.closeBracketAndOpenParenFrom, parts.closeParenTo));
          }
          return undefined;
        }

        return undefined;
      },
    });

    // Lightweight line scan for `<u>...</u>`, inline math `$...$`, and footnotes outside code/math blocks.
    const startLineNum = doc.lineAt(visibleRange.from).number;
    const endLineNum = doc.lineAt(visibleRange.to).number;
    const isInsideInlineCode = (absPos: number) =>
      inlineCodeRanges.some((r) => absPos >= r.from && absPos < r.to);

    const activeEmptyLine = getActiveEmptyCaretLine(state);
    const trailingCollapsedForActive = getTrailingCollapsedLineForActiveEmpty(
      doc,
      activeEmptyLine,
      structure.codeLines,
      structure.mathBlockLines,
    );

    for (let ln = startLineNum; ln <= endLineNum; ln += 1) {
      if (structure.codeLines.has(ln) || structure.mathBlockLines.has(ln)) continue;
      if (ln === trailingCollapsedForActive) {
        decos.push(collapsedBlankLine.range(doc.line(ln).from));
        continue;
      }
      if (
        isCollapsedSeparatorBlankLineInDoc(doc, ln, structure.codeLines, structure.mathBlockLines)
      ) {
        if (ln !== activeEmptyLine) {
          decos.push(collapsedBlankLine.range(doc.line(ln).from));
          continue;
        }
      }
      const line = doc.line(ln);
      const text = line.text;

      // Visible empty paragraph — mirror non-empty paragraph bottom gap to prevent vertical jump.
      // Only add block-end gap when separated by a blank line or followed by a block starter;
      // if immediately followed by plain text (`A\n\n\nC`), typing merges into a soft break.
      if (text.trim().length === 0) {
        const nextLineIsBlank = ln < doc.lines && isBlankLine(doc, ln + 1);
        const nextLineIsBlockStarter =
          ln < doc.lines &&
          (/^\s*(?:[-*+]\s|\d+[.)]\s|>|```|~~~|\$\$|\|)/.test(doc.line(ln + 1).text) ||
            structure.codeLines.has(ln + 1) ||
            structure.mathBlockLines.has(ln + 1));
        if (
          (nextLineIsBlank || nextLineIsBlockStarter) &&
          needsTightBlockEndGap(doc, ln, structure.codeLines, structure.mathBlockLines)
        ) {
          decos.push(blockEndLine.range(line.from));
        }
        continue;
      }

      // Footnote definitions (`[^label]: ...`)
      const fnDefMatch = /^(\[\^[^\]\s]+\]:)/.exec(text);
      if (fnDefMatch) {
        const nextVisible = getNextVisibleLineNumber(
          doc,
          ln,
          structure.codeLines,
          structure.mathBlockLines,
        );
        const isTightAfter = nextVisible !== null;
        decos.push((isTightAfter ? footnoteDefEndLine : footnoteDefLine).range(line.from));
        decos.push(syntaxMark.range(line.from, line.from + fnDefMatch[1].length));
      }

      // Inline LaTeX math (`$...$`)
      if (text.includes("$")) {
        const inlineMathSpans = findInlineMathSpansOnLine(text, line.from);
        for (const span of inlineMathSpans) {
          if (isInsideInlineCode(span.from)) continue;
          const touching = selectionTouchesRange(state, span.from, span.to);
          if (touching) {
            decos.push(syntaxMark.range(span.from, span.from + 1));
            if (span.to - 1 > span.from + 1) {
              decos.push(mathInlineRawMark.range(span.from + 1, span.to - 1));
              appendLatexSyntaxDecorations(
                text.slice(span.from - line.from + 1, span.to - line.from - 1),
                span.from + 1,
                decos,
              );
            }
            decos.push(syntaxMark.range(span.to - 1, span.to));
          } else {
            decos.push(
              Decoration.replace({
                widget: new InlineMathWidget(span.latex),
              }).range(span.from, span.to),
            );
          }
        }
      }

      // Underline HTML (`<u>...</u>`)
      if (text.includes("<u>")) {
        const underlineRegex = /<u>([^<\n]*)<\/u>/g;
        let uMatch = underlineRegex.exec(text);
        while (uMatch !== null) {
          const uFrom = line.from + uMatch.index;
          const uTo = uFrom + uMatch[0].length;
          if (!isInsideInlineCode(uFrom)) {
            const innerFrom = uFrom + 3;
            const innerTo = uTo - 4;
            const touching = selectionTouchesRange(state, uFrom, uTo);
            if (innerTo > innerFrom) {
              decos.push(underlineMark.range(innerFrom, innerTo));
            }
            decos.push((touching ? syntaxMark : replaceHidden).range(uFrom, innerFrom));
            decos.push((touching ? syntaxMark : replaceHidden).range(innerTo, uTo));
          }
          uMatch = underlineRegex.exec(text);
        }
      }

      // Footnote references (`[^label]` not followed by `:`)
      if (text.includes("[^")) {
        const fnRefRegex = /\[\^([^\]\s]+)\](?!:)/g;
        let fMatch = fnRefRegex.exec(text);
        while (fMatch !== null) {
          const fFrom = line.from + fMatch.index;
          const fTo = fFrom + fMatch[0].length;
          if (!isInsideInlineCode(fFrom)) {
            const label = fMatch[1];
            const occ = structure.footnoteRefOccurrences.get(fFrom) ?? 0;
            const touching = selectionTouchesRange(state, fFrom, fTo);
            if (touching) {
              decos.push(syntaxMark.range(fFrom, fFrom + 2));
              decos.push(footnoteLabelMark.range(fFrom + 2, fTo - 1));
              decos.push(syntaxMark.range(fTo - 1, fTo));
            } else {
              decos.push(
                Decoration.replace({
                  widget: new FootnoteRefWidget(label, occ),
                }).range(fFrom, fTo),
              );
            }
          }
          fMatch = fnRefRegex.exec(text);
        }
      }
    }
  }

  return decos.length > 0 ? Decoration.set(decos, true) : Decoration.none;
}

const PLAIN_LINE_MARKDOWN_RE = /[*_~`[$<#>-]|^\s*\d+[.)]\s/;

const livePreviewInlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildInlineDecorations(view);
    }

    update(update: ViewUpdate) {
      const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
      const wrapChanged =
        update.startState.field(codeBlockWrapField, false) !==
        update.state.field(codeBlockWrapField, false);
      if (
        !update.docChanged &&
        !update.viewportChanged &&
        !treeChanged &&
        !wrapChanged &&
        update.selectionSet
      ) {
        const prevRanges = update.startState.selection.ranges;
        const nextRanges = update.state.selection.ranges;
        if (
          prevRanges.length === 1 &&
          nextRanges.length === 1 &&
          prevRanges[0].empty &&
          nextRanges[0].empty
        ) {
          const doc = update.state.doc;
          const prevLine = doc.lineAt(prevRanges[0].head);
          const nextLine = doc.lineAt(nextRanges[0].head);
          if (prevLine.number === nextLine.number) {
            const structure = update.state.field(livePreviewStructureField);
            if (
              !structure.codeLines.has(nextLine.number) &&
              !structure.mathBlockLines.has(nextLine.number) &&
              !PLAIN_LINE_MARKDOWN_RE.test(nextLine.text)
            ) {
              return;
            }
          }
        }
      }

      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        treeChanged ||
        wrapChanged
      ) {
        this.decorations = buildInlineDecorations(update.view);
      }
    }
  },
  {
    decorations: (value) => value.decorations,
  },
);

export function isLivePreviewState(state: EditorState): boolean {
  return state.field(livePreviewBlockField, false) !== undefined;
}

export function getLivePreviewMathBlocks(state: EditorState): readonly BlockMathSpan[] {
  return state.field(livePreviewStructureField, false)?.mathBlocks ?? [];
}

export function isLivePreviewCollapsedBlankLine(state: EditorState, lineNumber: number): boolean {
  const structure = state.field(livePreviewStructureField, false);
  if (!structure) return false;
  if (state.field(activeTrailingBlankGutterField, false)?.trailingLine === lineNumber) {
    return true;
  }
  return isCollapsedSeparatorBlankLineInDoc(
    state.doc,
    lineNumber,
    structure.codeLines,
    structure.mathBlockLines,
  );
}

const tableGutterCleanups = new WeakMap<Node, () => void>();

class TableLineNumberMarker extends GutterMarker {
  readonly startLine: number;
  readonly rowCount: number;
  readonly tableFrom: number;
  readonly elementClass = "cm-md-gutter-table";

  constructor(startLine: number, rowCount: number, tableFrom: number) {
    super();
    this.startLine = startLine;
    this.rowCount = rowCount;
    this.tableFrom = tableFrom;
  }

  eq(other: TableLineNumberMarker): boolean {
    return (
      this.startLine === other.startLine &&
      this.rowCount === other.rowCount &&
      this.tableFrom === other.tableFrom
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement("div");
    container.className = "cm-md-gutter-table-lines";

    const rowEls: HTMLSpanElement[] = [];
    for (let rowIdx = 0; rowIdx < this.rowCount; rowIdx += 1) {
      const span = document.createElement("span");
      span.className = "cm-md-gutter-table-row";
      const lineNum = rowIdx === 0 ? this.startLine : this.startLine + 1 + rowIdx;
      span.textContent = String(lineNum);
      rowEls.push(span);
      container.appendChild(span);
    }

    let observer: ResizeObserver | null = null;
    let rafId: number | null = null;
    let disposed = false;

    const findWrap = () =>
      view.dom.querySelector<HTMLElement>(
        `.cm-md-table-widget-wrap[data-table-from="${this.tableFrom}"]`,
      );

    const alignRows = () => {
      if (disposed) return;
      const wrap = findWrap();
      if (!wrap) return;
      const table = wrap.querySelector("table");
      if (!table) return;

      const wrapRect = wrap.getBoundingClientRect();
      if (wrapRect.height === 0) return;

      const trs = table.querySelectorAll<HTMLTableRowElement>("thead > tr, tbody > tr");
      for (let i = 0; i < rowEls.length; i += 1) {
        const span = rowEls[i];
        const tr = trs[i];
        if (!tr) {
          span.style.display = "none";
          continue;
        }
        const trRect = tr.getBoundingClientRect();
        span.style.display = "";
        span.style.top = `${trRect.top - wrapRect.top}px`;
        span.style.height = `${trRect.height}px`;
      }

      if (!observer && typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          if (rafId !== null) window.cancelAnimationFrame(rafId);
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            alignRows();
          });
        });
        observer.observe(table);
      }
    };

    alignRows();
    if (!observer) {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        alignRows();
      });
    }

    tableGutterCleanups.set(container, () => {
      disposed = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      observer?.disconnect();
      observer = null;
    });

    return container;
  }

  destroy(dom: Node): void {
    tableGutterCleanups.get(dom)?.();
    tableGutterCleanups.delete(dom);
  }
}

class BlockWidgetLineNumberMarker extends GutterMarker {
  readonly lineNumber: string;
  readonly elementClass: string;

  constructor(lineNumber: string, elementClass: string) {
    super();
    this.lineNumber = lineNumber;
    this.elementClass = elementClass;
  }

  eq(other: BlockWidgetLineNumberMarker): boolean {
    return this.lineNumber === other.lineNumber && this.elementClass === other.elementClass;
  }

  toDOM(): Node {
    return document.createTextNode(this.lineNumber);
  }
}

const blockWidgetLineNumberExtension = lineNumberWidgetMarker.of((view, widget, block) => {
  if (widget instanceof TableWidget) {
    const startLine = view.state.doc.lineAt(block.from).number;
    return new TableLineNumberMarker(startLine, widget.rowCount, widget.from);
  }
  if (widget instanceof BlockMathWidget) {
    const lineNum = view.state.doc.lineAt(block.from).number;
    return new BlockWidgetLineNumberMarker(String(lineNum), "cm-md-gutter-math");
  }
  return null;
});

export function createLivePreviewExtension(): Extension {
  return [
    codeBlockWrapField,
    activeTableCellAnchorField,
    livePreviewStructureField,
    activeTrailingBlankGutterField,
    livePreviewBlockField,
    livePreviewInlinePlugin,
    blockWidgetLineNumberExtension,
    liveCodeBlockGuard,
    createLiveMathBlockGuard(getLivePreviewMathBlocks),
  ];
}
