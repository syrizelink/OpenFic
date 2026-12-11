import { Extension, type JSONContent } from "@tiptap/core";
import CharacterCount from "@tiptap/extension-character-count";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import { OrderedList, TaskList, TaskItem } from "@tiptap/extension-list";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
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
    }),
    MarkdownOrderedList,
    TableKit,
    TaskList,
    TaskItem.configure({ nested: true }),
    CodeBlockLowlight.configure({
      lowlight: createLowlight(common),
    }),
    Placeholder.configure({
      placeholder,
    }),
    CharacterCount,
    Markdown,
    MarkdownClipboard,
  ];

  if (collaborationContentLimit) {
    extensions.push(createMarkdownCollaborationContentLimitExtension(collaborationContentLimit));
  }

  if (shortcuts) {
    extensions.push(createEditorShortcuts(shortcuts));
  }

  return extensions;
}
