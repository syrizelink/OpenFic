import { syntaxTree } from "@codemirror/language";
import { Annotation, EditorState, type Range, type Text } from "@codemirror/state";
import {
  Decoration,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type EditorView,
  type ViewUpdate,
} from "@codemirror/view";

import {
  findBlockMathSpansInDoc,
  findInlineMathSpansOnLine,
  renderLatexIntoElement,
  type BlockMathSpan,
} from "../markdown-math";
import { remoteSyncAnnotation } from "./content-limit";

export const mathBlockInternalAnnotation = Annotation.define<boolean>();

const texCommentMark = Decoration.mark({ class: "cm-tex-comment" });
const texKeywordMark = Decoration.mark({ class: "cm-tex-keyword" });
const texCommandMark = Decoration.mark({ class: "cm-tex-command" });
const texEnvMark = Decoration.mark({ class: "cm-tex-type" });
const texBracketMark = Decoration.mark({ class: "cm-tex-bracket" });
const texOperatorMark = Decoration.mark({ class: "cm-tex-operator" });
const texNumberMark = Decoration.mark({ class: "cm-tex-number" });

const TEX_KEYWORDS = new Set([
  "begin",
  "end",
  "left",
  "right",
  "displaystyle",
  "textstyle",
  "scriptstyle",
  "limits",
  "nolimits",
  "middle",
  "big",
  "Big",
  "bigg",
  "Bigg",
]);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

export function appendLatexSyntaxDecorations(
  text: string,
  baseOffset: number,
  decos: Range<Decoration>[],
): void {
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text.charCodeAt(i);

    // Comment (`%` to end of line)
    if (ch === 37 /* % */) {
      decos.push(texCommentMark.range(baseOffset + i, baseOffset + len));
      return;
    }

    // Control sequence (`\cmd` or `\symbol`)
    if (ch === 92 /* \ */) {
      if (i + 1 >= len) {
        decos.push(texCommandMark.range(baseOffset + i, baseOffset + i + 1));
        break;
      }
      const next = text.charCodeAt(i + 1);
      if (isAsciiLetter(next) || next === 64 /* @ */) {
        let end = i + 2;
        while (end < len && (isAsciiLetter(text.charCodeAt(end)) || text.charCodeAt(end) === 64)) {
          end += 1;
        }
        const cmd = text.slice(i + 1, end);
        const isKeyword = TEX_KEYWORDS.has(cmd);
        decos.push(
          (isKeyword ? texKeywordMark : texCommandMark).range(baseOffset + i, baseOffset + end),
        );
        i = end;

        // Highlight environment name inside `\begin{env}` / `\end{env}`
        if (cmd === "begin" || cmd === "end") {
          while (i < len && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i += 1;
          if (i < len && text.charCodeAt(i) === 123 /* { */) {
            const closeIdx = text.indexOf("}", i + 1);
            if (closeIdx !== -1) {
              decos.push(texBracketMark.range(baseOffset + i, baseOffset + i + 1));
              if (closeIdx > i + 1) {
                decos.push(texEnvMark.range(baseOffset + i + 1, baseOffset + closeIdx));
              }
              decos.push(texBracketMark.range(baseOffset + closeIdx, baseOffset + closeIdx + 1));
              i = closeIdx + 1;
            }
          }
        }
        continue;
      }

      // Single escaped symbol (`\\`, `\{`, `\}`, `\%`, `\,`, etc.)
      if (next !== 32 && next !== 9 && next !== 10) {
        decos.push(texCommandMark.range(baseOffset + i, baseOffset + i + 2));
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // Brackets & braces
    if (ch === 123 || ch === 125 || ch === 91 || ch === 93 /* { } [ ] */) {
      decos.push(texBracketMark.range(baseOffset + i, baseOffset + i + 1));
      i += 1;
      continue;
    }

    // Operators & math connectors
    if (
      ch === 94 || // ^
      ch === 95 || // _
      ch === 38 || // &
      ch === 61 || // =
      ch === 43 || // +
      ch === 45 || // -
      ch === 42 || // *
      ch === 47 || // /
      ch === 60 || // <
      ch === 62 || // >
      ch === 124 || // |
      ch === 33 // !
    ) {
      decos.push(texOperatorMark.range(baseOffset + i, baseOffset + i + 1));
      i += 1;
      continue;
    }

    // Numeric literals (skip digits directly attached to identifier letters)
    if (isAsciiDigit(ch)) {
      const prevIsIdent = i > 0 && isAsciiLetter(text.charCodeAt(i - 1));
      if (!prevIsIdent) {
        let end = i + 1;
        while (end < len && isAsciiDigit(text.charCodeAt(end))) end += 1;
        if (
          end + 1 < len &&
          text.charCodeAt(end) === 46 /* . */ &&
          isAsciiDigit(text.charCodeAt(end + 1))
        ) {
          end += 2;
          while (end < len && isAsciiDigit(text.charCodeAt(end))) end += 1;
        }
        const nextIsIdent = end < len && isAsciiLetter(text.charCodeAt(end));
        if (!nextIsIdent) {
          decos.push(texNumberMark.range(baseOffset + i, baseOffset + end));
        }
        i = end;
        continue;
      }
    }

    i += 1;
  }
}

function buildSourceMathDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const codeLines = new Set<number>();

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "FencedCode") return undefined;
      const start = doc.lineAt(node.from).number;
      const end = doc.lineAt(node.to).number;
      for (let ln = start; ln <= end; ln += 1) codeLines.add(ln);
      return false;
    },
  });

  const blockSpans = findBlockMathSpansInDoc(doc, codeLines);
  const blockLines = new Set<number>();
  const decos: Range<Decoration>[] = [];
  const viewportFrom = view.viewport.from;
  const viewportTo = view.viewport.to;

  for (const block of blockSpans) {
    for (let ln = block.startLine; ln <= block.endLine; ln += 1) {
      blockLines.add(ln);
    }
    if (block.to < viewportFrom || block.from > viewportTo) continue;

    if (!block.isMultiline) {
      if (block.innerTo > block.innerFrom) {
        appendLatexSyntaxDecorations(
          doc.sliceString(block.innerFrom, block.innerTo),
          block.innerFrom,
          decos,
        );
      }
    } else if (block.endLine >= block.startLine + 2) {
      for (let ln = block.startLine + 1; ln <= block.endLine - 1; ln += 1) {
        const line = doc.line(ln);
        if (line.to < viewportFrom || line.from > viewportTo) continue;
        appendLatexSyntaxDecorations(line.text, line.from, decos);
      }
    }
  }

  for (const visibleRange of view.visibleRanges) {
    const startLineNum = doc.lineAt(visibleRange.from).number;
    const endLineNum = doc.lineAt(visibleRange.to).number;
    for (let ln = startLineNum; ln <= endLineNum; ln += 1) {
      if (codeLines.has(ln) || blockLines.has(ln)) continue;
      const line = doc.line(ln);
      if (!line.text.includes("$")) continue;
      const spans = findInlineMathSpansOnLine(line.text, line.from);
      for (const span of spans) {
        const innerFrom = span.from + 1;
        const innerTo = span.to - 1;
        if (innerTo > innerFrom) {
          appendLatexSyntaxDecorations(
            line.text.slice(innerFrom - line.from, innerTo - line.from),
            innerFrom,
            decos,
          );
        }
      }
    }
  }

  return decos.length > 0 ? Decoration.set(decos, true) : Decoration.none;
}

export function createSourceMathHighlightExtension() {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildSourceMathDecorations(view);
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.viewportChanged ||
          syntaxTree(update.startState) !== syntaxTree(update.state)
        ) {
          this.decorations = buildSourceMathDecorations(update.view);
        }
      }
    },
    {
      decorations: (value) => value.decorations,
    },
  );
}

export function findMathBlockContainingPos(
  state: EditorState,
  pos: number,
  blocks?: readonly BlockMathSpan[],
): BlockMathSpan | null {
  const list = blocks ?? findBlockMathSpansInDoc(state.doc);
  for (const block of list) {
    if (pos >= block.from && pos <= block.to) {
      return block;
    }
  }
  return null;
}

export function getMathBlockPrefix(doc: Text, block: BlockMathSpan): string {
  const startLine = doc.line(block.startLine);
  const match = /^(\s*(?:>\s*)*)\$\$/.exec(startLine.text);
  return match?.[1] ?? "";
}

export function isEmptyMathBlock(doc: Text, block: BlockMathSpan): boolean {
  if (!block.isMultiline) {
    return block.latex.length === 0;
  }
  if (block.endLine <= block.startLine + 1) return true;
  if (block.endLine > block.startLine + 2) return false;
  const body = doc.line(block.startLine + 1).text.replace(/^\s*(?:>\s*)*/, "");
  return body.length === 0;
}

function focusMathBlockEdge(view: EditorView, dom: HTMLElement, edge: "start" | "end"): void {
  try {
    const pos = view.posAtDOM(dom);
    const block =
      findMathBlockContainingPos(view.state, pos) ??
      findMathBlockContainingPos(view.state, Math.max(0, pos - 1));
    if (!block) return;

    const doc = view.state.doc;
    const prefix = getMathBlockPrefix(doc, block);

    if (!block.isMultiline) {
      view.dispatch({
        selection: { anchor: edge === "start" ? block.innerFrom : block.innerTo },
        scrollIntoView: true,
      });
      view.focus();
      return;
    }

    if (block.endLine >= block.startLine + 2) {
      const targetPos =
        edge === "start"
          ? doc.line(block.startLine + 1).from + prefix.length
          : doc.line(block.endLine - 1).to;
      view.dispatch({
        selection: { anchor: targetPos },
        scrollIntoView: true,
      });
      view.focus();
      return;
    }

    if (!view.state.readOnly) {
      const openLine = doc.line(block.startLine);
      const insert = `\n${prefix}`;
      view.dispatch({
        changes: { from: openLine.to, to: openLine.to, insert },
        selection: { anchor: openLine.to + insert.length },
        annotations: mathBlockInternalAnnotation.of(true),
        scrollIntoView: true,
        userEvent: "input",
      });
      view.focus();
    }
  } catch {
    // Ignore stale DOM lookups during rapid updates.
  }
}

export class BlockMathWidget extends WidgetType {
  readonly latex: string;

  constructor(latex: string) {
    super();
    this.latex = latex;
  }

  get estimatedHeight(): number {
    return 64;
  }

  eq(other: BlockMathWidget): boolean {
    return this.latex === other.latex;
  }

  toDOM(view: EditorView): HTMLElement {
    const div = document.createElement("div");
    div.className = "cm-md-math-block-widget";
    renderLatexIntoElement(div, this.latex, true);
    div.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusMathBlockEdge(view, div, "start");
    });
    return div;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class MathBlockHeaderWidget extends WidgetType {
  get estimatedHeight(): number {
    return 10;
  }

  eq(): boolean {
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const header = document.createElement("div");
    header.className = "cm-md-math-header";
    header.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusMathBlockEdge(view, header, "start");
    });
    return header;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class MathBlockFooterPreviewWidget extends WidgetType {
  readonly latex: string;
  readonly includeTopCap: boolean;

  constructor(latex: string, includeTopCap: boolean) {
    super();
    this.latex = latex;
    this.includeTopCap = includeTopCap;
  }

  get estimatedHeight(): number {
    return this.includeTopCap ? 72 : 62;
  }

  eq(other: MathBlockFooterPreviewWidget): boolean {
    return this.latex === other.latex && this.includeTopCap === other.includeTopCap;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-math-footer-preview";

    if (this.includeTopCap) {
      const cap = document.createElement("div");
      cap.className = "cm-md-math-footer-cap";
      wrap.appendChild(cap);
    }

    const divider = document.createElement("div");
    divider.className = "cm-md-math-preview-divider";
    wrap.appendChild(divider);

    const inner = document.createElement("div");
    inner.className = "cm-md-math-preview__content";
    renderLatexIntoElement(inner, this.latex, true);
    wrap.appendChild(inner);

    wrap.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      focusMathBlockEdge(view, wrap, "end");
    });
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

export function createLiveMathBlockGuard(
  getMathBlocks: (state: EditorState) => readonly BlockMathSpan[],
) {
  return EditorState.transactionFilter.of((tr) => {
    if (tr.annotation(remoteSyncAnnotation) || tr.annotation(mathBlockInternalAnnotation)) {
      return tr;
    }

    // 1. Protect non-editable `$$` fences against partial deletion or line merging.
    if (tr.docChanged && tr.isUserEvent("delete")) {
      const blocks = getMathBlocks(tr.startState);
      if (blocks.length > 0) {
        let minFrom = Infinity;
        let maxTo = -1;
        tr.changes.iterChanges((fromA, toA) => {
          if (fromA < minFrom) minFrom = fromA;
          if (toA > maxTo) maxTo = toA;
        });
        if (maxTo >= minFrom) {
          const startDoc = tr.startState.doc;
          const searchFrom = Math.max(0, minFrom - 2);
          const searchTo = Math.min(startDoc.length, maxTo + 2);
          const localBlocks = blocks.filter((b) => b.to >= searchFrom && b.from <= searchTo);
          if (localBlocks.length > 0) {
            let violatesFence = false;
            tr.changes.iterChanges((fromA, toA) => {
              if (violatesFence) return;
              for (const b of localBlocks) {
                if (!b.isMultiline) {
                  // Allow deleting the whole single-line math block.
                  if (fromA <= b.from && toA >= b.to) continue;
                  // Reject partial damage to opening or closing `$$`.
                  if (fromA < b.innerFrom && toA > b.from) {
                    violatesFence = true;
                    return;
                  }
                  if (fromA < b.to && toA > b.innerTo) {
                    violatesFence = true;
                    return;
                  }
                  continue;
                }

                if (b.endLine < b.startLine + 2) continue;
                const openLine = startDoc.line(b.startLine);
                const closeLine = startDoc.line(b.endLine);

                // Allow deleting the entire math block.
                if (fromA <= openLine.from && toA >= closeLine.to) continue;
                // Reject partial damage to opening `$$` or its trailing newline.
                if (fromA < openLine.to + 1 && toA > openLine.from) {
                  violatesFence = true;
                  return;
                }
                // Reject partial damage to closing `$$` or its preceding newline.
                if (fromA < closeLine.to && toA > closeLine.from - 1) {
                  violatesFence = true;
                  return;
                }
                // Reject merging non-empty preceding line onto opening `$$`.
                if (
                  b.startLine > 1 &&
                  fromA < openLine.from &&
                  toA === openLine.from &&
                  startDoc.line(b.startLine - 1).text.length > 0
                ) {
                  violatesFence = true;
                  return;
                }
                // Reject merging non-empty following line onto closing `$$`.
                if (
                  b.endLine < startDoc.lines &&
                  fromA === closeLine.to &&
                  toA > closeLine.to &&
                  startDoc.line(b.endLine + 1).text.length > 0
                ) {
                  violatesFence = true;
                  return;
                }
              }
            });
            if (violatesFence) {
              return [];
            }
          }
        }
      }
    }

    // 2. Keep caret out of non-editable `$$` fences.
    const mainSel = tr.newSelection.main;
    if (mainSel.empty && (tr.selection || tr.docChanged || tr.effects.length > 0)) {
      const head = mainSel.head;
      const headLine = tr.newDoc.lineAt(head);
      // Fast O(1) guard: if line does not contain `$$`, never force `tr.state` computation.
      if (!headLine.text.includes("$$")) {
        return tr;
      }

      const blocks = getMathBlocks(tr.state);
      const block = findMathBlockContainingPos(tr.state, head, blocks);
      if (!block) return tr;

      const doc = tr.state.doc;
      const mappedOld = tr.changes.mapPos(tr.startState.selection.main.head);

      if (block.isMultiline && block.endLine >= block.startLine + 2) {
        const openLine = doc.line(block.startLine);
        const closeLine = doc.line(block.endLine);
        const prefix = getMathBlockPrefix(doc, block);

        if (head >= openLine.from && head <= openLine.to) {
          const target =
            mappedOld > openLine.to
              ? block.startLine > 1
                ? doc.line(block.startLine - 1).to
                : doc.line(block.startLine + 1).from + prefix.length
              : doc.line(block.startLine + 1).from + prefix.length;
          if (target !== head) {
            return [
              tr,
              {
                selection: { anchor: target },
                scrollIntoView: tr.scrollIntoView,
                sequential: true,
              },
            ];
          }
        } else if (head >= closeLine.from && head <= closeLine.to) {
          const target =
            mappedOld < closeLine.from
              ? block.endLine < doc.lines
                ? doc.line(block.endLine + 1).from
                : doc.line(block.endLine - 1).to
              : doc.line(block.endLine - 1).to;
          if (target !== head) {
            return [
              tr,
              {
                selection: { anchor: target },
                scrollIntoView: tr.scrollIntoView,
                sequential: true,
              },
            ];
          }
        }
      } else if (!block.isMultiline) {
        if (head >= block.from && head < block.innerFrom) {
          const target =
            mappedOld >= block.innerFrom
              ? block.startLine > 1
                ? doc.line(block.startLine - 1).to
                : block.innerFrom
              : block.innerFrom;
          if (target !== head) {
            return [
              tr,
              {
                selection: { anchor: target },
                scrollIntoView: tr.scrollIntoView,
                sequential: true,
              },
            ];
          }
        } else if (head > block.innerTo && head <= block.to) {
          const target =
            mappedOld <= block.innerTo
              ? block.endLine < doc.lines
                ? doc.line(block.endLine + 1).from
                : block.innerTo
              : block.innerTo;
          if (target !== head) {
            return [
              tr,
              {
                selection: { anchor: target },
                scrollIntoView: tr.scrollIntoView,
                sequential: true,
              },
            ];
          }
        }
      }
    }

    return tr;
  });
}
