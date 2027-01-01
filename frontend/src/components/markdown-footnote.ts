import { mergeAttributes, Node, type JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface CollectedFootnoteItem {
  label: string;
  index: number;
  text: string;
  content: JSONContent[];
  refCount: number;
  defPos: number;
}

const footnoteRefDecorationKey = new PluginKey("markdownFootnoteRefDecorations");

function hasFootnoteNodeInRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  includeDefinitions: boolean,
): boolean {
  const clampedFrom = Math.max(0, Math.min(from, doc.content.size));
  const clampedTo = Math.max(clampedFrom, Math.min(to, doc.content.size));
  let found = false;
  doc.nodesBetween(clampedFrom, clampedTo, (node) => {
    if (found) return false;
    if (
      node.type.name === "footnoteReference" ||
      (includeDefinitions && node.type.name === "footnoteDefinition")
    ) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

export function transactionMayAffectFootnotes(
  oldDoc: ProseMirrorNode,
  newDoc: ProseMirrorNode,
  tr: Transaction,
  hasExistingFootnotes: boolean,
  includeDefinitions = false,
): boolean {
  if (tr.mapping.maps.length !== 1) return true;
  let affected = false;
  tr.mapping.maps[0].forEach((oldStart, oldEnd, newStart, newEnd) => {
    if (affected) return;
    if (hasFootnoteNodeInRange(newDoc, newStart, newEnd, includeDefinitions)) {
      affected = true;
      return;
    }
    if (
      hasExistingFootnotes &&
      hasFootnoteNodeInRange(oldDoc, oldStart, oldEnd, includeDefinitions)
    ) {
      affected = true;
    }
  });
  return affected;
}

function buildFootnoteRefDecorations(doc: ProseMirrorNode): DecorationSet {
  const counts = new Map<string, number>();
  const decorations: Decoration[] = [];

  doc.descendants((node, pos) => {
    if (node.type.name !== "footnoteReference") return;
    const label = (node.textContent || String(node.attrs.label ?? "1")).trim() || "1";
    const occ = counts.get(label) ?? 0;
    counts.set(label, occ + 1);

    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, {
        "data-footnote-ref": label,
        "data-footnote-occ": String(occ),
        "data-footnote-ref-key": `${label}:${occ}`,
      }),
    );
  });

  if (decorations.length === 0) return DecorationSet.empty;
  return DecorationSet.create(doc, decorations);
}

export function areCollectedFootnotesEqual(
  prev: readonly CollectedFootnoteItem[],
  next: readonly CollectedFootnoteItem[],
): boolean {
  if (prev.length !== next.length) return false;
  if (prev.length === 0) return true;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (
      a.label !== b.label ||
      a.index !== b.index ||
      a.text !== b.text ||
      a.refCount !== b.refCount ||
      a.defPos !== b.defPos ||
      JSON.stringify(a.content) !== JSON.stringify(b.content)
    ) {
      return false;
    }
  }
  return true;
}

export function extractDocumentFootnotes(doc: ProseMirrorNode): CollectedFootnoteItem[] {
  const refOrder: string[] = [];
  const refCounts = new Map<string, number>();
  const defMap = new Map<string, { text: string; content: JSONContent[]; defPos: number }>();
  const defOrder: string[] = [];

  doc.descendants((node, pos) => {
    if (node.type.name === "footnoteReference") {
      const label = (node.textContent || String(node.attrs.label ?? "")).trim();
      if (label) {
        if (!refCounts.has(label)) {
          refOrder.push(label);
        }
        refCounts.set(label, (refCounts.get(label) ?? 0) + 1);
      }
      return;
    }

    if (node.type.name === "footnoteDefinition") {
      const label = String(node.attrs.label ?? "").trim();
      if (!label) return;
      const json = node.toJSON() as JSONContent;
      if (!defMap.has(label)) {
        defOrder.push(label);
      }
      defMap.set(label, {
        text: node.textContent.trim(),
        content: json.content ?? [],
        defPos: pos,
      });
    }
  });

  const orderedLabels: string[] = [];
  const added = new Set<string>();

  for (const label of refOrder) {
    if (defMap.has(label) && !added.has(label)) {
      orderedLabels.push(label);
      added.add(label);
    }
  }
  for (const label of defOrder) {
    if (!added.has(label)) {
      orderedLabels.push(label);
      added.add(label);
    }
  }

  return orderedLabels.map((label, idx) => {
    const def = defMap.get(label)!;
    return {
      label,
      index: idx + 1,
      text: def.text,
      content: def.content,
      refCount: refCounts.get(label) ?? 0,
      defPos: def.defPos,
    };
  });
}

export function getHiddenFootnoteDefinitionPositions(doc: ProseMirrorNode): Set<number> {
  const latestPosByLabel = new Map<string, number>();
  const hidden = new Set<number>();

  doc.descendants((node, pos) => {
    if (node.type.name !== "footnoteDefinition") return;
    const label = String(node.attrs.label ?? "").trim();
    if (!label) {
      hidden.add(pos);
      return false;
    }
    const prevPos = latestPosByLabel.get(label);
    if (prevPos !== undefined) {
      hidden.add(prevPos);
    }
    latestPosByLabel.set(label, pos);
    return false;
  });

  return hidden;
}

export function getMaxFootnoteNumberFromDoc(doc: ProseMirrorNode): number {
  let maxNum = 0;
  doc.descendants((node) => {
    if (node.type.name === "footnoteReference" || node.type.name === "footnoteDefinition") {
      const label =
        node.type.name === "footnoteReference"
          ? (node.textContent || String(node.attrs.label ?? "")).trim()
          : String(node.attrs.label ?? "").trim();
      const num = Number.parseInt(label, 10);
      if (Number.isInteger(num) && num > maxNum && String(num) === label) {
        maxNum = num;
      }
    }
  });
  return maxNum;
}

export function getMaxFootnoteNumberFromSource(source: string): number {
  let maxNum = 0;
  const regex = /\[\^([^\]\s]+)\]/g;
  let match = regex.exec(source);
  while (match !== null) {
    const label = match[1];
    const num = Number.parseInt(label, 10);
    if (Number.isInteger(num) && num > maxNum && String(num) === label) {
      maxNum = num;
    }
    match = regex.exec(source);
  }
  return maxNum;
}

export function getNextFootnoteLabelFromDoc(doc: ProseMirrorNode): string {
  const usedNumbers = new Set<number>();
  doc.descendants((node) => {
    if (node.type.name === "footnoteReference" || node.type.name === "footnoteDefinition") {
      const label =
        node.type.name === "footnoteReference"
          ? (node.textContent || String(node.attrs.label ?? "")).trim()
          : String(node.attrs.label ?? "").trim();
      const num = Number.parseInt(label, 10);
      if (Number.isInteger(num) && num > 0 && String(num) === label) {
        usedNumbers.add(num);
      }
    }
  });

  let next = 1;
  while (usedNumbers.has(next)) {
    next += 1;
  }
  return String(next);
}

export function getNextFootnoteLabelFromSource(source: string): string {
  const usedNumbers = new Set<number>();
  const regex = /\[\^([^\]\s]+)\]/g;
  let match = regex.exec(source);
  while (match !== null) {
    const label = match[1];
    const num = Number.parseInt(label, 10);
    if (Number.isInteger(num) && num > 0 && String(num) === label) {
      usedNumbers.add(num);
    }
    match = regex.exec(source);
  }

  let next = 1;
  while (usedNumbers.has(next)) {
    next += 1;
  }
  return String(next);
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

export function extractSourceFootnotes(source: string): CollectedFootnoteItem[] {
  if (!source || !source.includes("[^")) return [];

  const refOrder: string[] = [];
  const refCounts = new Map<string, number>();
  const defMap = new Map<string, { text: string; defPos: number }>();
  const defOrder: string[] = [];

  const lines = source.split("\n");
  let offset = 0;
  let fence: { char: "`" | "~"; len: number } | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const lineOffset = offset;
    offset += line.length + 1;

    const delim = getFenceDelimiter(line);
    if (fence) {
      if (delim && delim.isClosing && delim.char === fence.char && delim.len >= fence.len) {
        fence = null;
      }
      i += 1;
      continue;
    }
    if (delim) {
      fence = delim;
      i += 1;
      continue;
    }

    const defMatch = /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/.exec(line);
    if (defMatch) {
      const label = defMatch[1].trim();
      const parts = [defMatch[2]];
      let j = i + 1;
      while (j < lines.length) {
        const cont = lines[j] ?? "";
        if (/^(?: {2,}|\t)/.test(cont)) {
          parts.push(cont.replace(/^(?: {2,}|\t)/, ""));
          offset += cont.length + 1;
          j += 1;
        } else {
          break;
        }
      }
      if (label) {
        if (!defMap.has(label)) {
          defOrder.push(label);
        }
        defMap.set(label, {
          text: parts.join("\n").trim(),
          defPos: lineOffset,
        });
      }
      i = j;
      continue;
    }

    const refRegex = /\[\^([^\]\s]+)\](?!:)/g;
    let refMatch = refRegex.exec(line);
    while (refMatch !== null) {
      const label = refMatch[1].trim();
      if (label) {
        if (!refCounts.has(label)) {
          refOrder.push(label);
        }
        refCounts.set(label, (refCounts.get(label) ?? 0) + 1);
      }
      refMatch = refRegex.exec(line);
    }

    i += 1;
  }

  const orderedLabels: string[] = [];
  const added = new Set<string>();
  for (const label of refOrder) {
    if (defMap.has(label) && !added.has(label)) {
      orderedLabels.push(label);
      added.add(label);
    }
  }
  for (const label of defOrder) {
    if (!added.has(label)) {
      orderedLabels.push(label);
      added.add(label);
    }
  }

  return orderedLabels.map((label, idx) => {
    const def = defMap.get(label)!;
    return {
      label,
      index: idx + 1,
      text: def.text,
      content: [],
      refCount: refCounts.get(label) ?? 0,
      defPos: def.defPos,
    };
  });
}

export function findSourceFootnoteDefinitionOffset(source: string, label: string): number | null {
  const footnotes = extractSourceFootnotes(source);
  return footnotes.find((item) => item.label === label)?.defPos ?? null;
}

export const FootnoteReference = Node.create({
  name: "footnoteReference",
  group: "inline",
  inline: true,
  content: "text*",
  marks: "",
  isolating: true,
  selectable: true,

  addAttributes() {
    return {
      label: {
        default: "1",
        parseHTML: (element) =>
          element.getAttribute("data-footnote-ref") ??
          element.textContent?.replace(/^\[|\]$/g, "").trim() ??
          "1",
        renderHTML: (attributes) => ({
          "data-footnote-ref": String(attributes.label ?? "1"),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "sup[data-footnote-ref]" }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const label = (node.textContent || String(node.attrs.label ?? "1")).trim() || "1";
    return [
      "sup",
      mergeAttributes(HTMLAttributes, {
        class: "markdown-footnote-ref",
        "data-footnote-ref": label,
      }),
      0,
    ];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: footnoteRefDecorationKey,
        state: {
          init(_, state) {
            return buildFootnoteRefDecorations(state.doc);
          },
          apply(tr, oldSet, oldState, newState) {
            if (!tr.docChanged) return oldSet;
            const hasExisting = oldSet !== DecorationSet.empty;
            if (
              !transactionMayAffectFootnotes(oldState.doc, newState.doc, tr, hasExisting, false)
            ) {
              return hasExisting ? oldSet.map(tr.mapping, newState.doc) : oldSet;
            }
            return buildFootnoteRefDecorations(newState.doc);
          },
        },
        props: {
          decorations(state) {
            return footnoteRefDecorationKey.getState(state) as DecorationSet | undefined;
          },
        },
      }),
    ];
  },

  markdownTokenName: "footnoteReference",

  markdownTokenizer: {
    name: "footnoteReference",
    level: "inline",
    start(src: string) {
      return src.indexOf("[^");
    },
    tokenize(src: string) {
      const match = /^\[\^([^\]\s]+)\](?!:)/.exec(src);
      if (!match) return undefined;
      return {
        type: "footnoteReference",
        raw: match[0],
        label: match[1],
      };
    },
  },

  parseMarkdown(token) {
    const label = String((token as { label?: string }).label ?? "1");
    return {
      type: "footnoteReference",
      attrs: { label },
      content: label ? [{ type: "text", text: label }] : undefined,
    };
  },

  renderMarkdown(node, helpers) {
    const text = helpers.renderChildren(node.content ?? []).trim();
    const label = text || String(node.attrs?.label ?? "1");
    return `[^${label}]`;
  },
});

export const FootnoteDefinition = Node.create({
  name: "footnoteDefinition",
  group: "block",
  content: "inline*",
  defining: true,
  selectable: false,

  addAttributes() {
    return {
      label: {
        default: "1",
        parseHTML: (element) =>
          element.getAttribute("data-footnote-def-source") ??
          element.getAttribute("data-footnote-def") ??
          "1",
        renderHTML: (attributes) => ({
          "data-footnote-def-source": String(attributes.label ?? "1"),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-footnote-def-source]" }, { tag: "div[data-footnote-def]" }];
  },

  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        const { state, view } = this.editor;
        const { selection, doc } = state;
        if (!selection.empty) return false;

        const { $from } = selection;
        if ($from.depth !== 1 || $from.parentOffset !== 0) return false;

        const currentIndex = $from.index(0);
        if (currentIndex === 0) return false;

        const prevSibling = doc.child(currentIndex - 1);
        if (prevSibling.type.name !== "footnoteDefinition") return false;

        const currentNode = $from.parent;
        const currentFrom = $from.before(1);
        const currentTo = $from.after(1);

        let prevVisibleIndex = currentIndex - 1;
        while (
          prevVisibleIndex >= 0 &&
          doc.child(prevVisibleIndex).type.name === "footnoteDefinition"
        ) {
          prevVisibleIndex -= 1;
        }

        if (currentNode.type.name === "paragraph" && currentNode.content.size === 0) {
          let hasOtherVisibleBlock = prevVisibleIndex >= 0;
          if (!hasOtherVisibleBlock) {
            for (let i = currentIndex + 1; i < doc.childCount; i += 1) {
              if (doc.child(i).type.name !== "footnoteDefinition") {
                hasOtherVisibleBlock = true;
                break;
              }
            }
          }
          if (!hasOtherVisibleBlock) return false;

          const tr = state.tr.delete(currentFrom, currentTo);
          if (prevVisibleIndex >= 0) {
            let targetPos = 0;
            for (let i = 0; i <= prevVisibleIndex; i += 1) {
              targetPos += tr.doc.child(i).nodeSize;
            }
            tr.setSelection(TextSelection.near(tr.doc.resolve(Math.max(0, targetPos - 1)), -1));
          } else {
            tr.setSelection(
              TextSelection.near(tr.doc.resolve(Math.min(currentFrom, tr.doc.content.size)), 1),
            );
          }
          view.dispatch(tr.scrollIntoView());
          return true;
        }

        if (prevVisibleIndex >= 0) {
          const prevVisibleNode = doc.child(prevVisibleIndex);
          if (prevVisibleNode.isTextblock && currentNode.isTextblock) {
            let prevEndPos = 0;
            for (let i = 0; i <= prevVisibleIndex; i += 1) {
              prevEndPos += doc.child(i).nodeSize;
            }
            const insertPos = prevEndPos - 1;
            const tr = state.tr;
            tr.delete(currentFrom, currentTo);
            if (currentNode.content.size > 0) {
              tr.insert(insertPos, currentNode.content);
            }
            tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos), 1));
            view.dispatch(tr.scrollIntoView());
            return true;
          }
        }

        return false;
      },
    };
  },

  renderHTML({ node, HTMLAttributes }) {
    const label = String(node.attrs.label ?? "1");
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        class: "markdown-footnote-def-source",
        "data-footnote-def-source": label,
        contenteditable: "false",
      }),
      0,
    ];
  },

  markdownTokenName: "footnoteDefinition",

  markdownTokenizer: {
    name: "footnoteDefinition",
    level: "block",
    start(src: string) {
      const match = /^\[\^[^\]\s]+\]:/m.exec(src);
      return match?.index ?? -1;
    },
    tokenize(src: string, _tokens, lexer) {
      const match = /^\[\^([^\]\s]+)\]:[ \t]*([^\n]*(?:\n(?: {2,}|\t)[^\n]*)*)(?:\n+|$)/.exec(src);
      if (!match) return undefined;
      const label = match[1];
      const text = match[2].replace(/\n(?: {2,}|\t)/g, "\n").trim();
      return {
        type: "footnoteDefinition",
        raw: match[0],
        label,
        text,
        tokens: lexer.inlineTokens(text),
      };
    },
  },

  parseMarkdown(token, helpers) {
    const typed = token as { label?: string; tokens?: Parameters<typeof helpers.parseInline>[0] };
    return {
      type: "footnoteDefinition",
      attrs: {
        label: String(typed.label ?? "1"),
      },
      content: helpers.parseInline(typed.tokens ?? []),
    };
  },

  renderMarkdown(node, helpers) {
    const label = String(node.attrs?.label ?? "1");
    const body = helpers.renderChildren(node.content ?? []);
    return `[^${label}]: ${body}`;
  },
});
