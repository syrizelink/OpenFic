import type { MarkdownManager } from "@tiptap/markdown";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import type { Editor } from "@tiptap/react";

export interface MarkdownLineNumberItem {
  lineNumber: number;
  top: number;
  height: number;
}

const DEFAULT_FALLBACK_LINE_HEIGHT = 28.8;
const POSITION_EPSILON = 0.5;

interface LexedToken {
  type: string;
  raw?: string;
  text?: string;
  tokens?: LexedToken[];
  items?: LexedToken[];
  rows?: unknown[][];
  typeMarker?: string;
}

type SourceBlockEntry =
  | {
      kind: "textblock";
      lines: number[];
      inlineEndLine?: number;
      isEmptyParagraph?: boolean;
      optionalEmpty?: boolean;
    }
  | { kind: "code"; lines: number[] }
  | { kind: "hr"; line: number }
  | { kind: "table"; rowLines: number[] }
  | { kind: "blockquote"; children: SourceBlockEntry[] }
  | { kind: "listItem"; children: SourceBlockEntry[] };

export interface MarkdownDocLineInfo {
  lineNumbers: (number | null)[];
  lineSpans: number[];
}

export function getMarkdownLineNumberDigits(lineCount: number): number {
  return String(Math.max(lineCount, 1)).length;
}

export function areMarkdownLineNumberItemsEqual(
  prev: readonly MarkdownLineNumberItem[],
  next: readonly MarkdownLineNumberItem[],
): boolean {
  if (prev.length !== next.length) return false;

  for (let index = 0; index < prev.length; index += 1) {
    const a = prev[index];
    const b = next[index];
    if (
      a.lineNumber !== b.lineNumber ||
      Math.abs(a.top - b.top) >= POSITION_EPSILON ||
      Math.abs(a.height - b.height) >= POSITION_EPSILON
    ) {
      return false;
    }
  }

  return true;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

function countHardBreaks(node: ProseMirrorNode): number {
  let count = 0;
  node.forEach((child) => {
    if (child.type.name === "hardBreak") count += 1;
  });
  return count;
}

function isEmptyParagraphNode(node: ProseMirrorNode): boolean {
  return node.type.name === "paragraph" && node.content.size === 0;
}

function isListContainerNode(node: ProseMirrorNode): boolean {
  return (
    node.type.name === "bulletList" ||
    node.type.name === "orderedList" ||
    node.type.name === "taskList"
  );
}

function emitCanonicalNode(node: ProseMirrorNode, startLine: number, out: number[]): number {
  const { name } = node.type;

  if (name === "paragraph" || name === "heading") {
    const breakCount = countHardBreaks(node);
    for (let offset = 0; offset <= breakCount; offset += 1) {
      out.push(startLine + offset);
    }
    return breakCount;
  }

  if (name === "horizontalRule") {
    out.push(startLine);
    return 0;
  }

  if (name === "codeBlock") {
    const lineCount = Math.max(1, node.textContent.split("\n").length);
    for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
      out.push(startLine + 1 + lineIndex);
    }
    return lineCount + 1;
  }

  if (name === "blockquote") {
    let cursor = startLine;
    for (let index = 0; index < node.childCount; index += 1) {
      if (index > 0) cursor += 2;
      cursor += emitCanonicalNode(node.child(index), cursor, out);
    }
    return cursor - startLine;
  }

  if (isListContainerNode(node)) {
    let cursor = startLine;
    for (let index = 0; index < node.childCount; index += 1) {
      if (index > 0) cursor += 1;
      cursor += emitCanonicalNode(node.child(index), cursor, out);
    }
    return cursor - startLine;
  }

  if (name === "listItem" || name === "taskItem") {
    if (node.childCount === 0) return 0;
    let cursor = startLine + emitCanonicalNode(node.child(0), startLine, out);
    for (let index = 1; index < node.childCount; index += 1) {
      const child = node.child(index);
      cursor += child.type.name === "paragraph" ? 2 : 1;
      cursor += emitCanonicalNode(child, cursor, out);
    }
    return cursor - startLine;
  }

  if (name === "table") {
    const hasHeader = node.firstChild?.firstChild?.type.name === "tableHeader";
    for (let rowIndex = 0; rowIndex < node.childCount; rowIndex += 1) {
      if (hasHeader) {
        out.push(rowIndex === 0 ? startLine + 1 : startLine + 2 + rowIndex);
      } else {
        out.push(startLine + 3 + rowIndex);
      }
    }
    return (hasHeader ? 2 : 3) + node.childCount;
  }

  if (node.isLeaf) {
    out.push(startLine);
    return 0;
  }

  if (node.inlineContent) {
    const breakCount = countHardBreaks(node);
    for (let offset = 0; offset <= breakCount; offset += 1) {
      out.push(startLine + offset);
    }
    return breakCount;
  }

  let cursor = startLine;
  for (let index = 0; index < node.childCount; index += 1) {
    if (index > 0) cursor += 2;
    cursor += emitCanonicalNode(node.child(index), cursor, out);
  }
  return cursor - startLine;
}

/**
 * 按照 Tiptap Markdown 序列化的规则计算文档每个逻辑视觉行对应的 1-based 源码行号。
 */
export function computeCanonicalMarkdownLineNumbers(doc: ProseMirrorNode): number[] {
  const result: number[] = [];
  let cursor = 1;
  for (let index = 0; index < doc.childCount; index += 1) {
    if (index > 0) cursor += 2;
    cursor += emitCanonicalNode(doc.child(index), cursor, result);
  }
  return result;
}

function collectInlineHardBreakLines(
  inlineTokens: readonly LexedToken[] | undefined,
  startLine: number,
): { lines: number[]; endLine: number } {
  const lines = [startLine];
  let cursor = startLine;

  const walk = (tokens: readonly LexedToken[] | undefined) => {
    if (!tokens) return;
    for (const token of tokens) {
      if (token.type === "br") {
        cursor += countNewlines(token.raw ?? "\n");
        lines.push(cursor);
      } else if (token.tokens?.length) {
        const beforeCursor = cursor;
        walk(token.tokens);
        const childNewlines = cursor - beforeCursor;
        const rawNewlines = countNewlines(token.raw ?? "");
        if (rawNewlines > childNewlines) {
          cursor += rawNewlines - childNewlines;
        }
      } else if (token.raw) {
        cursor += countNewlines(token.raw);
      }
    }
  };

  walk(inlineTokens);
  return { lines, endLine: cursor };
}

function isEmptyNbspParagraphText(text: string | undefined): boolean {
  if (!text) return false;
  const cleaned = text
    .replace(/&nbsp;/g, "")
    .replace(/\u00A0/g, "")
    .trim();
  return cleaned === "";
}

function pushImplicitSpaceParagraphs(
  entries: SourceBlockEntry[],
  gapStartLine: number,
  gapNewlines: number,
  isBoundary: boolean,
  isLeadingBoundary: boolean,
  alwaysOptional: boolean,
): void {
  if (gapNewlines < 2) return;
  const separatorCount = Math.floor(gapNewlines / 2);
  const emptyCount = Math.max(separatorCount - (isBoundary ? 0 : 1), 0);
  if (emptyCount === 0) return;

  for (let index = 0; index < emptyCount; index += 1) {
    const emptyLine = isLeadingBoundary ? gapStartLine + 2 * index : gapStartLine + 2 * (index + 1);
    entries.push({
      kind: "textblock",
      lines: [emptyLine],
      isEmptyParagraph: true,
      optionalEmpty: alwaysOptional,
    });
  }
}

function trimTrailingNewlines(raw: string): { body: string; trailingNewlines: number } {
  const body = raw.replace(/\n+$/, "");
  return {
    body,
    trailingNewlines: countNewlines(raw) - countNewlines(body),
  };
}

function hasCustomOrderedList(node: ProseMirrorNode): boolean {
  let found = false;
  node.descendants((child) => {
    if (found) return false;
    if (child.type.name === "orderedList" && child.attrs?.type) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function buildListItemEntries(
  item: LexedToken,
  itemStartLine: number,
  lexGfm: (src: string) => LexedToken[],
  lexFull: (src: string) => LexedToken[],
): SourceBlockEntry {
  const tokens = item.tokens ?? [];
  if (tokens.length === 0) {
    return {
      kind: "listItem",
      children: [{ kind: "textblock", lines: [itemStartLine], isEmptyParagraph: true }],
    };
  }

  const children = tokensToSourceEntries(tokens, itemStartLine, 0, lexGfm, lexFull, true);
  if (children.length > 0 && children[0].kind !== "textblock") {
    children.unshift({
      kind: "textblock",
      lines: [itemStartLine],
      isEmptyParagraph: true,
      optionalEmpty: true,
    });
  }
  return {
    kind: "listItem",
    children,
  };
}

function buildOrderedCustomListItemEntries(
  item: LexedToken,
  itemStartLine: number,
  lexGfm: (src: string) => LexedToken[],
  lexFull: (src: string) => LexedToken[],
): SourceBlockEntry {
  const rawLines = (item.raw ?? "").split("\n");
  const tokens = item.tokens ?? [];
  if (tokens.length === 0) {
    return {
      kind: "listItem",
      children: [{ kind: "textblock", lines: [itemStartLine], isEmptyParagraph: true }],
    };
  }

  const children: SourceBlockEntry[] = [];
  let lineOffset = 0;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    while (lineOffset < rawLines.length && rawLines[lineOffset].trim() === "") {
      lineOffset += 1;
    }
    const tokenStartLine = itemStartLine + lineOffset;
    if (token.type === "list") {
      const subItems = token.items ?? [];
      for (const subItem of subItems) {
        const subRawLines = (subItem.raw ?? "").split("\n");
        children.push(
          buildOrderedCustomListItemEntries(subItem, itemStartLine + lineOffset, lexGfm, lexFull),
        );
        lineOffset += Math.max(1, subRawLines.length);
      }
      continue;
    }

    const [entry] = tokensToSourceEntries([token], tokenStartLine, 0, lexGfm, lexFull);
    if (entry) {
      children.push(entry);
    }
    lineOffset += Math.max(1, countNewlines(token.raw ?? "") + 1);
  }

  return { kind: "listItem", children };
}

function tokensToSourceEntries(
  tokens: readonly LexedToken[],
  startLine: number,
  initialPendingNewlines: number,
  lexGfm: (src: string) => LexedToken[],
  lexFull: (src: string) => LexedToken[],
  treatTextAsParagraph = false,
): SourceBlockEntry[] {
  const entries: SourceBlockEntry[] = [];

  interface NormalizedBlock {
    token: LexedToken;
    bodyRaw: string;
    gapAfter: number;
    absorbedNewlines: number;
  }

  let leadingGap = initialPendingNewlines;
  const blocks: NormalizedBlock[] = [];

  for (const token of tokens) {
    if (token.type === "space") {
      const nl = countNewlines(token.raw ?? "");
      if (blocks.length === 0) {
        leadingGap += nl;
      } else {
        blocks[blocks.length - 1].gapAfter += nl;
      }
      continue;
    }

    const { body, trailingNewlines } = trimTrailingNewlines(token.raw ?? "");
    blocks.push({
      token,
      bodyRaw: body,
      gapAfter: trailingNewlines,
      absorbedNewlines: trailingNewlines,
    });
  }

  let cursor = startLine;

  if (leadingGap > 0) {
    pushImplicitSpaceParagraphs(entries, cursor, leadingGap, true, true, blocks.length === 0);
    cursor += leadingGap;
  }

  for (let index = 0; index < blocks.length; index += 1) {
    const { token, bodyRaw, gapAfter, absorbedNewlines } = blocks[index];
    const blockStartLine = cursor;

    if (token.type === "heading") {
      const inlineInfo = collectInlineHardBreakLines(token.tokens, blockStartLine);
      entries.push({
        kind: "textblock",
        lines: inlineInfo.lines,
        inlineEndLine: token.tokens?.length
          ? inlineInfo.endLine
          : blockStartLine + countNewlines(bodyRaw),
      });
    } else if (token.type === "paragraph" || (treatTextAsParagraph && token.type === "text")) {
      const inlineInfo = collectInlineHardBreakLines(token.tokens, blockStartLine);
      entries.push({
        kind: "textblock",
        lines: inlineInfo.lines,
        inlineEndLine: token.tokens?.length
          ? inlineInfo.endLine
          : blockStartLine + countNewlines(bodyRaw),
        isEmptyParagraph: isEmptyNbspParagraphText(token.text),
      });
    } else if (token.type === "hr") {
      entries.push({ kind: "hr", line: blockStartLine });
    } else if (token.type === "code") {
      const trimmed = bodyRaw.trimStart();
      const isFenced = trimmed.startsWith("```") || trimmed.startsWith("~~~");
      const codeLinesCount = Math.max(1, (token.text ?? "").split("\n").length);
      const firstCodeLine = isFenced ? blockStartLine + 1 : blockStartLine;
      entries.push({
        kind: "code",
        lines: Array.from({ length: codeLinesCount }, (_, offset) => firstCodeLine + offset),
      });
    } else if (token.type === "table") {
      const bodyRowCount = token.rows?.length ?? 0;
      const rowLines = [blockStartLine];
      for (let rowIndex = 0; rowIndex < bodyRowCount; rowIndex += 1) {
        rowLines.push(blockStartLine + 2 + rowIndex);
      }
      entries.push({ kind: "table", rowLines });
    } else if (token.type === "blockquote") {
      entries.push({
        kind: "blockquote",
        children: tokensToSourceEntries(token.tokens ?? [], blockStartLine, 0, lexGfm, lexFull),
      });
    } else if (token.type === "taskList") {
      // TaskList's Tiptap tokenizer strips per-item raw strings; re-lexing with standard GFM
      // keeps exact per-item raw offsets for task list items and nested items.
      const gfmTokens = lexGfm(bodyRaw);
      entries.push(...tokensToSourceEntries(gfmTokens, blockStartLine, 0, lexGfm, lexFull));
    } else if (token.type === "list") {
      let itemLine = blockStartLine;
      const items = token.items ?? [];
      for (const item of items) {
        if (token.typeMarker) {
          entries.push(buildOrderedCustomListItemEntries(item, itemLine, lexGfm, lexFull));
          itemLine += countNewlines(item.raw ?? "") + 1;
        } else {
          entries.push(buildListItemEntries(item, itemLine, lexGfm, lexFull));
          itemLine += countNewlines(item.raw ?? "");
        }
      }
    }

    const bodyEndLine = blockStartLine + countNewlines(bodyRaw);
    const isTrailingBoundary = index === blocks.length - 1;
    if (gapAfter > 0) {
      pushImplicitSpaceParagraphs(
        entries,
        bodyEndLine,
        gapAfter,
        isTrailingBoundary,
        false,
        absorbedNewlines > 0 && gapAfter === absorbedNewlines,
      );
    }

    cursor = bodyEndLine + gapAfter;
  }

  return entries;
}

function alignBlockSequence(
  nodes: readonly ProseMirrorNode[],
  entries: readonly SourceBlockEntry[],
  fallbackLines: readonly number[],
  fallbackStartIndex: number,
  out: (number | null)[],
  omitUnmatchedTrailingEmpty = false,
  spansOut?: number[],
): number {
  let entryCursor = 0;
  let fallbackCursor = fallbackStartIndex;

  const pushEntry = (line: number | null, span = 1): void => {
    out.push(line);
    spansOut?.push(span);
  };

  const pushFallback = (node: ProseMirrorNode): void => {
    const start = fallbackCursor;
    const temp: number[] = [];
    emitCanonicalNode(node, 1, temp);
    const count = temp.length;
    const slice = fallbackLines.slice(start, start + count);
    fallbackCursor += count;
    for (const line of slice) {
      pushEntry(line, 1);
    }
  };

  const skipOptionalEmptyIfNeeded = (expectingEmptyParagraph: boolean) => {
    if (expectingEmptyParagraph) return;
    while (entryCursor < entries.length) {
      const current = entries[entryCursor];
      if (current.kind === "textblock" && current.optionalEmpty) {
        entryCursor += 1;
        continue;
      }
      break;
    }
  };

  for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex += 1) {
    const node = nodes[nodeIndex];

    if (isListContainerNode(node)) {
      for (let itemIndex = 0; itemIndex < node.childCount; itemIndex += 1) {
        const listItemNode = node.child(itemIndex);
        skipOptionalEmptyIfNeeded(false);
        const entry = entries[entryCursor];
        if (entry?.kind === "listItem") {
          entryCursor += 1;
          const itemChildren: ProseMirrorNode[] = [];
          listItemNode.forEach((child) => itemChildren.push(child));
          fallbackCursor = alignBlockSequence(
            itemChildren,
            entry.children,
            fallbackLines,
            fallbackCursor,
            out,
            false,
            spansOut,
          );
        } else {
          pushFallback(listItemNode);
        }
      }
      continue;
    }

    const isEmptyPara = isEmptyParagraphNode(node);
    skipOptionalEmptyIfNeeded(isEmptyPara);

    if (node.type.name === "paragraph" || node.type.name === "heading") {
      const breakCount = countHardBreaks(node);
      const expectedCount = 1 + breakCount;
      const entry = entries[entryCursor];

      if (isEmptyPara) {
        if (entry?.kind === "textblock" && entry.isEmptyParagraph) {
          entryCursor += 1;
          pushEntry(entry.lines[0], 1);
          fallbackCursor += expectedCount;
          continue;
        }
        if (
          omitUnmatchedTrailingEmpty &&
          nodes.length > 1 &&
          nodeIndex === nodes.length - 1 &&
          entryCursor >= entries.length
        ) {
          pushEntry(null, 1);
          fallbackCursor += expectedCount;
          continue;
        }
        pushFallback(node);
        continue;
      }

      if (entry?.kind === "textblock") {
        entryCursor += 1;
        const lastEntryLine = entry.lines[entry.lines.length - 1];
        const blockEndLine = entry.inlineEndLine ?? lastEntryLine;
        for (let lineIdx = 0; lineIdx < expectedCount; lineIdx += 1) {
          const segStart = entry.lines[lineIdx] ?? lastEntryLine + lineIdx;
          const segEnd =
            lineIdx + 1 < expectedCount
              ? Math.max(segStart, (entry.lines[lineIdx + 1] ?? segStart + 1) - 1)
              : Math.max(segStart, blockEndLine);
          pushEntry(segStart, Math.max(1, segEnd - segStart + 1));
        }
        fallbackCursor += expectedCount;
        continue;
      }

      pushFallback(node);
      continue;
    }

    if (node.type.name === "codeBlock") {
      const lineCount = Math.max(1, node.textContent.split("\n").length);
      const entry = entries[entryCursor];
      if (entry?.kind === "code") {
        entryCursor += 1;
        for (let lineIdx = 0; lineIdx < lineCount; lineIdx += 1) {
          pushEntry(entry.lines[lineIdx] ?? entry.lines[0] + lineIdx, 1);
        }
        fallbackCursor += lineCount;
        continue;
      }
      pushFallback(node);
      continue;
    }

    if (node.type.name === "horizontalRule") {
      const entry = entries[entryCursor];
      if (entry?.kind === "hr") {
        entryCursor += 1;
        pushEntry(entry.line, 1);
        fallbackCursor += 1;
        continue;
      }
      pushFallback(node);
      continue;
    }

    if (node.type.name === "table") {
      const entry = entries[entryCursor];
      if (entry?.kind === "table") {
        entryCursor += 1;
        for (let rowIndex = 0; rowIndex < node.childCount; rowIndex += 1) {
          const fallbackRowLine =
            entry.rowLines.length > 0 ? entry.rowLines[entry.rowLines.length - 1] + 1 : 1;
          pushEntry(entry.rowLines[rowIndex] ?? fallbackRowLine, 1);
        }
        fallbackCursor += node.childCount;
        continue;
      }
      pushFallback(node);
      continue;
    }

    if (node.type.name === "blockquote") {
      const entry = entries[entryCursor];
      if (entry?.kind === "blockquote") {
        entryCursor += 1;
        const quoteChildren: ProseMirrorNode[] = [];
        node.forEach((child) => quoteChildren.push(child));
        fallbackCursor = alignBlockSequence(
          quoteChildren,
          entry.children,
          fallbackLines,
          fallbackCursor,
          out,
          false,
          spansOut,
        );
        continue;
      }
      pushFallback(node);
      continue;
    }

    pushFallback(node);
  }

  return fallbackCursor;
}

function hasSoftNewlineInTextblocks(doc: ProseMirrorNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.type.name === "codeBlock") return false;
    if (node.isText && node.text?.includes("\n")) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

export function resolveMarkdownDocLineInfo(
  editor: Editor,
  sourceMarkdown?: string,
): MarkdownDocLineInfo {
  const doc = editor.state.doc;
  const canonicalLines = computeCanonicalMarkdownLineNumbers(doc);
  const canonicalSpans = canonicalLines.map(() => 1);

  if (sourceMarkdown === undefined) {
    return { lineNumbers: canonicalLines, lineSpans: canonicalSpans };
  }

  const hasTrailingEmptyPara =
    doc.childCount > 1 && doc.lastChild !== null && isEmptyParagraphNode(doc.lastChild);
  const normalizedSource = sourceMarkdown.replace(/\r\n?/g, "\n");
  const serializedMarkdown = editor.getMarkdown?.();
  if (
    !hasTrailingEmptyPara &&
    !hasSoftNewlineInTextblocks(doc) &&
    serializedMarkdown !== undefined &&
    normalizedSource === serializedMarkdown
  ) {
    return { lineNumbers: canonicalLines, lineSpans: canonicalSpans };
  }

  const manager = editor.markdown as MarkdownManager | undefined;
  const markedInstance = manager?.instance;
  if (!markedInstance?.Lexer) {
    return { lineNumbers: canonicalLines, lineSpans: canonicalSpans };
  }

  try {
    const lexFull = (src: string) =>
      new markedInstance.Lexer(markedInstance.defaults).lex(src) as unknown as LexedToken[];
    const lexGfm = (src: string) =>
      new markedInstance.Lexer({
        ...markedInstance.defaults,
        extensions: undefined,
      }).lex(src) as unknown as LexedToken[];

    const tokens = hasCustomOrderedList(doc) ? lexFull(normalizedSource) : lexGfm(normalizedSource);
    const entries = tokensToSourceEntries(tokens, 1, 0, lexGfm, lexFull);

    const topNodes: ProseMirrorNode[] = [];
    doc.forEach((child) => topNodes.push(child));

    const resolved: (number | null)[] = [];
    const spans: number[] = [];
    alignBlockSequence(topNodes, entries, canonicalLines, 0, resolved, true, spans);
    if (resolved.length === canonicalLines.length && spans.length === canonicalLines.length) {
      return { lineNumbers: resolved, lineSpans: spans };
    }
  } catch {
    // Fall back to canonical serialized line numbers if lexing fails.
  }

  return { lineNumbers: canonicalLines, lineSpans: canonicalSpans };
}

export function resolveMarkdownDocLineNumbers(
  editor: Editor,
  sourceMarkdown?: string,
): (number | null)[] {
  return resolveMarkdownDocLineInfo(editor, sourceMarkdown).lineNumbers;
}

function roundPx(value: number): number {
  return Math.round(value * 100) / 100;
}

function getElementLineHeight(element: HTMLElement, fallback: number): number {
  const style = window.getComputedStyle(element);
  const lineHeight = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;

  const fontSize = Number.parseFloat(style.fontSize);
  if (Number.isFinite(fontSize) && fontSize > 0) return fontSize * 1.6;

  return fallback;
}

function safeCoordsAtPos(
  view: EditorView,
  pos: number,
  side: -1 | 1 = 1,
): { top: number; bottom: number } | null {
  try {
    const clamped = Math.max(0, Math.min(pos, view.state.doc.content.size));
    const coords = view.coordsAtPos(clamped, side);
    if (!Number.isFinite(coords.top) || !Number.isFinite(coords.bottom)) return null;
    return coords;
  } catch {
    return null;
  }
}

function getFirstCellAnchor(
  node: ProseMirrorNode,
  pos: number,
): { node: ProseMirrorNode; pos: number } | null {
  if (node.isLeaf || node.inlineContent) {
    return { node, pos };
  }

  let found: { node: ProseMirrorNode; pos: number } | null = null;
  node.forEach((child, offset) => {
    if (found) return;
    found = getFirstCellAnchor(child, pos + 1 + offset);
  });
  return found;
}

function measureHardBreakNextLineTop(
  view: EditorView,
  brPos: number,
  afterBrPos: number,
  endOfBlockContent: number,
  containerTop: number,
  prevLineBottom: number,
  lineHeight: number,
  nextInlineIsHardBreak: boolean,
): number {
  if (afterBrPos < endOfBlockContent && !nextInlineIsHardBreak) {
    const coords = safeCoordsAtPos(view, afterBrPos, 1);
    if (coords && coords.bottom > coords.top && coords.bottom - coords.top < lineHeight * 2) {
      return (coords.top + coords.bottom) / 2 - lineHeight / 2 - containerTop;
    }
  }

  const brDom = view.nodeDOM(brPos);
  if (brDom instanceof Node && brDom.nextSibling instanceof HTMLElement) {
    const nextSibling = brDom.nextSibling;
    if (nextSibling.nodeName === "BR") {
      const rect = nextSibling.getBoundingClientRect();
      if (rect.height > 0 && rect.height < lineHeight * 2) {
        return (rect.top + rect.bottom) / 2 - lineHeight / 2 - containerTop;
      }
    }
  }

  if (brDom instanceof HTMLElement) {
    const brRect = brDom.getBoundingClientRect();
    if (brRect.height > 0 && brRect.height < lineHeight * 2) {
      return (brRect.top + brRect.bottom) / 2 + lineHeight / 2 - containerTop;
    }
  }

  return prevLineBottom;
}

function getPreContentTop(preEl: HTMLElement): number {
  const preRect = preEl.getBoundingClientRect();
  const style = window.getComputedStyle(preEl);
  const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  return preRect.top + borderTop + paddingTop;
}

/**
 * 测量 Markdown 编辑器中每一视觉行位置并匹配对应的 Markdown 源码行号。
 */
export function measureMarkdownEditorLines(
  editor: Editor,
  containerEl: HTMLElement,
  sourceMarkdown?: string,
): MarkdownLineNumberItem[] {
  if (editor.isDestroyed) return [];

  let view: EditorView;
  try {
    view = editor.view;
  } catch {
    return [];
  }

  if (!view.dom.isConnected || !containerEl.isConnected) return [];

  const containerRect = containerEl.getBoundingClientRect();
  if (containerRect.width <= 0) return [];

  const lineNumbers = resolveMarkdownDocLineNumbers(editor, sourceMarkdown);
  const defaultLineHeight = getElementLineHeight(view.dom, DEFAULT_FALLBACK_LINE_HEIGHT);
  const items: MarkdownLineNumberItem[] = [];
  let lineCursor = 0;

  const pushLine = (top: number, height: number) => {
    const resolvedLineNumber =
      lineCursor < lineNumbers.length
        ? lineNumbers[lineCursor]
        : (items[items.length - 1]?.lineNumber ?? 0) + 1;
    lineCursor += 1;
    if (resolvedLineNumber === null) {
      return;
    }
    items.push({
      lineNumber: resolvedLineNumber,
      top: roundPx(top),
      height: roundPx(height),
    });
  };

  const visitTextBlock = (node: ProseMirrorNode, pos: number) => {
    const dom = view.nodeDOM(pos);
    if (!(dom instanceof HTMLElement)) return;

    const lineHeight = getElementLineHeight(dom, defaultLineHeight);
    const blockRect = dom.getBoundingClientRect();
    const firstLineTop = blockRect.top - containerRect.top;
    pushLine(firstLineTop, lineHeight);

    let prevLineBottom = firstLineTop + lineHeight;
    const inlineChildren: Array<{ child: ProseMirrorNode; offset: number }> = [];
    node.forEach((child, offset) => {
      inlineChildren.push({ child, offset });
    });

    const endOfBlockContent = pos + node.nodeSize - 1;
    for (let index = 0; index < inlineChildren.length; index += 1) {
      const { child, offset } = inlineChildren[index];
      if (child.type.name !== "hardBreak") continue;

      const brPos = pos + 1 + offset;
      const afterBrPos = brPos + child.nodeSize;
      const nextInlineIsHardBreak = inlineChildren[index + 1]?.child.type.name === "hardBreak";
      const nextTop = measureHardBreakNextLineTop(
        view,
        brPos,
        afterBrPos,
        endOfBlockContent,
        containerRect.top,
        prevLineBottom,
        lineHeight,
        nextInlineIsHardBreak,
      );
      pushLine(nextTop, lineHeight);
      prevLineBottom = nextTop + lineHeight;
    }
  };

  const visitCodeBlock = (node: ProseMirrorNode, pos: number) => {
    const preDom = view.nodeDOM(pos);
    if (!(preDom instanceof HTMLElement)) return;

    const codeEl = preDom.querySelector("code") ?? preDom;
    if (!(codeEl instanceof HTMLElement)) return;

    const codeLineHeight = getElementLineHeight(codeEl, defaultLineHeight);
    const lines = node.textContent.split("\n");

    let firstTop = getPreContentTop(preDom) - containerRect.top;
    if (lines[0].length > 0) {
      const firstCoords = safeCoordsAtPos(view, pos + 1, 1);
      if (
        firstCoords &&
        firstCoords.bottom > firstCoords.top &&
        firstCoords.bottom - firstCoords.top < codeLineHeight * 2
      ) {
        firstTop =
          (firstCoords.top + firstCoords.bottom) / 2 - codeLineHeight / 2 - containerRect.top;
      }
    }
    pushLine(firstTop, codeLineHeight);

    let prevTop = firstTop;
    let offset = 0;
    for (let index = 1; index < lines.length; index += 1) {
      offset += lines[index - 1].length + 1;
      const linePos = pos + 1 + offset;
      let top = prevTop + codeLineHeight;

      if (lines[index].length > 0) {
        const coords = safeCoordsAtPos(view, linePos, 1);
        if (
          coords &&
          coords.bottom > coords.top &&
          coords.bottom - coords.top < codeLineHeight * 2
        ) {
          top = (coords.top + coords.bottom) / 2 - codeLineHeight / 2 - containerRect.top;
        }
      } else if (lines[index - 1].length > 0) {
        const prevEndCoords = safeCoordsAtPos(view, linePos - 2, 1);
        if (
          prevEndCoords &&
          prevEndCoords.bottom > prevEndCoords.top &&
          prevEndCoords.bottom - prevEndCoords.top < codeLineHeight * 2
        ) {
          top =
            (prevEndCoords.top + prevEndCoords.bottom) / 2 + codeLineHeight / 2 - containerRect.top;
        }
      }

      pushLine(top, codeLineHeight);
      prevTop = top;
    }
  };

  const visitTableRow = (rowNode: ProseMirrorNode, rowPos: number) => {
    const firstCell = rowNode.firstChild;
    if (firstCell) {
      const anchor = getFirstCellAnchor(firstCell, rowPos + 1);
      if (anchor) {
        const anchorDom = view.nodeDOM(anchor.pos);
        if (anchorDom instanceof HTMLElement) {
          const anchorRect = anchorDom.getBoundingClientRect();
          const lineHeight = getElementLineHeight(anchorDom, defaultLineHeight);
          pushLine(anchorRect.top - containerRect.top, lineHeight);
          return;
        }
      }
    }

    const rowDom = view.nodeDOM(rowPos);
    if (rowDom instanceof HTMLElement) {
      const rowRect = rowDom.getBoundingClientRect();
      pushLine(rowRect.top - containerRect.top, defaultLineHeight);
    }
  };

  const visitBlock = (node: ProseMirrorNode, pos: number) => {
    const { name } = node.type;

    if (name === "paragraph" || name === "heading") {
      visitTextBlock(node, pos);
      return;
    }

    if (name === "codeBlock") {
      visitCodeBlock(node, pos);
      return;
    }

    if (name === "horizontalRule") {
      const dom = view.nodeDOM(pos);
      if (dom instanceof HTMLElement) {
        const rect = dom.getBoundingClientRect();
        const top = rect.top + rect.height / 2 - defaultLineHeight / 2 - containerRect.top;
        pushLine(top, defaultLineHeight);
      }
      return;
    }

    if (name === "table") {
      node.forEach((child, offset) => {
        const childPos = pos + 1 + offset;
        if (child.type.name === "tableRow") {
          visitTableRow(child, childPos);
        } else {
          visitBlock(child, childPos);
        }
      });
      return;
    }

    if (node.isLeaf) {
      const dom = view.nodeDOM(pos);
      if (dom instanceof HTMLElement) {
        const rect = dom.getBoundingClientRect();
        pushLine(
          rect.top - containerRect.top,
          Math.min(rect.height || defaultLineHeight, defaultLineHeight),
        );
      }
      return;
    }

    if (node.inlineContent) {
      visitTextBlock(node, pos);
      return;
    }

    node.forEach((child, offset) => {
      visitBlock(child, pos + 1 + offset);
    });
  };

  editor.state.doc.forEach((child, offset) => {
    visitBlock(child, offset);
  });

  return items;
}
