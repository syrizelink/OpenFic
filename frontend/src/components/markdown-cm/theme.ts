import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

export const markdownHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: "var(--cm-tok-heading)", fontWeight: "700" },
  { tag: tags.strong, color: "var(--cm-tok-accent)", fontWeight: "700" },
  { tag: tags.emphasis, color: "var(--cm-tok-emphasis)", fontStyle: "italic" },
  { tag: tags.strikethrough, color: "var(--cm-tok-muted)", textDecoration: "line-through" },
  { tag: tags.link, color: "var(--cm-tok-link)" },
  { tag: tags.url, color: "var(--cm-tok-url)", textDecoration: "underline" },
  { tag: tags.monospace, color: "var(--cm-tok-code)" },
  { tag: tags.quote, color: "var(--cm-tok-muted)", fontStyle: "italic" },
  { tag: [tags.list, tags.labelName], color: "var(--cm-tok-heading)" },
  { tag: [tags.processingInstruction, tags.punctuation, tags.meta], color: "var(--cm-tok-muted)" },
  { tag: tags.comment, color: "var(--cm-tok-comment)", fontStyle: "italic" },
  { tag: tags.keyword, color: "var(--cm-tok-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--cm-tok-string)" },
  { tag: [tags.number, tags.bool, tags.atom, tags.null], color: "var(--cm-tok-number)" },
  {
    tag: [tags.className, tags.typeName, tags.namespace, tags.macroName],
    color: "var(--cm-tok-type)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.variableName),
    ],
    color: "var(--cm-tok-title)",
  },
  {
    tag: [tags.attributeName, tags.propertyName, tags.variableName],
    color: "var(--cm-tok-attribute)",
  },
  { tag: tags.tagName, color: "var(--cm-tok-section)" },
  { tag: tags.operator, color: "var(--cm-tok-meta)" },
  { tag: tags.inserted, color: "var(--cm-tok-string)" },
  { tag: tags.deleted, color: "var(--cm-tok-section)" },
]);

export const livePreviewHighlightStyle = HighlightStyle.define([
  { tag: tags.comment, color: "var(--cm-tok-comment)", fontStyle: "italic" },
  { tag: tags.keyword, color: "var(--cm-tok-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--cm-tok-string)" },
  { tag: [tags.number, tags.bool, tags.atom, tags.null], color: "var(--cm-tok-number)" },
  {
    tag: [tags.className, tags.typeName, tags.namespace, tags.macroName],
    color: "var(--cm-tok-type)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.variableName),
    ],
    color: "var(--cm-tok-title)",
  },
  {
    tag: [tags.attributeName, tags.propertyName, tags.variableName],
    color: "var(--cm-tok-attribute)",
  },
  { tag: tags.tagName, color: "var(--cm-tok-section)" },
  { tag: tags.operator, color: "var(--cm-tok-meta)" },
  { tag: tags.inserted, color: "var(--cm-tok-string)" },
  { tag: tags.deleted, color: "var(--cm-tok-section)" },
]);

export const sourceSyntaxHighlighting = syntaxHighlighting(markdownHighlightStyle);
export const liveSyntaxHighlighting = syntaxHighlighting(livePreviewHighlightStyle);

export const baseEditorTheme = EditorView.theme({
  "&": {
    backgroundColor: "transparent",
    color: "var(--gray-12)",
    fontSize: "var(--font-size-editor)",
    minHeight: "400px",
  },
  "&.cm-focused": {
    outline: "none",
  },
  "& > .cm-scroller": {
    position: "relative",
    fontFamily: "inherit",
    overflow: "visible",
    minHeight: "400px",
  },
  "& > .cm-scroller > .cm-content": {
    minHeight: "400px",
    padding: "0",
    caretColor: "var(--gray-12)",
  },
  ".cm-line": {
    padding: "0",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--gray-12)",
    borderLeftWidth: "1.5px",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--accent-a5)",
    },
  ".cm-placeholder": {
    color: "var(--gray-a9)",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--gray-a9)",
    fontFamily: "var(--code-font-family, ui-monospace, monospace)",
    fontVariantNumeric: "tabular-nums",
    userSelect: "none",
  },
  ".cm-activeLine": {
    backgroundColor: "transparent",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--gray-11)",
  },
});

export const livePreviewTheme = EditorView.theme({
  "&": {
    fontFamily: "inherit",
    lineHeight: "1.8",
  },
  "& > .cm-scroller": {
    fontFamily: "inherit",
    lineHeight: "1.8",
  },
});

export const sourceModeTheme = EditorView.theme({
  "&": {
    fontFamily: "var(--code-font-family, ui-monospace, monospace)",
    lineHeight: "1.8",
  },
  "& > .cm-scroller": {
    fontFamily: "var(--code-font-family, ui-monospace, monospace)",
    lineHeight: "1.8",
  },
  "& > .cm-scroller > .cm-content": {
    fontFamily: "var(--code-font-family, ui-monospace, monospace)",
  },
});
