import { indentLess, indentMore } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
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

function findEnclosingFencedCode(view: EditorView): { from: number; to: number } | null {
  const pos = view.state.selection.main.head;
  let found: { from: number; to: number } | null = null;
  syntaxTree(view.state).iterate({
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
  // Don't auto-continue markdown prefixes inside fenced code blocks.
  if (findEnclosingFencedCode(view)) return false;

  const beforeCursor = line.text.slice(0, sel.head - line.from);
  const afterCursor = line.text.slice(sel.head - line.from);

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
      key: "ArrowDown",
      run: (view) => {
        if (view.state.readOnly || view.composing) return false;
        const table = findAdjacentRenderedTable(view, "below");
        if (!table) return false;
        return focusTableCellFromOutside(view, table.from, "start");
      },
    },
    {
      key: "ArrowUp",
      run: (view) => {
        if (view.state.readOnly || view.composing) return false;
        const table = findAdjacentRenderedTable(view, "above");
        if (!table) return false;
        return focusTableCellFromOutside(view, table.from, "end");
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

  const pasteLinkHandler = EditorView.domEventHandlers({
    paste(event, view) {
      if (view.state.readOnly || view.composing) return false;
      const sel = view.state.selection.main;
      if (sel.empty) return false;

      const pasted = event.clipboardData?.getData("text/plain")?.trim() ?? "";
      if (!isUrlString(pasted)) return false;

      if (findEnclosingFencedCode(view)) return false;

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
      const inserted = `[${selectedText}](${pasted})`;
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inserted },
        selection: { anchor: sel.from + 1, head: sel.from + 1 + selectedText.length },
        scrollIntoView: true,
        userEvent: "input.paste",
      });
      return true;
    },
  });

  return [keymap.of(bindings), pasteLinkHandler];
}
