import { indentLess, indentMore } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView, keymap, type KeyBinding } from "@codemirror/view";

import { findBlockMathSpansInText } from "../markdown-math";
import {
  indentSourceLines,
  outdentSourceLines,
  toggleSourceInlineWrap,
  toggleSourceLinkInline,
  type SourceTextEditResult,
} from "../markdown-source-commands";
import {
  codeBlockInternalAnnotation,
  findClosedFencedCodeContainingPos,
  isEmptyFencedCodeBlock,
} from "./codeblock-widget";
import {
  getLivePreviewMathBlocks,
  isLivePreviewCollapsedBlankLine,
  isLivePreviewState,
} from "./live-preview";
import {
  findMathBlockContainingPos,
  getMathBlockPrefix,
  isEmptyMathBlock,
  mathBlockInternalAnnotation,
} from "./mathblock-widget";
import { isValidMarkdownTable } from "./table-utils";
import { focusTableCellFromOutside } from "./table-widget";

export interface SmartMarkdownCallbacks {
  onFind?: () => void;
  onReplace?: () => void;
  onSave?: () => void;
}

function dispatchSourceEdit(
  view: EditorView,
  transform: (text: string, start: number, end: number) => SourceTextEditResult,
): boolean {
  if (view.state.readOnly) return false;
  const text = view.state.doc.toString();
  const { from, to } = view.state.selection.main;
  const result = transform(text, from, to);
  if (result.text === text && result.selectionStart === from && result.selectionEnd === to) {
    return false;
  }

  let prefix = 0;
  const minLen = Math.min(text.length, result.text.length);
  while (prefix < minLen && text.charCodeAt(prefix) === result.text.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    text.charCodeAt(text.length - 1 - suffix) ===
      result.text.charCodeAt(result.text.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  view.dispatch({
    changes: {
      from: prefix,
      to: text.length - suffix,
      insert: result.text.slice(prefix, result.text.length - suffix),
    },
    selection: {
      anchor: result.selectionStart,
      head: result.selectionEnd,
    },
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function findEnclosingFencedCodeAt(
  view: EditorView,
  pos: number,
): { from: number; to: number } | null {
  const tree = ensureSyntaxTree(view.state, pos, 50) ?? syntaxTree(view.state);
  let found: { from: number; to: number } | null = null;
  tree.iterate({
    from: pos,
    to: pos,
    enter(node) {
      if (node.name === "FencedCode") {
        found = { from: node.from, to: node.to };
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function findEnclosingFencedCode(view: EditorView): { from: number; to: number } | null {
  return findEnclosingFencedCodeAt(view, view.state.selection.main.head);
}

function isInsideCodeBlock(view: EditorView, pos: number): boolean {
  const tree = ensureSyntaxTree(view.state, pos, 50) ?? syntaxTree(view.state);
  let inside = false;
  tree.iterate({
    from: pos,
    to: pos,
    enter(node) {
      if (node.name === "FencedCode" || node.name === "CodeBlock") {
        inside = true;
        return false;
      }
      return undefined;
    },
  });
  return inside;
}

function findEnclosingBlockMath(
  view: EditorView,
): { from: number; to: number; endLine: number } | null {
  const { state } = view;
  const pos = state.selection.main.head;
  const codeLines = new Set<number>();
  const doc = state.doc;
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "FencedCode") return undefined;
      const start = doc.lineAt(node.from).number;
      const end = doc.lineAt(node.to).number;
      for (let ln = start; ln <= end; ln += 1) codeLines.add(ln);
      return false;
    },
  });
  const spans = findBlockMathSpansInText(doc.toString(), codeLines);
  for (const span of spans) {
    if (pos >= span.from && pos <= span.to) {
      return { from: span.from, to: span.to, endLine: span.endLine };
    }
  }
  return null;
}

function handleModEnter(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;

  // 1. Inside fenced code block or block math: leave block cleanly onto a new line below (Winc `live_leave_fenced`).
  const fenced = findEnclosingFencedCode(view);
  if (fenced) {
    const endLine = view.state.doc.lineAt(fenced.to);
    if (endLine.number < view.state.doc.lines) {
      const nextLine = view.state.doc.line(endLine.number + 1);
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
    return true;
  }

  const mathBlock = findEnclosingBlockMath(view);
  if (mathBlock) {
    const endLine = view.state.doc.line(mathBlock.endLine);
    if (endLine.number < view.state.doc.lines) {
      const nextLine = view.state.doc.line(endLine.number + 1);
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
    return true;
  }

  // 2. On task list item line: toggle checkbox `[ ]` <-> `[x]` (Winc `live_toggle_tasks`).
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const taskMatch = /^(\s*[-*+]\s+\[)([ xX])(\])/.exec(line.text);
  if (taskMatch) {
    const markPos = line.from + taskMatch[1].length;
    const nextChar = taskMatch[2] === " " ? "x" : " ";
    view.dispatch({
      changes: { from: markPos, to: markPos + 1, insert: nextChar },
      userEvent: "input",
    });
    return true;
  }

  return false;
}

function handleSmartEnter(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const sel = view.state.selection.main;
  if (!sel.empty) return false;

  const line = view.state.doc.lineAt(sel.head);
  const beforeCursor = line.text.slice(0, sel.head - line.from);
  const afterCursor = line.text.slice(sel.head - line.from);

  // Don't auto-continue markdown prefixes inside fenced code blocks, except blockquote prefixes.
  if (findEnclosingFencedCode(view)) {
    const bqMatch = /^(\s*(?:>\s*)+)/.exec(beforeCursor);
    if (bqMatch) {
      const insert = `\n${bqMatch[1].replace(/\s*$/, " ")}`;
      view.dispatch({
        changes: { from: sel.head, to: sel.head, insert },
        selection: { anchor: sel.head + insert.length },
        scrollIntoView: true,
        userEvent: "input",
      });
      return true;
    }
    return false;
  }

  // Task list item
  const taskMatch = /^(\s*)([-*+])\s+\[[ xX]\]\s+/.exec(beforeCursor);
  if (taskMatch) {
    if (beforeCursor.length === taskMatch[0].length && afterCursor.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: "" },
        selection: { anchor: line.from },
        scrollIntoView: true,
        userEvent: "delete",
      });
      return true;
    }
    const insert = `\n${taskMatch[1]}${taskMatch[2]} [ ] `;
    view.dispatch({
      changes: { from: sel.head, to: sel.head, insert },
      selection: { anchor: sel.head + insert.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  }

  // Bullet list item
  const bulletMatch = /^(\s*)([-*+])\s+/.exec(beforeCursor);
  if (bulletMatch) {
    if (beforeCursor.length === bulletMatch[0].length && afterCursor.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: "" },
        selection: { anchor: line.from },
        scrollIntoView: true,
        userEvent: "delete",
      });
      return true;
    }
    const insert = `\n${bulletMatch[1]}${bulletMatch[2]} `;
    view.dispatch({
      changes: { from: sel.head, to: sel.head, insert },
      selection: { anchor: sel.head + insert.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  }

  // Ordered list item
  const orderedMatch = /^(\s*)(\d+)([.)])\s+/.exec(beforeCursor);
  if (orderedMatch) {
    if (beforeCursor.length === orderedMatch[0].length && afterCursor.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: "" },
        selection: { anchor: line.from },
        scrollIntoView: true,
        userEvent: "delete",
      });
      return true;
    }
    const nextNum = Number.parseInt(orderedMatch[2], 10) + 1;
    const insert = `\n${orderedMatch[1]}${nextNum}${orderedMatch[3]} `;
    view.dispatch({
      changes: { from: sel.head, to: sel.head, insert },
      selection: { anchor: sel.head + insert.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  }

  // Blockquote
  const quoteMatch = /^(\s*(?:>\s?)+)/.exec(beforeCursor);
  if (quoteMatch) {
    if (beforeCursor.length === quoteMatch[0].length && afterCursor.trim().length === 0) {
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: "" },
        selection: { anchor: line.from },
        scrollIntoView: true,
        userEvent: "delete",
      });
      return true;
    }
    const insert = `\n${quoteMatch[1].replace(/\s*$/, " ")}`;
    view.dispatch({
      changes: { from: sel.head, to: sel.head, insert },
      selection: { anchor: sel.head + insert.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  }

  // Winc-style Enter in Live Preview: on normal paragraph/heading lines, Enter creates a new
  // paragraph (`\n\n`) while Shift-Enter inserts a soft break (`\n`).
  if (isLivePreviewState(view.state)) {
    const isEmpty = line.text.trim().length === 0;
    const isHeadingMarkOnly = /^\s{0,3}#{1,6}[ \t]+$/.test(beforeCursor);
    if (!isEmpty && beforeCursor.length > 0 && !isHeadingMarkOnly) {
      view.dispatch({
        changes: { from: sel.head, to: sel.head, insert: "\n\n" },
        selection: { anchor: sel.head + 2 },
        scrollIntoView: true,
        userEvent: "input",
      });
      return true;
    }
  }

  return false;
}

function handleShiftEnter(view: EditorView): boolean {
  if (view.state.readOnly || view.composing || !isLivePreviewState(view.state)) return false;
  const sel = view.state.selection.main;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: "\n" },
    selection: { anchor: sel.from + 1 },
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function handleSmartBackspace(view: EditorView): boolean {
  if (view.state.readOnly || view.composing) return false;
  const sel = view.state.selection.main;
  if (!sel.empty) return false;

  const doc = view.state.doc;
  const line = doc.lineAt(sel.head);

  if (isLivePreviewState(view.state)) {
    const cb = findClosedFencedCodeContainingPos(view.state, sel.head);
    if (cb && cb.hasBody) {
      const firstBodyLine = doc.line(cb.firstBodyLine);
      if (line.number === cb.firstBodyLine && sel.head <= firstBodyLine.from + cb.prefix.length) {
        if (isEmptyFencedCodeBlock(doc, cb)) {
          view.dispatch({
            changes: { from: cb.openLineFrom, to: cb.closeLineTo, insert: cb.prefix },
            selection: { anchor: cb.openLineFrom + cb.prefix.length },
            annotations: codeBlockInternalAnnotation.of(true),
            scrollIntoView: true,
            userEvent: "delete.backward",
          });
          return true;
        }
        return true;
      }
    }

    if (line.number > 1 && sel.head === line.from) {
      const prevLine = doc.line(line.number - 1);
      const prevCb = findClosedFencedCodeContainingPos(view.state, prevLine.to);
      if (prevCb && prevCb.hasBody && prevCb.endLine === prevLine.number) {
        const lastBodyEnd = doc.line(prevCb.lastBodyLine).to;
        if (line.text.length === 0) {
          view.dispatch({
            changes: { from: line.from - 1, to: line.to, insert: "" },
            selection: { anchor: lastBodyEnd },
            annotations: codeBlockInternalAnnotation.of(true),
            scrollIntoView: true,
            userEvent: "delete.backward",
          });
          return true;
        }
        view.dispatch({
          selection: { anchor: lastBodyEnd },
          scrollIntoView: true,
        });
        return true;
      }
    }

    // LaTeX math block protection & empty-block deletion
    const mathBlocks = getLivePreviewMathBlocks(view.state);
    const mb = findMathBlockContainingPos(view.state, sel.head, mathBlocks);
    if (mb) {
      const prefix = getMathBlockPrefix(doc, mb);
      if (mb.isMultiline && mb.endLine >= mb.startLine + 2) {
        const firstBodyLine = doc.line(mb.startLine + 1);
        if (line.number === mb.startLine + 1 && sel.head <= firstBodyLine.from + prefix.length) {
          if (isEmptyMathBlock(doc, mb)) {
            const openLine = doc.line(mb.startLine);
            const closeLine = doc.line(mb.endLine);
            view.dispatch({
              changes: { from: openLine.from, to: closeLine.to, insert: prefix },
              selection: { anchor: openLine.from + prefix.length },
              annotations: mathBlockInternalAnnotation.of(true),
              scrollIntoView: true,
              userEvent: "delete.backward",
            });
            return true;
          }
          return true;
        }
      } else if (!mb.isMultiline && sel.head <= mb.innerFrom) {
        if (isEmptyMathBlock(doc, mb)) {
          view.dispatch({
            changes: { from: mb.from, to: mb.to, insert: prefix },
            selection: { anchor: mb.from + prefix.length },
            annotations: mathBlockInternalAnnotation.of(true),
            scrollIntoView: true,
            userEvent: "delete.backward",
          });
          return true;
        }
        return true;
      }
    }

    if (line.number > 1 && sel.head === line.from) {
      const prevLine = doc.line(line.number - 1);
      const prevMb = findMathBlockContainingPos(view.state, prevLine.to, mathBlocks);
      if (
        prevMb &&
        prevMb.isMultiline &&
        prevMb.endLine >= prevMb.startLine + 2 &&
        prevMb.endLine === prevLine.number
      ) {
        const lastBodyEnd = doc.line(prevMb.endLine - 1).to;
        if (line.text.length === 0) {
          view.dispatch({
            changes: { from: line.from - 1, to: line.to, insert: "" },
            selection: { anchor: lastBodyEnd },
            annotations: mathBlockInternalAnnotation.of(true),
            scrollIntoView: true,
            userEvent: "delete.backward",
          });
          return true;
        }
        view.dispatch({
          selection: { anchor: lastBodyEnd },
          scrollIntoView: true,
        });
        return true;
      }
    }

    if (line.number > 1 && sel.head === line.from) {
      const prevLine = doc.line(line.number - 1);
      if (isLivePreviewCollapsedBlankLine(view.state, prevLine.number) && line.number >= 3) {
        const beforeSep = doc.line(line.number - 2);
        const beforeCb = findClosedFencedCodeContainingPos(view.state, beforeSep.to);
        if (beforeCb && beforeCb.hasBody && beforeCb.endLine === beforeSep.number) {
          view.dispatch({
            selection: { anchor: doc.line(beforeCb.lastBodyLine).to },
            scrollIntoView: true,
          });
          return true;
        }
        const beforeMb = findMathBlockContainingPos(view.state, beforeSep.to, mathBlocks);
        if (
          beforeMb &&
          beforeMb.isMultiline &&
          beforeMb.endLine >= beforeMb.startLine + 2 &&
          beforeMb.endLine === beforeSep.number
        ) {
          view.dispatch({
            selection: { anchor: doc.line(beforeMb.endLine - 1).to },
            scrollIntoView: true,
          });
          return true;
        }
        view.dispatch({
          changes: { from: prevLine.from - 1, to: line.from, insert: "" },
          selection: { anchor: beforeSep.to },
          scrollIntoView: true,
          userEvent: "delete.backward",
        });
        return true;
      }
    }

    return false;
  }

  if (sel.head !== line.to || line.number >= doc.lines) return false;

  const fenceMatch = /^(\s*(?:>\s*)*)(`{3,}|~{3,})$/.exec(line.text);
  if (!fenceMatch) return false;

  const prefix = fenceMatch[1];
  const fence = fenceMatch[2];
  const nextLine = doc.line(line.number + 1);
  if (nextLine.text.trimEnd() !== `${prefix}${fence}`) return false;

  const fenced = findEnclosingFencedCodeAt(view, sel.head);
  if (
    !fenced ||
    doc.lineAt(fenced.from).number !== line.number ||
    doc.lineAt(fenced.to).number !== nextLine.number
  ) {
    return false;
  }

  if (fence.length === 3) {
    view.dispatch({
      changes: { from: line.to - 1, to: nextLine.to, insert: "" },
      selection: { anchor: line.to - 1 },
      scrollIntoView: true,
      userEvent: "delete.backward",
    });
    return true;
  }

  const closeDeleteEnd = nextLine.from + prefix.length + fence.length;
  view.dispatch({
    changes: [
      { from: line.to - 1, to: line.to, insert: "" },
      { from: closeDeleteEnd - 1, to: nextLine.to, insert: "" },
    ],
    selection: { anchor: line.to - 1 },
    scrollIntoView: true,
    userEvent: "delete.backward",
  });
  return true;
}

function handleSmartDelete(view: EditorView): boolean {
  if (view.state.readOnly || view.composing || !isLivePreviewState(view.state)) return false;
  const sel = view.state.selection.main;
  if (!sel.empty) return false;

  const doc = view.state.doc;
  const line = doc.lineAt(sel.head);

  const cb = findClosedFencedCodeContainingPos(view.state, sel.head);
  if (cb && cb.hasBody) {
    const lastBodyLine = doc.line(cb.lastBodyLine);
    if (line.number === cb.lastBodyLine && sel.head === lastBodyLine.to) {
      if (isEmptyFencedCodeBlock(doc, cb)) {
        view.dispatch({
          changes: { from: cb.openLineFrom, to: cb.closeLineTo, insert: cb.prefix },
          selection: { anchor: cb.openLineFrom + cb.prefix.length },
          annotations: codeBlockInternalAnnotation.of(true),
          scrollIntoView: true,
          userEvent: "delete.forward",
        });
        return true;
      }
      return true;
    }
  }

  if (line.number < doc.lines && sel.head === line.to) {
    const nextLine = doc.line(line.number + 1);
    const nextCb = findClosedFencedCodeContainingPos(view.state, nextLine.from);
    if (nextCb && nextCb.hasBody && nextCb.startLine === nextLine.number) {
      if (line.text.length === 0) {
        const deletedLen = line.to - line.from + 1;
        const targetPos = doc.line(nextCb.firstBodyLine).from + nextCb.prefix.length - deletedLen;
        view.dispatch({
          changes: { from: line.from, to: line.to + 1, insert: "" },
          selection: { anchor: Math.max(0, targetPos) },
          annotations: codeBlockInternalAnnotation.of(true),
          scrollIntoView: true,
          userEvent: "delete.forward",
        });
        return true;
      }
      return true;
    }
  }

  // LaTeX math block protection & empty-block deletion
  const mathBlocks = getLivePreviewMathBlocks(view.state);
  const mb = findMathBlockContainingPos(view.state, sel.head, mathBlocks);
  if (mb) {
    const prefix = getMathBlockPrefix(doc, mb);
    if (mb.isMultiline && mb.endLine >= mb.startLine + 2) {
      const lastBodyLine = doc.line(mb.endLine - 1);
      if (line.number === mb.endLine - 1 && sel.head === lastBodyLine.to) {
        if (isEmptyMathBlock(doc, mb)) {
          const openLine = doc.line(mb.startLine);
          const closeLine = doc.line(mb.endLine);
          view.dispatch({
            changes: { from: openLine.from, to: closeLine.to, insert: prefix },
            selection: { anchor: openLine.from + prefix.length },
            annotations: mathBlockInternalAnnotation.of(true),
            scrollIntoView: true,
            userEvent: "delete.forward",
          });
          return true;
        }
        return true;
      }
    } else if (!mb.isMultiline && sel.head === mb.innerTo) {
      if (isEmptyMathBlock(doc, mb)) {
        view.dispatch({
          changes: { from: mb.from, to: mb.to, insert: prefix },
          selection: { anchor: mb.from + prefix.length },
          annotations: mathBlockInternalAnnotation.of(true),
          scrollIntoView: true,
          userEvent: "delete.forward",
        });
        return true;
      }
      return true;
    }
  }

  if (line.number < doc.lines && sel.head === line.to) {
    const nextLine = doc.line(line.number + 1);
    const nextMb = findMathBlockContainingPos(view.state, nextLine.from, mathBlocks);
    if (
      nextMb &&
      nextMb.isMultiline &&
      nextMb.endLine >= nextMb.startLine + 2 &&
      nextMb.startLine === nextLine.number
    ) {
      if (line.text.length === 0) {
        const deletedLen = line.to - line.from + 1;
        const prefix = getMathBlockPrefix(doc, nextMb);
        const targetPos = doc.line(nextMb.startLine + 1).from + prefix.length - deletedLen;
        view.dispatch({
          changes: { from: line.from, to: line.to + 1, insert: "" },
          selection: { anchor: Math.max(0, targetPos) },
          annotations: mathBlockInternalAnnotation.of(true),
          scrollIntoView: true,
          userEvent: "delete.forward",
        });
        return true;
      }
      return true;
    }
  }

  if (line.number < doc.lines && sel.head === line.to) {
    const nextLine = doc.line(line.number + 1);
    if (
      isLivePreviewCollapsedBlankLine(view.state, nextLine.number) &&
      line.number + 2 <= doc.lines
    ) {
      const afterSep = doc.line(line.number + 2);
      const afterCb = findClosedFencedCodeContainingPos(view.state, afterSep.from);
      const afterMb = findMathBlockContainingPos(view.state, afterSep.from, mathBlocks);
      if (
        (afterCb && afterCb.hasBody && afterCb.startLine === afterSep.number) ||
        (afterMb &&
          afterMb.isMultiline &&
          afterMb.endLine >= afterMb.startLine + 2 &&
          afterMb.startLine === afterSep.number)
      ) {
        return true;
      }
      view.dispatch({
        changes: { from: line.to, to: nextLine.to + 1, insert: "" },
        selection: { anchor: line.to },
        scrollIntoView: true,
        userEvent: "delete.forward",
      });
      return true;
    }
  }

  return false;
}

function isUrlString(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function findAdjacentRenderedTable(
  view: EditorView,
  direction: "above" | "below",
): { from: number; to: number } | null {
  const { state } = view;
  const doc = state.doc;
  const sel = state.selection.main;
  if (!sel.empty) return null;
  const curLine = doc.lineAt(sel.head);

  if (direction === "below") {
    if (curLine.number >= doc.lines) return null;
    const nextLine = doc.line(curLine.number + 1);
    let found: { from: number; to: number } | null = null;
    syntaxTree(state).iterate({
      from: nextLine.from,
      to: nextLine.to,
      enter(node) {
        if (node.name !== "Table") return undefined;
        const tableStartLine = doc.lineAt(node.from).number;
        if (
          tableStartLine === nextLine.number &&
          isValidMarkdownTable(doc.sliceString(node.from, node.to))
        ) {
          found = { from: node.from, to: node.to };
          return false;
        }
        return undefined;
      },
    });
    return found;
  }

  if (curLine.number <= 1) return null;
  const prevLine = doc.line(curLine.number - 1);
  let found: { from: number; to: number } | null = null;
  syntaxTree(state).iterate({
    from: prevLine.from,
    to: prevLine.to,
    enter(node) {
      if (node.name !== "Table") return undefined;
      const tableEndLine = doc.lineAt(node.to).number;
      if (
        tableEndLine === prevLine.number &&
        isValidMarkdownTable(doc.sliceString(node.from, node.to))
      ) {
        found = { from: node.from, to: node.to };
        return false;
      }
      return undefined;
    },
  });
  return found;
}

export function createSmartMarkdownKeymap(callbacks: SmartMarkdownCallbacks = {}): Extension {
  const bindings: KeyBinding[] = [
    {
      key: "Mod-b",
      run: (view) => dispatchSourceEdit(view, (t, s, e) => toggleSourceInlineWrap(t, s, e, "**")),
    },
    {
      key: "Mod-i",
      run: (view) => dispatchSourceEdit(view, (t, s, e) => toggleSourceInlineWrap(t, s, e, "*")),
    },
    {
      key: "Mod-u",
      run: (view) =>
        dispatchSourceEdit(view, (t, s, e) => toggleSourceInlineWrap(t, s, e, "<u>", "</u>")),
    },
    {
      key: "Mod-Shift-x",
      run: (view) => dispatchSourceEdit(view, (t, s, e) => toggleSourceInlineWrap(t, s, e, "~~")),
    },
    {
      key: "Mod-e",
      run: (view) => dispatchSourceEdit(view, (t, s, e) => toggleSourceInlineWrap(t, s, e, "`")),
    },
    {
      key: "Mod-k",
      run: (view) => dispatchSourceEdit(view, (t, s, e) => toggleSourceLinkInline(t, s, e)),
    },
    {
      key: "Mod-f",
      run: () => {
        callbacks.onFind?.();
        return Boolean(callbacks.onFind);
      },
    },
    {
      key: "Mod-h",
      run: () => {
        callbacks.onReplace?.();
        return Boolean(callbacks.onReplace);
      },
    },
    {
      key: "Mod-s",
      run: () => {
        callbacks.onSave?.();
        return Boolean(callbacks.onSave);
      },
    },
    {
      key: "Mod-Enter",
      run: handleModEnter,
    },
    {
      key: "Enter",
      run: handleSmartEnter,
    },
    {
      key: "Shift-Enter",
      run: handleShiftEnter,
    },
    {
      key: "Backspace",
      run: handleSmartBackspace,
    },
    {
      key: "Delete",
      run: handleSmartDelete,
    },
    {
      key: "ArrowDown",
      run: (view) => {
        if (view.state.readOnly || view.composing) return false;
        const table = findAdjacentRenderedTable(view, "below");
        if (table) {
          return focusTableCellFromOutside(view, table.from, "start");
        }
        if (!isLivePreviewState(view.state)) return false;
        const sel = view.state.selection.main;
        if (!sel.empty) return false;
        const doc = view.state.doc;
        const line = doc.lineAt(sel.head);
        if (
          line.number + 2 <= doc.lines &&
          isLivePreviewCollapsedBlankLine(view.state, line.number + 1)
        ) {
          const targetLine = doc.line(line.number + 2);
          const col = sel.head - line.from;
          const anchor = Math.min(targetLine.from + col, targetLine.to);
          let targetTableFrom: number | null = null;
          syntaxTree(view.state).iterate({
            from: targetLine.from,
            to: targetLine.to,
            enter(node) {
              if (
                node.name === "Table" &&
                doc.lineAt(node.from).number === targetLine.number &&
                isValidMarkdownTable(doc.sliceString(node.from, node.to))
              ) {
                targetTableFrom = node.from;
                return false;
              }
              return undefined;
            },
          });
          if (targetTableFrom !== null) {
            return focusTableCellFromOutside(view, targetTableFrom, "start");
          }
          view.dispatch({
            selection: { anchor },
            scrollIntoView: true,
          });
          return true;
        }
        return false;
      },
    },
    {
      key: "ArrowUp",
      run: (view) => {
        if (view.state.readOnly || view.composing) return false;
        const table = findAdjacentRenderedTable(view, "above");
        if (table) {
          return focusTableCellFromOutside(view, table.from, "end");
        }
        if (!isLivePreviewState(view.state)) return false;
        const sel = view.state.selection.main;
        if (!sel.empty) return false;
        const doc = view.state.doc;
        const line = doc.lineAt(sel.head);
        if (line.number >= 3 && isLivePreviewCollapsedBlankLine(view.state, line.number - 1)) {
          const targetLine = doc.line(line.number - 2);
          const col = sel.head - line.from;
          const anchor = Math.min(targetLine.from + col, targetLine.to);
          let targetTableFrom: number | null = null;
          syntaxTree(view.state).iterate({
            from: targetLine.from,
            to: targetLine.to,
            enter(node) {
              if (
                node.name === "Table" &&
                doc.lineAt(node.to).number === targetLine.number &&
                isValidMarkdownTable(doc.sliceString(node.from, node.to))
              ) {
                targetTableFrom = node.from;
                return false;
              }
              return undefined;
            },
          });
          if (targetTableFrom !== null) {
            return focusTableCellFromOutside(view, targetTableFrom, "end");
          }
          view.dispatch({
            selection: { anchor },
            scrollIntoView: true,
          });
          return true;
        }
        return false;
      },
    },
    {
      key: "Tab",
      run: (view) => {
        if (view.state.readOnly || view.composing) return false;
        const line = view.state.doc.lineAt(view.state.selection.main.from);
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line.text)) {
          return dispatchSourceEdit(view, (t, s, e) => indentSourceLines(t, s, e));
        }
        return indentMore(view);
      },
    },
    {
      key: "Shift-Tab",
      run: (view) => {
        if (view.state.readOnly || view.composing) return false;
        const line = view.state.doc.lineAt(view.state.selection.main.from);
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line.text)) {
          return dispatchSourceEdit(view, (t, s, e) => outdentSourceLines(t, s, e));
        }
        return indentLess(view);
      },
    },
  ];

  const fencedCodeInputHandler = EditorView.inputHandler.of((view, from, to, text) => {
    if (view.state.readOnly || view.composing) return false;
    if (from !== to || (text !== "`" && text !== "~" && text !== "$")) return false;

    const doc = view.state.doc;
    const line = doc.lineAt(from);
    const before = line.text.slice(0, from - line.from);
    const after = line.text.slice(from - line.from);
    if (after.trim().length > 0) return false;

    // 0. Typing the 2nd `$` at line start in Live Preview:
    // immediately insert a 3-line closed LaTeX math block with caret in body.
    if (text === "$") {
      if (!isLivePreviewState(view.state)) return false;
      const mathOpenMatch = /^(\s*(?:>\s*)*)\$$/.exec(before);
      if (!mathOpenMatch) return false;
      if (isInsideCodeBlock(view, from)) return false;
      if (findMathBlockContainingPos(view.state, from, getLivePreviewMathBlocks(view.state))) {
        return false;
      }
      const prefix = mathOpenMatch[1];
      const insert = `$\n${prefix}\n${prefix}$$`;
      const bodyCaret = from + 2 + prefix.length;
      view.dispatch({
        changes: { from, to: line.to, insert },
        selection: { anchor: bodyCaret },
        annotations: mathBlockInternalAnnotation.of(true),
        scrollIntoView: true,
        userEvent: "input.type",
      });
      return true;
    }

    // 1. Typing the 3rd backtick/tilde at line start (outside existing code blocks):
    // immediately insert the matching closing fence on the next line so content below
    // (including another code block below) is never swallowed.
    const openTwoPattern = text === "`" ? /^(\s*(?:>\s*)*)``$/ : /^(\s*(?:>\s*)*)~~$/;
    const openTwoMatch = openTwoPattern.exec(before);
    if (openTwoMatch) {
      if (isInsideCodeBlock(view, from)) return false;
      const prefix = openTwoMatch[1];
      const fence = text.repeat(3);
      if (isLivePreviewState(view.state)) {
        const insert = `${text}\n${prefix}\n${prefix}${fence}`;
        const bodyCaret = from + 2 + prefix.length;
        view.dispatch({
          changes: {
            from,
            to: line.to,
            insert,
          },
          selection: { anchor: bodyCaret },
          annotations: codeBlockInternalAnnotation.of(true),
          scrollIntoView: true,
          userEvent: "input.type",
        });
        return true;
      }
      view.dispatch({
        changes: {
          from,
          to: line.to,
          insert: `${text}\n${prefix}${fence}`,
        },
        selection: { anchor: from + 1 },
        scrollIntoView: true,
        userEvent: "input.type",
      });
      return true;
    }

    // 2. Source mode only: extending an empty opening fence (e.g. ``` -> ````) whose immediately
    // following line is its matching closing fence mirrors the extra fence char onto the closing line.
    if (isLivePreviewState(view.state)) return false;
    const openMorePattern = text === "`" ? /^(\s*(?:>\s*)*)(`{3,})$/ : /^(\s*(?:>\s*)*)(~{3,})$/;
    const openMoreMatch = openMorePattern.exec(before);
    if (openMoreMatch && line.number < doc.lines) {
      const prefix = openMoreMatch[1];
      const existingFence = openMoreMatch[2];
      const nextLine = doc.line(line.number + 1);
      if (nextLine.text.trimEnd() === `${prefix}${existingFence}`) {
        const fenced = findEnclosingFencedCodeAt(view, from);
        if (
          fenced &&
          doc.lineAt(fenced.from).number === line.number &&
          doc.lineAt(fenced.to).number === nextLine.number
        ) {
          const closeInsertPos = nextLine.from + prefix.length + existingFence.length;
          view.dispatch({
            changes: [
              { from, to: line.to, insert: text },
              { from: closeInsertPos, to: nextLine.to, insert: text },
            ],
            selection: { anchor: from + 1 },
            scrollIntoView: true,
            userEvent: "input.type",
          });
          return true;
        }
      }
    }

    return false;
  });

  const pasteLinkHandler = EditorView.domEventHandlers({
    paste(event, view) {
      if (view.state.readOnly || view.composing) return false;
      const sel = view.state.selection.main;
      if (sel.empty) return false;

      const pasted = event.clipboardData?.getData("text/plain")?.trim() ?? "";
      if (!isUrlString(pasted)) return false;

      if (isInsideCodeBlock(view, sel.from) || isInsideCodeBlock(view, sel.to)) return false;

      // Avoid wrapping inside inline code.
      let insideInlineCode = false;
      syntaxTree(view.state).iterate({
        from: sel.from,
        to: sel.to,
        enter(node) {
          if (node.name === "InlineCode") {
            insideInlineCode = true;
            return false;
          }
          return undefined;
        },
      });
      if (insideInlineCode) return false;

      const selectedText = view.state.sliceDoc(sel.from, sel.to);
      if (selectedText.includes("\n")) return false;

      event.preventDefault();
      const escapedUrl = pasted.replace(/[()]/g, (ch, idx: number) => {
        let backslashes = 0;
        for (let i = idx - 1; i >= 0 && pasted.charCodeAt(i) === 92; i -= 1) {
          backslashes += 1;
        }
        return backslashes % 2 === 1 ? ch : `\\${ch}`;
      });
      const inserted = `[${selectedText}](${escapedUrl})`;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inserted },
        selection: { anchor: sel.from + 1, head: sel.from + 1 + selectedText.length },
        scrollIntoView: true,
        userEvent: "input.paste",
      });
      return true;
    },
  });

  return [keymap.of(bindings), fencedCodeInputHandler, pasteLinkHandler];
}
