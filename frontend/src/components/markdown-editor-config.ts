import { Extension, type JSONContent } from "@tiptap/core";
import CharacterCount from "@tiptap/extension-character-count";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import { OrderedList, TaskList, TaskItem } from "@tiptap/extension-list";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
import type { Schema } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { createLowlight, common } from "lowlight";

import {
  getEditorContentLimit,
  MAX_EDITOR_CONTENT_CHARACTERS,
  MAX_EDITOR_CONTENT_LINES,
} from "@/lib/editor-content-limits";

import { serializeClipboardMarkdown } from "./editor-clipboard";
import { createEditorShortcuts, type EditorShortcutCallbacks } from "./editor-shortcuts";
import {
  FootnoteDefinition,
  FootnoteReference,
  getHiddenFootnoteDefinitionPositions,
} from "./markdown-footnote";
import { MathBlock, MathInline } from "./markdown-math";
import { SearchAndReplace } from "./search-and-replace";

export type { EditorShortcutCallbacks } from "./editor-shortcuts";
export const MARKDOWN_COLLABORATION_SYNC_META = "openfic-markdown-y-sync";

const MarkdownOrderedList = OrderedList.extend({
  parseMarkdown(token, helpers) {
    const parsed = OrderedList.config.parseMarkdown!(token, helpers);
    if (Array.isArray(parsed)) return parsed;

    return {
      ...parsed,
      // Empty items need a paragraph to satisfy the listItem schema. Otherwise
      // they are discarded when the saved Markdown is loaded back into Tiptap.
      content: parsed.content?.map((item) => ({
        ...item,
        content:
          item.content?.[0]?.type === "paragraph"
            ? item.content
            : [{ type: "paragraph" }, ...(item.content ?? [])],
      })),
    };
  },
});

function normalizeMarkExclusions(content: JSONContent | JSONContent[]): JSONContent[] {
  const nodes = Array.isArray(content) ? content : [content];
  return nodes.map((node) => {
    if (node.content) {
      return { ...node, content: normalizeMarkExclusions(node.content) };
    }
    const marks = node.marks as unknown as { type: string }[] | undefined;
    if (!marks?.some((m) => m.type === "code")) {
      return node;
    }
    return { ...node, marks: [{ type: "code" }] };
  });
}

function sanitizeMarks(
  marks: JSONContent["marks"],
  schema: Schema,
): JSONContent["marks"] | undefined {
  if (!marks?.length) return undefined;
  const valid = marks.filter((mark) => Boolean(schema.marks[mark.type]));
  if (valid.length === 0) return undefined;
  const codeMark = valid.find((mark) => mark.type === "code");
  if (codeMark) {
    return [{ type: "code" }];
  }
  return valid;
}

function sanitizeInlineNodes(nodes: JSONContent[] | undefined, schema: Schema): JSONContent[] {
  if (!nodes?.length) return [];
  const result: JSONContent[] = [];
  for (const node of nodes) {
    if (!node?.type) continue;
    if (node.type === "text") {
      if (typeof node.text !== "string" || node.text.length === 0) continue;
      const marks = sanitizeMarks(node.marks, schema);
      result.push(
        marks ? { type: "text", text: node.text, marks } : { type: "text", text: node.text },
      );
      continue;
    }
    const nodeType = schema.nodes[node.type];
    if (nodeType?.isInline) {
      if (nodeType.isLeaf) {
        const sanitized: JSONContent = { type: node.type };
        if (node.attrs) sanitized.attrs = node.attrs;
        const marks = sanitizeMarks(node.marks, schema);
        if (marks) sanitized.marks = marks;
        result.push(sanitized);
      } else {
        result.push({
          ...node,
          content: sanitizeInlineNodes(node.content, schema),
        });
      }
      continue;
    }
    if (node.content?.length) {
      result.push(...sanitizeInlineNodes(node.content, schema));
    } else if (typeof node.text === "string" && node.text.length > 0) {
      result.push({ type: "text", text: node.text });
    }
  }
  return result;
}

function extractPlainText(nodes: JSONContent[] | undefined): string {
  if (!nodes?.length) return "";
  let text = "";
  for (const node of nodes) {
    if (typeof node.text === "string") text += node.text;
    if (node.content?.length) text += extractPlainText(node.content);
  }
  return text;
}

function sanitizeBlockNode(node: JSONContent, schema: Schema): JSONContent | null {
  if (!node?.type) return null;
  const nodeType = schema.nodes[node.type];
  if (!nodeType) return null;

  if (node.type === "paragraph" || node.type === "heading" || node.type === "footnoteDefinition") {
    const content = sanitizeInlineNodes(node.content, schema);
    const sanitized: JSONContent = { type: node.type };
    if (node.attrs) sanitized.attrs = node.attrs;
    if (content.length > 0) sanitized.content = content;
    return sanitized;
  }

  if (node.type === "codeBlock") {
    const text = extractPlainText(node.content);
    const sanitized: JSONContent = { type: "codeBlock" };
    if (node.attrs) sanitized.attrs = node.attrs;
    if (text.length > 0) sanitized.content = [{ type: "text", text }];
    return sanitized;
  }

  if (node.type === "horizontalRule") {
    return { type: "horizontalRule" };
  }

  if (node.type === "blockquote") {
    const content = sanitizeBlockList(node.content, schema);
    return {
      type: "blockquote",
      content: content.length > 0 ? content : [{ type: "paragraph" }],
    };
  }

  if (node.type === "bulletList" || node.type === "orderedList") {
    const items: JSONContent[] = [];
    for (const child of node.content ?? []) {
      const rawChildren = child?.type === "listItem" ? child.content : child ? [child] : [];
      const itemBlocks = sanitizeBlockList(rawChildren, schema);
      const content =
        itemBlocks[0]?.type === "paragraph" ? itemBlocks : [{ type: "paragraph" }, ...itemBlocks];
      items.push({ type: "listItem", content });
    }
    if (items.length === 0) return null;
    const sanitized: JSONContent = { type: node.type, content: items };
    if (node.attrs) sanitized.attrs = node.attrs;
    return sanitized;
  }

  if (node.type === "taskList") {
    const items: JSONContent[] = [];
    for (const child of node.content ?? []) {
      const rawChildren = child?.type === "taskItem" ? child.content : child ? [child] : [];
      const itemBlocks = sanitizeBlockList(rawChildren, schema);
      const content =
        itemBlocks[0]?.type === "paragraph" ? itemBlocks : [{ type: "paragraph" }, ...itemBlocks];
      items.push({
        type: "taskItem",
        attrs: child?.type === "taskItem" && child.attrs ? child.attrs : { checked: false },
        content,
      });
    }
    if (items.length === 0) return null;
    return { type: "taskList", content: items };
  }

  if (node.type === "table") {
    const rows: JSONContent[] = [];
    for (const row of node.content ?? []) {
      if (row?.type !== "tableRow") continue;
      const cells: JSONContent[] = [];
      for (const cell of row.content ?? []) {
        if (cell?.type !== "tableCell" && cell?.type !== "tableHeader") continue;
        const cellBlocks = sanitizeBlockList(cell.content, schema);
        const sanitizedCell: JSONContent = {
          type: cell.type,
          content: cellBlocks.length > 0 ? cellBlocks : [{ type: "paragraph" }],
        };
        if (cell.attrs) sanitizedCell.attrs = cell.attrs;
        cells.push(sanitizedCell);
      }
      if (cells.length > 0) {
        rows.push({ type: "tableRow", content: cells });
      }
    }
    if (rows.length === 0) return null;
    return { type: "table", content: rows };
  }

  if (nodeType.isBlock) {
    if (nodeType.isLeaf) {
      return node.attrs ? { type: node.type, attrs: node.attrs } : { type: node.type };
    }
    const content = sanitizeBlockList(node.content, schema);
    return {
      ...node,
      content: content.length > 0 ? content : [{ type: "paragraph" }],
    };
  }

  return null;
}

function sanitizeBlockList(nodes: JSONContent[] | undefined, schema: Schema): JSONContent[] {
  if (!nodes?.length) return [];
  const blocks: JSONContent[] = [];
  let inlineBuffer: JSONContent[] = [];

  const flushInlineBuffer = () => {
    const inlineNodes = sanitizeInlineNodes(inlineBuffer, schema);
    inlineBuffer = [];
    if (inlineNodes.length > 0) {
      blocks.push({ type: "paragraph", content: inlineNodes });
    }
  };

  for (const node of nodes) {
    if (!node?.type) continue;
    const nodeType = schema.nodes[node.type];
    if (!nodeType) {
      if (node.content?.length) {
        flushInlineBuffer();
        blocks.push(...sanitizeBlockList(node.content, schema));
      } else if (typeof node.text === "string" && node.text.length > 0) {
        inlineBuffer.push({ type: "text", text: node.text });
      }
      continue;
    }
    if (nodeType.isInline || node.type === "text") {
      inlineBuffer.push(node);
      continue;
    }
    flushInlineBuffer();
    const block = sanitizeBlockNode(node, schema);
    if (block) blocks.push(block);
  }

  flushInlineBuffer();
  return blocks;
}

export function sanitizeParsedMarkdownDoc(parsed: JSONContent, schema: Schema): JSONContent {
  const blocks = sanitizeBlockList(parsed.content, schema);
  return {
    type: "doc",
    content: blocks.length > 0 ? blocks : [{ type: "paragraph" }],
  };
}

const SafeMarkdown = Markdown.extend({
  onBeforeCreate(event) {
    this.parent?.(event);
    const manager = this.editor.markdown;
    if (!manager) return;

    const rawParse = manager.parse.bind(manager);
    const editor = this.editor;
    manager.parse = (markdown: string) => {
      const parsed = rawParse(markdown);
      return sanitizeParsedMarkdownDoc(parsed, editor.schema);
    };

    if (
      this.editor.options.content &&
      typeof this.editor.options.content === "object" &&
      !Array.isArray(this.editor.options.content) &&
      (this.editor.options.content as JSONContent).type === "doc"
    ) {
      this.editor.options.content = sanitizeParsedMarkdownDoc(
        this.editor.options.content as JSONContent,
        editor.schema,
      );
    }
  },
});

function unwrapSingleParagraph(content: JSONContent[]): JSONContent[] | null {
  if (content.length !== 1) {
    return null;
  }
  const node = content[0];
  if (node.type !== "paragraph" || !node.content?.length) {
    return null;
  }
  return node.content;
}

const MarkdownClipboard = Extension.create({
  name: "markdownClipboard",
  priority: 1000,

  addProseMirrorPlugins() {
    const editor = this.editor;

    return [
      new Plugin({
        props: {
          handlePaste(view, event) {
            const data = event.clipboardData;
            if (!data) {
              return false;
            }

            const { selection } = view.state;
            const $pos = selection.$from;
            for (let depth = $pos.depth; depth > 0; depth -= 1) {
              if ($pos.node(depth).type.name === "codeBlock") {
                return false;
              }
            }
            const activeMarks = selection.$from.marks();
            if (activeMarks.some((m) => m.type.name === "code")) {
              return false;
            }

            let text = data.getData("text/plain");
            if (!text) {
              const html = data.getData("text/html");
              if (!html) {
                return false;
              }
              const doc = new DOMParser().parseFromString(html, "text/html");
              text = doc.body.textContent ?? "";
            }

            if (!text || !editor.markdown) {
              return false;
            }

            const json = editor.markdown.parse(text);
            if (!json.content?.length) {
              return false;
            }
            const parsed = normalizeMarkExclusions(json.content);
            const content = unwrapSingleParagraph(parsed) ?? parsed;
            editor.commands.insertContent(content);
            return true;
          },
          clipboardTextSerializer(slice) {
            if (!editor.markdown) {
              return "";
            }
            const content = slice.content.toJSON() as JSONContent[];
            return serializeClipboardMarkdown(editor.markdown, { type: "doc", content });
          },
        },
      }),
    ];
  },
});

export function createMarkdownCollaborationContentLimitExtension(
  onLimitExceeded: (content: string) => void,
) {
  return Extension.create({
    name: "markdownCollaborationContentLimit",

    addProseMirrorPlugins() {
      const editor = this.editor;

      return [
        new Plugin({
          filterTransaction(tr, state) {
            if (!tr.docChanged) return true;
            if (tr.getMeta(MARKDOWN_COLLABORATION_SYNC_META)) return true;

            const safeFastBound =
              Math.min(MAX_EDITOR_CONTENT_CHARACTERS, MAX_EDITOR_CONTENT_LINES) * 0.7;
            if (tr.doc.content.size <= safeFastBound) {
              return true;
            }

            const serializeDoc = (doc: typeof tr.doc) => {
              const plain = doc.textBetween(0, doc.content.size, "\n", "\n");
              if (
                plain.length <= MAX_EDITOR_CONTENT_CHARACTERS * 0.7 &&
                plain.split("\n").length <= MAX_EDITOR_CONTENT_LINES * 0.7
              ) {
                return plain;
              }
              try {
                return editor.markdown?.serialize(doc.toJSON()) ?? plain;
              } catch {
                return plain;
              }
            };

            const nextText = serializeDoc(tr.doc);
            const nextLimit = getEditorContentLimit(nextText);
            if (nextLimit.isWithinLimit) {
              return true;
            }

            const prevText = serializeDoc(state.doc);
            const prevLimit = getEditorContentLimit(prevText);
            const reducesLines = nextLimit.lineCount < prevLimit.lineCount;
            const reducesChars = nextLimit.characterCount < prevLimit.characterCount;
            if (
              (prevLimit.characterCount > MAX_EDITOR_CONTENT_CHARACTERS &&
                reducesChars &&
                nextLimit.lineCount <= Math.max(prevLimit.lineCount, MAX_EDITOR_CONTENT_LINES)) ||
              (prevLimit.lineCount > MAX_EDITOR_CONTENT_LINES &&
                reducesLines &&
                nextLimit.characterCount <=
                  Math.max(prevLimit.characterCount, MAX_EDITOR_CONTENT_CHARACTERS))
            ) {
              return true;
            }

            onLimitExceeded(nextText);
            return false;
          },
        }),
      ];
    },
  });
}

const sharedLowlight = createLowlight(common);

export interface MarkdownEditorExtensionsOptions {
  placeholder?: string;
  shortcuts?: EditorShortcutCallbacks;
  collaborationContentLimit?: (content: string) => void;
}

export function createMarkdownEditorExtensions(options: MarkdownEditorExtensionsOptions = {}) {
  const { placeholder = "", shortcuts, collaborationContentLimit } = options;

  const extensions = [
    StarterKit.configure({
      codeBlock: false,
      orderedList: false,
      link: {
        openOnClick: false,
      },
      trailingNode: {
        notAfter: ["paragraph", "footnoteDefinition"],
      },
    }),
    MarkdownOrderedList,
    FootnoteReference,
    FootnoteDefinition,
    MathBlock,
    MathInline,
    TableKit,
    TaskList,
    TaskItem.configure({ nested: true }),
    CodeBlockLowlight.configure({
      lowlight: sharedLowlight,
    }),
    Placeholder.configure({
      placeholder,
    }),
    CharacterCount,
    SafeMarkdown,
    MarkdownClipboard,
    SearchAndReplace.configure({
      getSkippedNodePositions: getHiddenFootnoteDefinitionPositions,
    }),
  ];

  if (collaborationContentLimit) {
    extensions.push(createMarkdownCollaborationContentLimitExtension(collaborationContentLimit));
  }

  if (shortcuts) {
    extensions.push(createEditorShortcuts(shortcuts));
  }

  return extensions;
}
