import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { Annotation, EditorState, StateEffect, StateField, type Text } from "@codemirror/state";
import { WidgetType, type EditorView } from "@codemirror/view";

import { remoteSyncAnnotation } from "./content-limit";

export const codeBlockInternalAnnotation = Annotation.define<boolean>();
export const PLAIN_TEXT_LANG_VALUE = "__plain__";

/**
 * Set of `openLineFrom` positions of code blocks where word wrap is disabled.
 * Default is wrapped (`true`).
 */
export const toggleCodeBlockWrapEffect = StateEffect.define<number>();

export const codeBlockWrapField = StateField.define<ReadonlySet<number>>({
  create: () => new Set<number>(),
  update(prev, tr) {
    let next: Set<number> | null = null;
    if (tr.docChanged && prev.size > 0) {
      next = new Set<number>();
      for (const pos of prev) {
        next.add(tr.changes.mapPos(pos));
      }
    }
    for (const effect of tr.effects) {
      if (effect.is(toggleCodeBlockWrapEffect)) {
        if (!next) next = new Set(prev);
        if (next.has(effect.value)) next.delete(effect.value);
        else next.add(effect.value);
      }
    }
    return next ?? prev;
  },
});

export function isCodeBlockWrapped(state: EditorState, openLineFrom: number): boolean {
  return !(state.field(codeBlockWrapField, false)?.has(openLineFrom) ?? false);
}

export interface ParsedFencedCodeBlock {
  startLine: number;
  endLine: number;
  openLineFrom: number;
  openLineTo: number;
  closeLineFrom: number;
  closeLineTo: number;
  prefix: string;
  fence: string;
  language: string;
  hasBody: boolean;
  firstBodyLine: number;
  lastBodyLine: number;
}

export function parseClosedFencedCodeAt(
  doc: Text,
  from: number,
  to: number,
): ParsedFencedCodeBlock | null {
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  if (endLine.number <= startLine.number) return null;

  const openMatch = /^(\s*(?:>\s*)*)(`{3,}|~{3,})([^\n]*)$/.exec(startLine.text);
  if (!openMatch) return null;

  const closeMatch = /^(\s*(?:>\s*)*)(`{3,}|~{3,})\s*$/.exec(endLine.text);
  if (!closeMatch) return null;

  const openFence = openMatch[2];
  const closeFence = closeMatch[2];
  if (closeFence[0] !== openFence[0] || closeFence.length < openFence.length) {
    return null;
  }

  const prefix = openMatch[1];
  const info = openMatch[3].trim();
  const language = info ? (info.split(/\s+/)[0] ?? "") : "";
  const hasBody = endLine.number >= startLine.number + 2;

  return {
    startLine: startLine.number,
    endLine: endLine.number,
    openLineFrom: startLine.from,
    openLineTo: startLine.to,
    closeLineFrom: endLine.from,
    closeLineTo: endLine.to,
    prefix,
    fence: openFence,
    language,
    hasBody,
    firstBodyLine: startLine.number + 1,
    lastBodyLine: endLine.number - 1,
  };
}

export function findClosedFencedCodeContainingPos(
  state: EditorState,
  pos: number,
): ParsedFencedCodeBlock | null {
  const clamped = Math.max(0, Math.min(pos, state.doc.length));
  const tree = ensureSyntaxTree(state, clamped, 50) ?? syntaxTree(state);
  let found: ParsedFencedCodeBlock | null = null;
  tree.iterate({
    from: clamped,
    to: clamped,
    enter(node) {
      if (node.name !== "FencedCode") return undefined;
      const parsed = parseClosedFencedCodeAt(state.doc, node.from, node.to);
      if (parsed) {
        found = parsed;
      }
      return false;
    },
  });
  return found;
}

export function isEmptyFencedCodeBlock(doc: Text, cb: ParsedFencedCodeBlock): boolean {
  if (!cb.hasBody) return true;
  if (cb.firstBodyLine !== cb.lastBodyLine) return false;
  const bodyText = doc.line(cb.firstBodyLine).text;
  const stripped =
    cb.prefix && bodyText.startsWith(cb.prefix) ? bodyText.slice(cb.prefix.length) : bodyText;
  return stripped.length === 0;
}

export interface CodeBlockLanguageOption {
  value: string;
  label: string;
  aliases?: readonly string[];
}

export const CODE_BLOCK_LANGUAGES: readonly CodeBlockLanguageOption[] = [
  { value: "", label: "" },
  { value: "javascript", label: "JavaScript", aliases: ["js", "mjs", "cjs", "node"] },
  { value: "typescript", label: "TypeScript", aliases: ["ts", "mts", "cts"] },
  { value: "jsx", label: "JSX" },
  { value: "tsx", label: "TSX" },
  { value: "python", label: "Python", aliases: ["py", "python3"] },
  { value: "html", label: "HTML", aliases: ["htm"] },
  { value: "css", label: "CSS" },
  { value: "scss", label: "SCSS", aliases: ["sass"] },
  { value: "json", label: "JSON", aliases: ["jsonc", "json5"] },
  { value: "markdown", label: "Markdown", aliases: ["md"] },
  { value: "bash", label: "Bash", aliases: ["sh", "shell", "zsh"] },
  { value: "sql", label: "SQL" },
  { value: "rust", label: "Rust", aliases: ["rs"] },
  { value: "go", label: "Go", aliases: ["golang"] },
  { value: "java", label: "Java" },
  { value: "c", label: "C" },
  { value: "cpp", label: "C++", aliases: ["c++", "cc", "cxx", "hpp"] },
  { value: "csharp", label: "C#", aliases: ["cs", "c#"] },
  { value: "php", label: "PHP" },
  { value: "ruby", label: "Ruby", aliases: ["rb"] },
  { value: "yaml", label: "YAML", aliases: ["yml"] },
  { value: "xml", label: "XML", aliases: ["svg"] },
  { value: "diff", label: "Diff", aliases: ["patch"] },
  { value: "latex", label: "LaTeX", aliases: ["tex"] },
];

export function resolveSelectLanguageValue(rawLang: string): { value: string; custom: boolean } {
  const normalized = rawLang.trim().toLowerCase();
  if (!normalized) return { value: PLAIN_TEXT_LANG_VALUE, custom: false };

  for (const option of CODE_BLOCK_LANGUAGES) {
    if (!option.value) continue;
    if (option.value === normalized || option.aliases?.includes(normalized)) {
      return { value: option.value, custom: false };
    }
  }

  return { value: rawLang.trim(), custom: true };
}

export class CodeBlockHeaderWidget extends WidgetType {
  readonly hasBody: boolean;

  constructor(hasBody: boolean) {
    super();
    this.hasBody = hasBody;
  }

  get estimatedHeight(): number {
    return 10;
  }

  eq(other: CodeBlockHeaderWidget): boolean {
    return this.hasBody === other.hasBody;
  }

  toDOM(view: EditorView): HTMLElement {
    const header = document.createElement("div");
    header.className = "cm-md-codeblock-header";

    header.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        const pos = view.posAtDOM(header);
        const cb =
          findClosedFencedCodeContainingPos(view.state, pos) ??
          findClosedFencedCodeContainingPos(view.state, Math.max(0, pos - 1));
        if (!cb) return;
        if (cb.hasBody) {
          const targetPos = view.state.doc.line(cb.firstBodyLine).from + cb.prefix.length;
          view.dispatch({
            selection: { anchor: targetPos },
            scrollIntoView: true,
          });
          view.focus();
        } else if (!view.state.readOnly) {
          const insert = `\n${cb.prefix}`;
          view.dispatch({
            changes: { from: cb.openLineTo, to: cb.openLineTo, insert },
            selection: { anchor: cb.openLineTo + insert.length },
            annotations: codeBlockInternalAnnotation.of(true),
            scrollIntoView: true,
            userEvent: "input",
          });
          view.focus();
        }
      } catch {
        // Ignore stale DOM lookups during rapid updates.
      }
    });

    return header;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class CodeBlockFooterWidget extends WidgetType {
  readonly hasBody: boolean;

  constructor(hasBody: boolean) {
    super();
    this.hasBody = hasBody;
  }

  get estimatedHeight(): number {
    return (this.hasBody ? 10 : 36) + 16;
  }

  eq(other: CodeBlockFooterWidget): boolean {
    return this.hasBody === other.hasBody;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-codeblock-footer-wrap";
    const footer = document.createElement("div");
    footer.className = this.hasBody
      ? "cm-md-codeblock-footer"
      : "cm-md-codeblock-footer cm-md-codeblock-footer--empty";
    wrap.appendChild(footer);

    footer.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        const pos = view.posAtDOM(footer);
        const cb =
          findClosedFencedCodeContainingPos(view.state, Math.max(0, pos - 1)) ??
          findClosedFencedCodeContainingPos(view.state, pos);
        if (!cb) return;
        if (cb.hasBody) {
          const targetPos = view.state.doc.line(cb.lastBodyLine).to;
          view.dispatch({
            selection: { anchor: targetPos },
            scrollIntoView: true,
          });
          view.focus();
        } else if (!view.state.readOnly) {
          const insert = `\n${cb.prefix}`;
          view.dispatch({
            changes: { from: cb.openLineTo, to: cb.openLineTo, insert },
            selection: { anchor: cb.openLineTo + insert.length },
            annotations: codeBlockInternalAnnotation.of(true),
            scrollIntoView: true,
            userEvent: "input",
          });
          view.focus();
        }
      } catch {
        // Ignore stale DOM lookups during rapid updates.
      }
    });

    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export const liveCodeBlockGuard = EditorState.transactionFilter.of((tr) => {
  if (tr.annotation(remoteSyncAnnotation) || tr.annotation(codeBlockInternalAnnotation)) {
    return tr;
  }

  // 1. Protect non-editable fence lines against partial deletion or line-merging.
  if (tr.docChanged && tr.isUserEvent("delete")) {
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
      const localBlocks: ParsedFencedCodeBlock[] = [];
      const seenStarts = new Set<number>();
      syntaxTree(tr.startState).iterate({
        from: searchFrom,
        to: searchTo,
        enter(node) {
          if (node.name !== "FencedCode") return undefined;
          const parsed = parseClosedFencedCodeAt(startDoc, node.from, node.to);
          if (parsed && parsed.hasBody && !seenStarts.has(parsed.openLineFrom)) {
            seenStarts.add(parsed.openLineFrom);
            localBlocks.push(parsed);
          }
          return false;
        },
      });
      if (localBlocks.length > 0) {
        let violatesFence = false;
        tr.changes.iterChanges((fromA, toA) => {
          if (violatesFence) return;
          for (const cb of localBlocks) {
            // Allow deleting the entire code block (e.g. full selection / Cmd+A + Backspace).
            if (fromA <= cb.openLineFrom && toA >= cb.closeLineTo) {
              continue;
            }
            // Reject edits that damage opening fence or its trailing newline.
            if (fromA < cb.openLineTo + 1 && toA > cb.openLineFrom) {
              violatesFence = true;
              return;
            }
            // Reject edits that damage closing fence or its preceding newline.
            if (fromA < cb.closeLineTo && toA > cb.closeLineFrom - 1) {
              violatesFence = true;
              return;
            }
            // Reject merging a non-empty preceding line onto the opening fence.
            if (
              cb.startLine > 1 &&
              fromA < cb.openLineFrom &&
              toA === cb.openLineFrom &&
              startDoc.line(cb.startLine - 1).text.length > 0
            ) {
              violatesFence = true;
              return;
            }
            // Reject merging a non-empty following line onto the closing fence.
            if (
              cb.endLine < startDoc.lines &&
              fromA === cb.closeLineTo &&
              toA > cb.closeLineTo &&
              startDoc.line(cb.endLine + 1).text.length > 0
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

  // 2. Keep caret out of non-editable fence lines by jumping cleanly to body or adjacent lines.
  const mainSel = tr.newSelection.main;
  if (mainSel.empty && (tr.selection || tr.docChanged || tr.effects.length > 0)) {
    const head = mainSel.head;
    const headLine = tr.newDoc.lineAt(head);
    // Fast O(1) guard: if the caret is not on a fence-like line, never force `tr.state` computation.
    if (!/^\s*(?:>\s*)*(?:`{3,}|~{3,})/.test(headLine.text)) {
      return tr;
    }
    const cb = findClosedFencedCodeContainingPos(tr.state, head);
    if (cb && cb.hasBody) {
      const mappedOld = tr.changes.mapPos(tr.startState.selection.main.head);
      if (head >= cb.openLineFrom && head <= cb.openLineTo) {
        const target =
          mappedOld > cb.openLineTo
            ? cb.startLine > 1
              ? tr.state.doc.line(cb.startLine - 1).to
              : tr.state.doc.line(cb.firstBodyLine).from + cb.prefix.length
            : tr.state.doc.line(cb.firstBodyLine).from + cb.prefix.length;
        if (target !== head) {
          return [
            tr,
            { selection: { anchor: target }, scrollIntoView: tr.scrollIntoView, sequential: true },
          ];
        }
      } else if (head >= cb.closeLineFrom && head <= cb.closeLineTo) {
        const target =
          mappedOld < cb.closeLineFrom
            ? cb.endLine < tr.state.doc.lines
              ? tr.state.doc.line(cb.endLine + 1).from
              : tr.state.doc.line(cb.lastBodyLine).to
            : tr.state.doc.line(cb.lastBodyLine).to;
        if (target !== head) {
          return [
            tr,
            { selection: { anchor: target }, scrollIntoView: tr.scrollIntoView, sequential: true },
          ];
        }
      }
    }
  }

  return tr;
});
