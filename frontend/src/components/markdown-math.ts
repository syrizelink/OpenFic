import { mergeAttributes, Node } from "@tiptap/core";
import katex from "katex";

import "katex/dist/katex.min.css";

export interface BlockMathSpan {
  from: number;
  to: number;
  innerFrom: number;
  innerTo: number;
  latex: string;
  startLine: number;
  endLine: number;
  isMultiline: boolean;
}

export interface InlineMathSpan {
  from: number;
  to: number;
  latex: string;
}

export function renderLatexIntoElement(
  container: HTMLElement,
  latex: string,
  displayMode: boolean,
): void {
  const trimmed = latex.trim();
  container.replaceChildren();
  if (!trimmed) {
    if (displayMode) {
      const placeholder = document.createElement("span");
      placeholder.className = "cm-md-math-empty";
      placeholder.textContent = "$$";
      container.appendChild(placeholder);
    }
    return;
  }

  try {
    katex.render(trimmed, container, {
      displayMode,
      output: "htmlAndMathml",
      throwOnError: false,
      strict: "ignore",
      errorColor: "var(--red-11)",
    });
  } catch {
    const fallback = document.createElement("span");
    fallback.className = "cm-md-math-error";
    fallback.textContent = trimmed;
    container.appendChild(fallback);
  }
}

function getFenceDelimiter(
  line: string,
): { char: "`" | "~"; len: number; isClosing: boolean } | null {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i += 1;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (i + len < line.length && line[i + len] === ch) len += 1;
  if (len < 3) return null;
  return { char: ch, len, isClosing: /^\s*$/.test(line.slice(i + len)) };
}

export function findBlockMathSpansInText(
  docText: string,
  skippedLineNumbers?: ReadonlySet<number>,
): BlockMathSpan[] {
  if (!docText || !docText.includes("$$")) return [];

  const spans: BlockMathSpan[] = [];
  const lines = docText.split("\n");
  let offset = 0;
  let fence: { char: "`" | "~"; len: number } | null = null;
  let i = 0;

  while (i < lines.length) {
    const lineNum = i + 1;
    const line = lines[i] ?? "";
    const lineFrom = offset;
    const lineTo = lineFrom + line.length;

    if (skippedLineNumbers?.has(lineNum)) {
      offset = lineTo + 1;
      i += 1;
      continue;
    }

    if (!skippedLineNumbers) {
      const delim = getFenceDelimiter(line);
      if (fence) {
        if (delim && delim.isClosing && delim.char === fence.char && delim.len >= fence.len) {
          fence = null;
        }
        offset = lineTo + 1;
        i += 1;
        continue;
      }
      if (delim) {
        fence = delim;
        offset = lineTo + 1;
        i += 1;
        continue;
      }
    }

    // Single-line display math: $$ ... $$
    const singleMatch = /^(\s*\$\$)(.+?)(\$\$\s*)$/.exec(line);
    if (singleMatch && singleMatch[2].trim().length > 0) {
      const innerFrom = lineFrom + singleMatch[1].length;
      const innerTo = innerFrom + singleMatch[2].length;
      spans.push({
        from: lineFrom,
        to: lineTo,
        innerFrom,
        innerTo,
        latex: singleMatch[2].trim(),
        startLine: lineNum,
        endLine: lineNum,
        isMultiline: false,
      });
      offset = lineTo + 1;
      i += 1;
      continue;
    }

    // Multi-line display math: opening $$ line ... closing $$ line
    if (/^\s*\$\$\s*$/.test(line)) {
      let scanOffset = lineTo + 1;
      let j = i + 1;
      let closed = false;
      const bodyLines: string[] = [];

      while (j < lines.length) {
        const nextLineNum = j + 1;
        const nextLine = lines[j] ?? "";
        if (skippedLineNumbers?.has(nextLineNum)) {
          break;
        }
        if (/^\s*\$\$\s*$/.test(nextLine)) {
          const endTo = scanOffset + nextLine.length;
          spans.push({
            from: lineFrom,
            to: endTo,
            innerFrom: Math.min(lineTo + 1, scanOffset),
            innerTo: Math.max(lineTo + 1, scanOffset - 1),
            latex: bodyLines.join("\n").trim(),
            startLine: lineNum,
            endLine: nextLineNum,
            isMultiline: true,
          });
          offset = endTo + 1;
          i = j + 1;
          closed = true;
          break;
        }
        bodyLines.push(nextLine);
        scanOffset += nextLine.length + 1;
        j += 1;
      }

      if (closed) continue;
    }

    offset = lineTo + 1;
    i += 1;
  }

  return spans;
}

export function findBlockMathSpansInDoc(
  doc: { lines: number; line: (n: number) => { from: number; to: number; text: string } },
  skippedLineNumbers?: ReadonlySet<number>,
): BlockMathSpan[] {
  const spans: BlockMathSpan[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  let lineNum = 1;

  while (lineNum <= doc.lines) {
    const lineObj = doc.line(lineNum);
    const line = lineObj.text;

    if (skippedLineNumbers?.has(lineNum)) {
      lineNum += 1;
      continue;
    }

    if (!skippedLineNumbers) {
      const delim = getFenceDelimiter(line);
      if (fence) {
        if (delim && delim.isClosing && delim.char === fence.char && delim.len >= fence.len) {
          fence = null;
        }
        lineNum += 1;
        continue;
      }
      if (delim) {
        fence = delim;
        lineNum += 1;
        continue;
      }
    }

    // Fast skip for lines that cannot contain `$$`.
    if (!line.includes("$$")) {
      lineNum += 1;
      continue;
    }

    // Single-line display math: $$ ... $$
    const singleMatch = /^(\s*\$\$)(.+?)(\$\$\s*)$/.exec(line);
    if (singleMatch && singleMatch[2].trim().length > 0) {
      const innerFrom = lineObj.from + singleMatch[1].length;
      const innerTo = innerFrom + singleMatch[2].length;
      spans.push({
        from: lineObj.from,
        to: lineObj.to,
        innerFrom,
        innerTo,
        latex: singleMatch[2].trim(),
        startLine: lineNum,
        endLine: lineNum,
        isMultiline: false,
      });
      lineNum += 1;
      continue;
    }

    // Multi-line display math: opening $$ line ... closing $$ line
    if (/^\s*\$\$\s*$/.test(line)) {
      let j = lineNum + 1;
      let closed = false;
      const bodyLines: string[] = [];

      while (j <= doc.lines) {
        if (skippedLineNumbers?.has(j)) {
          break;
        }
        const nextLineObj = doc.line(j);
        const nextLine = nextLineObj.text;
        if (/^\s*\$\$\s*$/.test(nextLine)) {
          const innerFrom = Math.min(lineObj.to + 1, nextLineObj.from);
          const innerTo = Math.max(lineObj.to + 1, nextLineObj.from - 1);
          spans.push({
            from: lineObj.from,
            to: nextLineObj.to,
            innerFrom,
            innerTo,
            latex: bodyLines.join("\n").trim(),
            startLine: lineNum,
            endLine: j,
            isMultiline: true,
          });
          lineNum = j + 1;
          closed = true;
          break;
        }
        bodyLines.push(nextLine);
        j += 1;
      }

      if (closed) continue;
    }

    lineNum += 1;
  }

  return spans;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  let i = index - 1;
  while (i >= 0 && text.charCodeAt(i) === 92 /* \ */) {
    backslashes += 1;
    i -= 1;
  }
  return backslashes % 2 === 1;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isInlineWhitespace(code: number): boolean {
  return code === 32 || code === 9;
}

export function findInlineMathSpansOnLine(lineText: string, lineFrom = 0): InlineMathSpan[] {
  if (!lineText || !lineText.includes("$")) return [];
  const len = lineText.length;

  // First pass (O(n)): collect all unescaped single `$` closing candidates regardless of backticks,
  // so backticks inside an already-opened math span (e.g. `$\text{`}$`) cannot hide its closer.
  const closePositions: number[] = [];
  for (let i = 0; i < len; ) {
    if (lineText.charCodeAt(i) === 36 /* $ */ && !isEscaped(lineText, i)) {
      let runEnd = i + 1;
      while (runEnd < len && lineText.charCodeAt(runEnd) === 36) runEnd += 1;
      if (runEnd - i > 1) {
        i = runEnd;
        continue;
      }
      const nextChar = i + 1 < len ? lineText.charCodeAt(i + 1) : -1;
      const canClose =
        i > 0 &&
        !isInlineWhitespace(lineText.charCodeAt(i - 1)) &&
        (nextChar === -1 || !isAsciiDigit(nextChar));
      if (canClose) {
        closePositions.push(i);
      }
    }
    i += 1;
  }

  if (closePositions.length === 0) return [];

  // Second pass (O(n)): skip inline code only while outside math, and pair openers linearly.
  const spans: InlineMathSpan[] = [];
  let cursor = 0;
  let closeIdx = 0;

  while (cursor < len) {
    const ch = lineText.charCodeAt(cursor);

    // Skip inline code spans (`...`) outside math.
    if (ch === 96 /* ` */ && !isEscaped(lineText, cursor)) {
      let ticks = 1;
      while (cursor + ticks < len && lineText.charCodeAt(cursor + ticks) === 96) {
        ticks += 1;
      }
      const closer = lineText.indexOf("`".repeat(ticks), cursor + ticks);
      if (closer === -1) {
        // Unmatched backtick is literal text; continue scanning the rest of the line.
        cursor += ticks;
        continue;
      }
      cursor = closer + ticks;
      continue;
    }

    if (ch === 36 /* $ */ && !isEscaped(lineText, cursor)) {
      let runEnd = cursor + 1;
      while (runEnd < len && lineText.charCodeAt(runEnd) === 36) runEnd += 1;
      if (runEnd - cursor > 1) {
        cursor = runEnd;
        continue;
      }
      if (cursor + 1 < len && !isInlineWhitespace(lineText.charCodeAt(cursor + 1))) {
        while (closeIdx < closePositions.length && closePositions[closeIdx] <= cursor + 1) {
          closeIdx += 1;
        }
        if (closeIdx >= closePositions.length) break;
        const foundClose = closePositions[closeIdx];
        const latex = lineText.slice(cursor + 1, foundClose);
        if (latex.trim().length > 0) {
          spans.push({
            from: lineFrom + cursor,
            to: lineFrom + foundClose + 1,
            latex,
          });
          closeIdx += 1;
          cursor = foundClose + 1;
          continue;
        }
      }
    }

    cursor += 1;
  }

  return spans;
}

export const MathBlock = Node.create({
  name: "mathBlock",
  group: "block",
  atom: true,
  selectable: false,

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-latex") ?? element.textContent ?? "",
        renderHTML: (attributes) => ({
          "data-latex": String(attributes.latex ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "div.markdown-math-block" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { class: "markdown-math-block" })];
  },

  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("div");
      dom.className = "markdown-math-block";
      dom.setAttribute("data-latex", String(node.attrs.latex ?? ""));
      renderLatexIntoElement(dom, String(node.attrs.latex ?? ""), true);
      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== "mathBlock") return false;
          const nextLatex = String(updatedNode.attrs.latex ?? "");
          dom.setAttribute("data-latex", nextLatex);
          renderLatexIntoElement(dom, nextLatex, true);
          return true;
        },
      };
    };
  },

  markdownTokenName: "mathBlock",

  markdownTokenizer: {
    name: "mathBlock",
    level: "block",
    start(src: string) {
      return src.indexOf("$$");
    },
    tokenize(src: string) {
      const multi = /^\$\$[ \t]*\n([\s\S]*?)\n\$\$[ \t]*(?:\n+|$)/.exec(src);
      if (multi) {
        return {
          type: "mathBlock",
          raw: multi[0],
          latex: multi[1].trim(),
        };
      }
      const single = /^\$\$([^\n]+?)\$\$[ \t]*(?:\n+|$)/.exec(src);
      if (single && single[1].trim().length > 0) {
        return {
          type: "mathBlock",
          raw: single[0],
          latex: single[1].trim(),
        };
      }
      return undefined;
    },
  },

  parseMarkdown(token) {
    return {
      type: "mathBlock",
      attrs: {
        latex: String((token as { latex?: string }).latex ?? ""),
      },
    };
  },

  renderMarkdown(node) {
    const latex = String(node.attrs?.latex ?? "").trim();
    return `$$\n${latex}\n$$`;
  },
});

export const MathInline = Node.create({
  name: "mathInline",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-latex") ?? element.textContent ?? "",
        renderHTML: (attributes) => ({
          "data-latex": String(attributes.latex ?? ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "span.markdown-math-inline" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { class: "markdown-math-inline" })];
  },

  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("span");
      dom.className = "markdown-math-inline";
      dom.setAttribute("data-latex", String(node.attrs.latex ?? ""));
      renderLatexIntoElement(dom, String(node.attrs.latex ?? ""), false);
      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== "mathInline") return false;
          const nextLatex = String(updatedNode.attrs.latex ?? "");
          dom.setAttribute("data-latex", nextLatex);
          renderLatexIntoElement(dom, nextLatex, false);
          return true;
        },
      };
    };
  },

  markdownTokenName: "mathInline",

  markdownTokenizer: {
    name: "mathInline",
    level: "inline",
    start(src: string) {
      return src.indexOf("$");
    },
    tokenize(src: string) {
      if (!src.startsWith("$") || src.startsWith("$$")) return undefined;
      if (src.length < 3 || isInlineWhitespace(src.charCodeAt(1))) return undefined;

      const newlineIdx = src.indexOf("\n");
      const limit = newlineIdx === -1 ? src.length : newlineIdx;
      for (let i = 1; i < limit; i += 1) {
        if (src.charCodeAt(i) === 36 && !isEscaped(src, i)) {
          const prevChar = src.charCodeAt(i - 1);
          const nextChar = i + 1 < src.length ? src.charCodeAt(i + 1) : -1;
          const validClose =
            !isInlineWhitespace(prevChar) &&
            nextChar !== 36 &&
            (nextChar === -1 || !isAsciiDigit(nextChar));
          if (validClose && i > 1) {
            const latex = src.slice(1, i);
            if (latex.trim().length > 0) {
              return {
                type: "mathInline",
                raw: src.slice(0, i + 1),
                latex,
              };
            }
          }
          return undefined;
        }
      }
      return undefined;
    },
  },

  parseMarkdown(token) {
    return {
      type: "mathInline",
      attrs: {
        latex: String((token as { latex?: string }).latex ?? ""),
      },
    };
  },

  renderMarkdown(node) {
    return `$${String(node.attrs?.latex ?? "")}$`;
  },
});
