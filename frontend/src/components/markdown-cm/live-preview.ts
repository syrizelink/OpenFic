import { syntaxTree } from "@codemirror/language";
import { StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

import {
  findBlockMathSpansInText,
  findInlineMathSpansOnLine,
  renderLatexIntoElement,
} from "../markdown-math";
import { isValidMarkdownTable } from "./table-utils";
import { TableWidget } from "./table-widget";

function collectFencedCodeLineNumbers(state: EditorState): Set<number> {
  const lines = new Set<number>();
  const doc = state.doc;
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "FencedCode") return undefined;
      const startLine = doc.lineAt(node.from).number;
      const endLine = doc.lineAt(node.to).number;
      for (let ln = startLine; ln <= endLine; ln += 1) {
        lines.add(ln);
      }
      return false;
    },
  });
  return lines;
}

function selectionTouchesRange(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-md-bullet-widget";
    span.textContent = "•";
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

class CodeFenceWidget extends WidgetType {
  readonly lang: string;

  constructor(lang: string) {
    super();
    this.lang = lang;
  }

  eq(other: CodeFenceWidget): boolean {
    return this.lang === other.lang;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = this.lang ? "cm-md-codeblock-lang" : "cm-md-codeblock-cap";
    span.setAttribute("aria-hidden", "true");
    if (this.lang) {
      span.textContent = this.lang;
    }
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

class BlockMathWidget extends WidgetType {
  readonly latex: string;
  readonly innerFrom: number;

  constructor(latex: string, innerFrom: number) {
    super();
    this.latex = latex;
    this.innerFrom = innerFrom;
  }

  get estimatedHeight(): number {
    return 64;
  }

  eq(other: BlockMathWidget): boolean {
    return this.latex === other.latex && this.innerFrom === other.innerFrom;
  }

  toDOM(view: EditorView): HTMLElement {
    const div = document.createElement("div");
    div.className = "cm-md-math-block-widget";
    renderLatexIntoElement(div, this.latex, true);
    div.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({
        selection: { anchor: this.innerFrom },
        scrollIntoView: true,
      });
      view.focus();
    });
    return div;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class BlockMathPreviewWidget extends WidgetType {
  readonly latex: string;

  constructor(latex: string) {
    super();
    this.latex = latex;
  }

  get estimatedHeight(): number {
    return 56;
  }

  eq(other: BlockMathPreviewWidget): boolean {
    return this.latex === other.latex;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-math-preview";
    const inner = document.createElement("div");
    inner.className = "cm-md-math-preview__content";
    renderLatexIntoElement(inner, this.latex, true);
    wrap.appendChild(inner);
    return wrap;
  }

  updateDOM(dom: HTMLElement): boolean {
    const inner = dom.querySelector<HTMLElement>(".cm-md-math-preview__content");
    if (!inner) return false;
    renderLatexIntoElement(inner, this.latex, true);
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildBlockDecorations(state: EditorState): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const doc = state.doc;

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "Table") return undefined;
      const raw = doc.sliceString(node.from, node.to);
      if (!isValidMarkdownTable(raw)) {
        return false;
      }
      ranges.push(
        Decoration.replace({
          widget: new TableWidget(raw, node.from, node.to),
          block: true,
        }).range(node.from, node.to),
      );
      return false;
    },
  });

  const codeLines = collectFencedCodeLineNumbers(state);
  const mathBlocks = findBlockMathSpansInText(doc.toString(), codeLines);
  for (const block of mathBlocks) {
    const startLineFrom = doc.line(block.startLine).from;
    const endLineTo = doc.line(block.endLine).to;
    if (selectionTouchesRange(state, startLineFrom, endLineTo)) {
      // Winc `raw_with_preview`: keep raw source lines editable and render live preview below.
      ranges.push(
        Decoration.widget({
          widget: new BlockMathPreviewWidget(block.latex),
          block: true,
          side: 1,
        }).range(block.to),
      );
    } else {
      ranges.push(
        Decoration.replace({
          widget: new BlockMathWidget(block.latex, block.innerFrom),
          block: true,
        }).range(block.from, block.to),
      );
    }
  }

  return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
}

const livePreviewBlockField = StateField.define<DecorationSet>({
  create(state) {
    return buildBlockDecorations(state);
  },
  update(decorations, tr) {
    if (!tr.docChanged && !tr.selection && syntaxTree(tr.startState) === syntaxTree(tr.state)) {
      return decorations;
    }
    return buildBlockDecorations(tr.state);
  },
  provide: (field) => EditorView.decorations.from(field),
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
const blockquoteLine = Decoration.line({ class: "cm-md-blockquote" });
const listNumberMark = Decoration.mark({ class: "cm-md-list-number" });
const taskDoneMark = Decoration.mark({ class: "cm-md-task-done" });
const hrLine = Decoration.line({ class: "cm-md-hr-line" });
const mathInlineRawMark = Decoration.mark({ class: "cm-md-math-inline-raw" });
const mathBlockLine = Decoration.line({ class: "cm-md-math-block-line" });
const mathBlockFirstLine = Decoration.line({
  class: "cm-md-math-block-line cm-md-math-block-first",
});
const mathBlockLastLine = Decoration.line({
  class: "cm-md-math-block-line cm-md-math-block-last",
});
const mathBlockSingleLine = Decoration.line({
  class: "cm-md-math-block-line cm-md-math-block-first cm-md-math-block-last",
});
const codeBlockLine = Decoration.line({ class: "cm-md-codeblock-line" });
const codeBlockFirstLine = Decoration.line({ class: "cm-md-codeblock-line cm-md-codeblock-first" });
const codeBlockLastLine = Decoration.line({ class: "cm-md-codeblock-line cm-md-codeblock-last" });
const codeBlockFirstFenceCap = Decoration.line({
  class: "cm-md-codeblock-line cm-md-codeblock-first cm-md-codeblock-fence-cap",
});
const codeBlockLastFenceCap = Decoration.line({
  class: "cm-md-codeblock-line cm-md-codeblock-last cm-md-codeblock-fence-cap",
});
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
  const decos: Range<Decoration>[] = [];
  const handledTaskListMarks = new Set<number>();
  const codeBlockLines = new Set<number>();
  const inlineCodeRanges: Array<{ from: number; to: number }> = [];
  const fnOccCounts = new Map<string, number>();

  const tree = syntaxTree(state);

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
          for (let ln = startLine.number; ln <= endLine.number; ln += 1) {
            codeBlockLines.add(ln);
            const line = doc.line(ln);
            const isFirst = ln === startLine.number;
            const isLast = ln === endLine.number;
            const isClosingFence = !isFirst && isLast && /^\s*(?:`{3,}|~{3,})\s*$/.test(line.text);
            const isFenceLine = isFirst || isClosingFence;
            const lineActive = selectionTouchesRange(state, line.from, line.to);

            if (isFenceLine && !lineActive) {
              decos.push(
                (isFirst ? codeBlockFirstFenceCap : codeBlockLastFenceCap).range(line.from),
              );
              if (line.to > line.from) {
                if (isFirst) {
                  const langMatch = /^\s*(?:`{3,}|~{3,})\s*([^\s`~]*)/.exec(line.text);
                  const lang = langMatch?.[1] ?? "";
                  decos.push(
                    Decoration.replace({
                      widget: new CodeFenceWidget(lang),
                    }).range(line.from, line.to),
                  );
                } else {
                  decos.push(replaceHidden.range(line.from, line.to));
                }
              }
            } else {
              decos.push(
                (isFirst ? codeBlockFirstLine : isLast ? codeBlockLastLine : codeBlockLine).range(
                  line.from,
                ),
              );
              if (isFenceLine && line.to > line.from) {
                decos.push(syntaxMark.range(line.from, line.to));
              }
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

        // ATX Headings (# .. ######)
        if (name.startsWith("ATXHeading")) {
          const level = Number.parseInt(name.slice("ATXHeading".length), 10);
          if (level >= 1 && level <= 6) {
            const line = doc.lineAt(from);
            decos.push(
              Decoration.line({
                class: `cm-md-heading cm-md-heading-${level}`,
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
                    widget: new BulletWidget(),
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
                    widget: new BulletWidget(),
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

    // Style touched block math lines and mark their `$$` delimiters.
    const docCodeLines = collectFencedCodeLineNumbers(state);
    const mathBlocks = findBlockMathSpansInText(doc.toString(), docCodeLines);
    const mathBlockLines = new Set<number>();
    for (const block of mathBlocks) {
      for (let ln = block.startLine; ln <= block.endLine; ln += 1) {
        mathBlockLines.add(ln);
      }
      if (block.to < visibleRange.from || block.from > visibleRange.to) continue;
      const startLineFrom = doc.line(block.startLine).from;
      const endLineTo = doc.line(block.endLine).to;
      if (!selectionTouchesRange(state, startLineFrom, endLineTo)) continue;

      if (!block.isMultiline) {
        const line = doc.line(block.startLine);
        decos.push(mathBlockSingleLine.range(line.from));
        const openIdx = line.text.indexOf("$$");
        if (openIdx !== -1) {
          decos.push(syntaxMark.range(line.from + openIdx, line.from + openIdx + 2));
        }
        const closeIdx = line.text.lastIndexOf("$$");
        if (closeIdx > openIdx + 1) {
          decos.push(syntaxMark.range(line.from + closeIdx, line.from + closeIdx + 2));
        }
      } else {
        for (let ln = block.startLine; ln <= block.endLine; ln += 1) {
          const line = doc.line(ln);
          const isFirst = ln === block.startLine;
          const isLast = ln === block.endLine;
          decos.push(
            (isFirst ? mathBlockFirstLine : isLast ? mathBlockLastLine : mathBlockLine).range(
              line.from,
            ),
          );
          if ((isFirst || isLast) && line.to > line.from) {
            decos.push(syntaxMark.range(line.from, line.to));
          }
        }
      }
    }

    // Lightweight line scan for `<u>...</u>`, inline math `$...$`, and footnotes outside code/math blocks.
    const startLineNum = doc.lineAt(visibleRange.from).number;
    const endLineNum = doc.lineAt(visibleRange.to).number;
    const isInsideInlineCode = (absPos: number) =>
      inlineCodeRanges.some((r) => absPos >= r.from && absPos < r.to);

    for (let ln = startLineNum; ln <= endLineNum; ln += 1) {
      if (codeBlockLines.has(ln) || mathBlockLines.has(ln)) continue;
      const line = doc.line(ln);
      const text = line.text;

      // Footnote definitions (`[^label]: ...`)
      const fnDefMatch = /^(\[\^[^\]\s]+\]:)/.exec(text);
      if (fnDefMatch) {
        decos.push(footnoteDefLine.range(line.from));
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
            const occ = fnOccCounts.get(label) ?? 0;
            fnOccCounts.set(label, occ + 1);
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

const livePreviewInlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildInlineDecorations(view);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.decorations = buildInlineDecorations(update.view);
      }
    }
  },
  {
    decorations: (value) => value.decorations,
  },
);

export function createLivePreviewExtension(): Extension {
  return [livePreviewBlockField, livePreviewInlinePlugin];
}
