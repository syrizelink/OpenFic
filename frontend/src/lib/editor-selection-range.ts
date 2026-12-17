import type { MarkdownManager } from "@tiptap/markdown";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/react";

import { resolveMarkdownDocLineInfo } from "@/components/markdown-line-numbers";

export interface SelectionPosition {
  line: number;
  column: number;
}

export interface EditorSelectionRange {
  start: SelectionPosition;
  end: SelectionPosition;
  characterCount: number;
}

interface MarkdownLexerToken {
  type: string;
  raw?: string;
  text?: string;
  tokens?: MarkdownLexerToken[];
}

interface InlineWrapper {
  openStart: number;
  innerStart: number;
  innerEnd: number;
  closeEnd: number;
  visStart: number;
  visEnd: number;
  children: InlineSpan[];
}

interface InlineLeaf {
  srcStart: number;
  srcEnd: number;
  visStart: number;
  visEnd: number;
}

type InlineSpan = { kind: "wrapper"; wrapper: InlineWrapper } | { kind: "leaf"; leaf: InlineLeaf };

type ContainerFrame =
  | { kind: "blockquote" }
  | {
      kind: "list";
      isTaskItem: boolean;
      isFirstBlockInListItem: boolean;
      itemStartLogicalLine: number;
    };

interface BlockAncestryContext {
  containers: readonly ContainerFrame[];
  isHeading: boolean;
  isFootnoteDef: boolean;
}

interface LocatedMarkdownPos {
  logicalLineIndex: number;
  blockStartLogicalLine?: number;
  segmentSoftLineCounts?: readonly number[];
  kind: "textblock" | "code" | "hr" | "table";
  plainOffset: number;
  cellIndex?: number;
  isAfterNode?: boolean;
  isFirstLineOfBlock: boolean;
  ancestry: BlockAncestryContext;
  marksAtPos: readonly string[];
}

export function resolveEditorPositionsFromDomRange(
  editor: Editor,
  domRange: Range,
): { from: number; to: number } {
  try {
    const view = editor.view;
    if (view.dom.contains(domRange.startContainer) && view.dom.contains(domRange.endContainer)) {
      const startPos = view.posAtDOM(domRange.startContainer, domRange.startOffset);
      const endPos = view.posAtDOM(domRange.endContainer, domRange.endOffset);
      return {
        from: Math.min(startPos, endPos),
        to: Math.max(startPos, endPos),
      };
    }
  } catch {
    // Fall back to editor selection state when DOM nodes cannot map directly.
  }
  const { from, to } = editor.state.selection;
  return { from: Math.min(from, to), to: Math.max(from, to) };
}

export function countCharacters(text: string): number {
  return Array.from(text).length;
}

export function computePositionAtTextOffset(text: string, offset: number): SelectionPosition {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const before = text.slice(0, clamped).replace(/\r\n?/g, "\n");
  const lastNewline = before.lastIndexOf("\n");
  if (lastNewline === -1) {
    return {
      line: 1,
      column: countCharacters(before) + 1,
    };
  }
  let line = 1;
  for (let index = 0; index <= lastNewline; index += 1) {
    if (before.charCodeAt(index) === 10) line += 1;
  }
  return {
    line,
    column: countCharacters(before.slice(lastNewline + 1)) + 1,
  };
}

export function computePlainTextSelectionRange(
  content: string,
  from: number,
  to: number,
): EditorSelectionRange {
  const startOffset = Math.max(0, Math.min(from, to, content.length));
  const endOffset = Math.max(startOffset, Math.min(Math.max(from, to), content.length));
  const selected = content.slice(startOffset, endOffset).replace(/\r\n?/g, "\n");

  return {
    start: computePositionAtTextOffset(content, startOffset),
    end: computePositionAtTextOffset(content, endOffset),
    characterCount: countCharacters(selected),
  };
}

function getInlineNodeText(
  node: ProseMirrorNode,
  resolveLeafText?: (node: ProseMirrorNode) => string,
): string {
  if (node.type.name === "hardBreak") return "\n";
  if (resolveLeafText) return resolveLeafText(node);
  if (node.type.name === "footnoteReference") {
    return (node.textContent || String(node.attrs?.label ?? "1")).trim() || "1";
  }
  return node.textContent ?? "";
}

function getProseMirrorTextBeforePos(
  doc: ProseMirrorNode,
  pos: number,
  resolveLeafText?: (node: ProseMirrorNode) => string,
): string {
  const clampedPos = Math.max(0, Math.min(pos, doc.content.size));
  let result = "";
  let blockOffset = 0;

  for (let blockIndex = 0; blockIndex < doc.childCount; blockIndex += 1) {
    const block = doc.child(blockIndex);
    const blockStart = blockOffset;
    const blockEnd = blockStart + block.nodeSize;

    if (clampedPos <= blockStart) break;
    if (blockIndex > 0 && clampedPos >= blockStart + 1) {
      result += "\n";
    }

    if (block.isLeaf) {
      if (clampedPos >= blockEnd) {
        result += getInlineNodeText(block, resolveLeafText);
      }
      blockOffset = blockEnd;
      continue;
    }

    const contentStart = blockStart + 1;
    const contentLimit = Math.min(clampedPos, blockEnd - 1);
    if (contentLimit > contentStart) {
      let inlineOffset = contentStart;
      block.forEach((child) => {
        if (inlineOffset >= contentLimit) return;
        const childStart = inlineOffset;
        const childEnd = childStart + child.nodeSize;

        if (child.isText) {
          const text = child.text ?? "";
          result += text.slice(0, Math.max(0, Math.min(contentLimit, childEnd) - childStart));
        } else if (child.type.name === "hardBreak") {
          if (contentLimit >= childEnd) result += "\n";
        } else if (child.isLeaf) {
          if (contentLimit >= childEnd) {
            result += getInlineNodeText(child, resolveLeafText);
          }
        } else if (contentLimit > childStart) {
          result += child.textBetween(
            0,
            Math.min(contentLimit - childStart - 1, child.content.size),
            "\n",
            (leaf) => getInlineNodeText(leaf, resolveLeafText),
          );
        }

        inlineOffset = childEnd;
      });
    }

    if (clampedPos < blockEnd) break;
    blockOffset = blockEnd;
  }

  return result;
}

export function computeProseMirrorTextSelectionRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  resolveLeafText?: (node: ProseMirrorNode) => string,
): EditorSelectionRange {
  const startPos = Math.max(0, Math.min(from, to, doc.content.size));
  const endPos = Math.max(startPos, Math.min(Math.max(from, to), doc.content.size));
  const textBeforeStart = getProseMirrorTextBeforePos(doc, startPos, resolveLeafText);
  const textBeforeEnd = getProseMirrorTextBeforePos(doc, endPos, resolveLeafText);
  const selectedText = textBeforeEnd.slice(textBeforeStart.length);

  return {
    start: computePositionAtTextOffset(textBeforeStart, textBeforeStart.length),
    end: computePositionAtTextOffset(textBeforeEnd, textBeforeEnd.length),
    characterCount: countCharacters(selectedText),
  };
}

function countHardBreaks(node: ProseMirrorNode): number {
  let count = 0;
  node.forEach((child) => {
    if (child.type.name === "hardBreak") count += 1;
  });
  return count;
}

function countSegmentSoftNewlines(node: ProseMirrorNode): number[] {
  const counts: number[] = [0];
  node.forEach((child) => {
    if (child.type.name === "hardBreak") {
      counts.push(0);
      return;
    }
    if (child.isText && child.text) {
      for (let i = 0; i < child.text.length; i += 1) {
        if (child.text.charCodeAt(i) === 10) {
          counts[counts.length - 1] += 1;
        }
      }
    }
  });
  return counts;
}

function locateTextblockPos(
  node: ProseMirrorNode,
  nodePos: number,
  pos: number,
  startLogicalLine: number,
  ancestry: BlockAncestryContext,
): LocatedMarkdownPos {
  const segmentSoftLineCounts = countSegmentSoftNewlines(node);
  let subLine = 0;
  let plainOffset = 0;
  let inlinePos = nodePos + 1;

  const makeResult = (
    offset: number,
    marksAtPos: readonly string[],
    lineIndex = startLogicalLine + subLine,
  ): LocatedMarkdownPos => ({
    logicalLineIndex: lineIndex,
    blockStartLogicalLine: startLogicalLine,
    segmentSoftLineCounts,
    kind: "textblock",
    plainOffset: offset,
    isFirstLineOfBlock: lineIndex === startLogicalLine,
    ancestry,
    marksAtPos,
  });

  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index);
    const childStart = inlinePos;
    const childEnd = childStart + child.nodeSize;

    if (child.type.name === "hardBreak") {
      if (pos <= childStart) {
        return makeResult(
          plainOffset,
          child.marks.map((m) => m.type.name),
        );
      }
      subLine += 1;
      plainOffset += 1;
      if (pos <= childEnd) {
        return makeResult(plainOffset, []);
      }
      inlinePos = childEnd;
      continue;
    }

    if (child.isText) {
      const text = child.text ?? "";
      if (pos <= childEnd) {
        const localChars = countCharacters(text.slice(0, Math.max(0, pos - childStart)));
        return makeResult(
          plainOffset + localChars,
          child.marks.map((m) => m.type.name),
        );
      }
      plainOffset += countCharacters(text);
      inlinePos = childEnd;
      continue;
    }

    if (!child.isLeaf) {
      if (pos <= childStart) {
        return makeResult(
          plainOffset,
          child.marks.map((m) => m.type.name),
        );
      }
      if (pos < childEnd) {
        const innerOffset = Math.max(0, Math.min(pos - (childStart + 1), child.content.size));
        const innerChars = countCharacters(child.textBetween(0, innerOffset));
        return makeResult(
          plainOffset + innerChars,
          child.marks.map((m) => m.type.name),
        );
      }
      plainOffset += countCharacters(getInlineNodeText(child));
      inlinePos = childEnd;
      continue;
    }

    const atomText = getInlineNodeText(child);
    const atomChars = countCharacters(atomText);
    if (pos <= childStart) {
      return makeResult(
        plainOffset,
        child.marks.map((m) => m.type.name),
      );
    }
    plainOffset += atomChars;
    if (pos <= childEnd) {
      return makeResult(
        plainOffset,
        child.marks.map((m) => m.type.name),
      );
    }
    inlinePos = childEnd;
  }

  return makeResult(plainOffset, []);
}

function withSubsequentListLines(containers: readonly ContainerFrame[]): ContainerFrame[] {
  return containers.map((frame) =>
    frame.kind === "list" && frame.isFirstBlockInListItem
      ? { ...frame, isFirstBlockInListItem: false }
      : frame,
  );
}

function locatePosInNode(
  node: ProseMirrorNode,
  nodePos: number,
  pos: number,
  logicalLineCursor: { value: number },
  ancestry: BlockAncestryContext,
): LocatedMarkdownPos | null {
  const { name } = node.type;
  const nodeEnd = nodePos + node.nodeSize;

  if (name === "paragraph" || name === "heading" || name === "footnoteDefinition") {
    const startLogicalLine = logicalLineCursor.value;
    const breakCount = countHardBreaks(node);
    logicalLineCursor.value += 1 + breakCount;

    if (pos >= nodePos && pos <= nodeEnd) {
      return locateTextblockPos(node, nodePos, pos, startLogicalLine, {
        ...ancestry,
        isHeading: name === "heading",
        isFootnoteDef: name === "footnoteDefinition",
      });
    }
    return null;
  }

  if (name === "horizontalRule") {
    const startLogicalLine = logicalLineCursor.value;
    logicalLineCursor.value += 1;
    if (pos >= nodePos && pos <= nodeEnd) {
      return {
        logicalLineIndex: startLogicalLine,
        kind: "hr",
        plainOffset: 0,
        isAfterNode: pos >= nodeEnd,
        isFirstLineOfBlock: true,
        ancestry,
        marksAtPos: [],
      };
    }
    return null;
  }

  if (name === "codeBlock") {
    const startLogicalLine = logicalLineCursor.value;
    const lines = node.textContent.split("\n");
    const lineCount = Math.max(1, lines.length);
    logicalLineCursor.value += lineCount;

    if (pos >= nodePos && pos <= nodeEnd) {
      const innerOffset = Math.max(0, Math.min(pos - (nodePos + 1), node.content.size));
      const textBefore = node.textBetween(0, innerOffset, "\n", "\n");
      const parts = textBefore.split("\n");
      const subLine = Math.min(lineCount - 1, parts.length - 1);
      return {
        logicalLineIndex: startLogicalLine + subLine,
        blockStartLogicalLine: startLogicalLine,
        kind: "code",
        plainOffset: countCharacters(parts[subLine] ?? ""),
        isFirstLineOfBlock: subLine === 0,
        ancestry,
        marksAtPos: [],
      };
    }
    return null;
  }

  if (name === "blockquote") {
    let found: LocatedMarkdownPos | null = null;
    let childOffset = nodePos + 1;
    for (let index = 0; index < node.childCount; index += 1) {
      const child = node.child(index);
      const baseContainers =
        index === 0 ? ancestry.containers : withSubsequentListLines(ancestry.containers);
      const nextAncestry: BlockAncestryContext = {
        ...ancestry,
        containers: [...baseContainers, { kind: "blockquote" }],
      };
      const result = locatePosInNode(child, childOffset, pos, logicalLineCursor, nextAncestry);
      if (!found && result) found = result;
      childOffset += child.nodeSize;
    }
    return found;
  }

  if (name === "bulletList" || name === "orderedList" || name === "taskList") {
    let found: LocatedMarkdownPos | null = null;
    let itemOffset = nodePos + 1;
    for (let itemIndex = 0; itemIndex < node.childCount; itemIndex += 1) {
      const itemNode = node.child(itemIndex);
      const itemStartLogicalLine = logicalLineCursor.value;
      const hasSyntheticLeadingEmptyPara =
        itemNode.childCount >= 2 &&
        itemNode.child(0).type.name === "paragraph" &&
        itemNode.child(0).content.size === 0 &&
        itemNode.child(1).type.name !== "paragraph";
      let childOffset = itemOffset + 1;
      for (let childIndex = 0; childIndex < itemNode.childCount; childIndex += 1) {
        const child = itemNode.child(childIndex);
        const isFirstSourceBlock =
          childIndex === 0 || (hasSyntheticLeadingEmptyPara && childIndex === 1);
        const baseContainers = isFirstSourceBlock
          ? ancestry.containers
          : withSubsequentListLines(ancestry.containers);
        const itemAncestry: BlockAncestryContext = {
          ...ancestry,
          containers: [
            ...baseContainers,
            {
              kind: "list",
              isTaskItem: itemNode.type.name === "taskItem",
              isFirstBlockInListItem: isFirstSourceBlock,
              itemStartLogicalLine,
            },
          ],
        };
        const result = locatePosInNode(child, childOffset, pos, logicalLineCursor, itemAncestry);
        if (!found && result) found = result;
        childOffset += child.nodeSize;
      }
      itemOffset += itemNode.nodeSize;
    }
    return found;
  }

  if (name === "table") {
    let found: LocatedMarkdownPos | null = null;
    let rowOffset = nodePos + 1;
    for (let rowIndex = 0; rowIndex < node.childCount; rowIndex += 1) {
      const rowNode = node.child(rowIndex);
      const rowLogicalLine = logicalLineCursor.value;
      logicalLineCursor.value += 1;
      if (!found && pos >= rowOffset && pos <= rowOffset + rowNode.nodeSize) {
        let cellOffset = rowOffset + 1;
        let matchedCellIndex = Math.max(0, rowNode.childCount - 1);
        let plainOffset = 0;
        let marksAtPos: readonly string[] = [];

        for (let cellIndex = 0; cellIndex < rowNode.childCount; cellIndex += 1) {
          const cellNode = rowNode.child(cellIndex);
          const cellEnd = cellOffset + cellNode.nodeSize;
          if (pos <= cellEnd || cellIndex === rowNode.childCount - 1) {
            matchedCellIndex = cellIndex;
            const innerLimit = Math.max(0, Math.min(pos - (cellOffset + 1), cellNode.content.size));
            const textBefore = cellNode.textBetween(0, innerLimit, " ");
            plainOffset = countCharacters(textBefore);
            const resolved = pos <= cellEnd ? cellNode.resolve(innerLimit) : null;
            marksAtPos = resolved?.marks().map((m) => m.type.name) ?? [];
            break;
          }
          cellOffset = cellEnd;
        }

        found = {
          logicalLineIndex: rowLogicalLine,
          kind: "table",
          plainOffset,
          cellIndex: matchedCellIndex,
          isFirstLineOfBlock: true,
          ancestry,
          marksAtPos,
        };
      }
      rowOffset += rowNode.nodeSize;
    }
    return found;
  }

  if (node.isLeaf) {
    const startLogicalLine = logicalLineCursor.value;
    logicalLineCursor.value += 1;
    if (pos >= nodePos && pos <= nodeEnd) {
      return {
        logicalLineIndex: startLogicalLine,
        kind: "hr",
        plainOffset: 0,
        isAfterNode: pos >= nodeEnd,
        isFirstLineOfBlock: true,
        ancestry,
        marksAtPos: [],
      };
    }
    return null;
  }

  if (node.inlineContent) {
    const startLogicalLine = logicalLineCursor.value;
    logicalLineCursor.value += 1 + countHardBreaks(node);
    if (pos >= nodePos && pos <= nodeEnd) {
      return locateTextblockPos(node, nodePos, pos, startLogicalLine, ancestry);
    }
    return null;
  }

  let found: LocatedMarkdownPos | null = null;
  let childOffset = nodePos + 1;
  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index);
    const result = locatePosInNode(child, childOffset, pos, logicalLineCursor, ancestry);
    if (!found && result) found = result;
    childOffset += child.nodeSize;
  }
  return found;
}

function locatePosInMarkdownDoc(doc: ProseMirrorNode, pos: number): LocatedMarkdownPos | null {
  const clampedPos = Math.max(0, Math.min(pos, doc.content.size));
  const cursor = { value: 0 };
  const baseAncestry: BlockAncestryContext = {
    containers: [],
    isHeading: false,
    isFootnoteDef: false,
  };

  let offset = 0;
  let lastResult: LocatedMarkdownPos | null = null;

  for (let index = 0; index < doc.childCount; index += 1) {
    const child = doc.child(index);
    const result = locatePosInNode(child, offset, clampedPos, cursor, baseAncestry);
    if (result) return result;
    offset += child.nodeSize;
  }

  if (doc.childCount > 0 && clampedPos >= doc.content.size) {
    const fallbackCursor = { value: 0 };
    let fallbackOffset = 0;
    for (let index = 0; index < doc.childCount; index += 1) {
      const child = doc.child(index);
      const res = locatePosInNode(
        child,
        fallbackOffset,
        Math.max(0, doc.content.size - 1),
        fallbackCursor,
        baseAncestry,
      );
      if (res) lastResult = res;
      fallbackOffset += child.nodeSize;
    }
  }

  return lastResult;
}

function stripListItemMarkerPrefix(
  line: string,
  isTaskItem: boolean,
): { chars: number; rest: string } {
  let rest = line;
  let chars = 0;
  const markerMatch = /^\s*(?:[-*+]|\d+[.)]|[a-zA-Z]+[.)])\s+/.exec(rest);
  if (markerMatch) {
    chars += countCharacters(markerMatch[0]);
    rest = rest.slice(markerMatch[0].length);
  }
  if (isTaskItem) {
    const taskMatch = /^\[[ xX]\]\s+/.exec(rest);
    if (taskMatch) {
      chars += countCharacters(taskMatch[0]);
      rest = rest.slice(taskMatch[0].length);
    }
  }
  return { chars, rest };
}

function stripListContinuationIndent(
  line: string,
  limit: number | undefined,
): { chars: number; rest: string } {
  const indentMatch = limit !== undefined ? /^ +/.exec(line) : /^\s+/.exec(line);
  if (!indentMatch) {
    return { chars: 0, rest: line };
  }
  const consumed =
    limit !== undefined ? Math.min(indentMatch[0].length, limit) : countCharacters(indentMatch[0]);
  return { chars: consumed, rest: line.slice(consumed) };
}

function resolveCodeListContinuationWidths(
  containers: readonly ContainerFrame[],
  lineNumbers: readonly (number | null)[],
  sourceLines: readonly string[],
  lineOverride?: { logicalLine: number; lineNum: number },
): (number | undefined)[] {
  const widths: (number | undefined)[] = new Array(containers.length).fill(undefined);
  const startLines: (number | undefined)[] = containers.map((frame) => {
    if (frame.kind !== "list") return undefined;
    if (lineOverride && frame.itemStartLogicalLine === lineOverride.logicalLine) {
      return lineOverride.lineNum;
    }
    return lineNumbers[frame.itemStartLogicalLine] ?? undefined;
  });

  for (let i = 0; i < containers.length; i += 1) {
    const frame = containers[i];
    if (frame.kind !== "list") continue;
    const itemLineNum = startLines[i];
    if (itemLineNum === undefined) continue;

    let rest = sourceLines[itemLineNum - 1] ?? "";
    for (let j = 0; j < i; j += 1) {
      const outer = containers[j];
      if (outer.kind === "blockquote") {
        const match = /^\s*>\s?/.exec(rest);
        if (match) rest = rest.slice(match[0].length);
        continue;
      }
      if (startLines[j] === itemLineNum) {
        rest = stripListItemMarkerPrefix(rest, outer.isTaskItem).rest;
      } else {
        rest = stripListContinuationIndent(rest, widths[j]).rest;
      }
    }

    const stripped = stripListItemMarkerPrefix(rest, frame.isTaskItem);
    widths[i] = stripped.chars > 0 ? stripped.chars : undefined;
  }

  return widths;
}

function stripContainerPrefixes(
  line: string,
  containers: readonly ContainerFrame[],
  isFirstLineOfBlock: boolean,
  maxListContinuationSpaces?: readonly (number | undefined)[],
): { prefixChars: number; rest: string } {
  let rest = line;
  let prefixChars = 0;

  for (let index = 0; index < containers.length; index += 1) {
    const frame = containers[index];
    if (frame.kind === "blockquote") {
      const match = /^\s*>\s?/.exec(rest);
      if (match) {
        prefixChars += countCharacters(match[0]);
        rest = rest.slice(match[0].length);
      }
      continue;
    }

    if (frame.isFirstBlockInListItem && isFirstLineOfBlock) {
      const stripped = stripListItemMarkerPrefix(rest, frame.isTaskItem);
      prefixChars += stripped.chars;
      rest = stripped.rest;
    } else {
      const stripped = stripListContinuationIndent(rest, maxListContinuationSpaces?.[index]);
      prefixChars += stripped.chars;
      rest = stripped.rest;
    }
  }

  return { prefixChars, rest };
}

function stripTextblockLinePrefix(
  sourceLine: string,
  loc: LocatedMarkdownPos,
): { prefixChars: number; inlineSource: string } {
  const stripped = stripContainerPrefixes(
    sourceLine,
    loc.ancestry.containers,
    loc.isFirstLineOfBlock,
  );
  let rest = stripped.rest;
  let prefixChars = stripped.prefixChars;

  if (loc.ancestry.isFootnoteDef) {
    if (loc.isFirstLineOfBlock) {
      const fnMatch = /^\s*\[\^[^\]\s]+\]:\s*/.exec(rest);
      if (fnMatch) {
        prefixChars += countCharacters(fnMatch[0]);
        rest = rest.slice(fnMatch[0].length);
      }
    } else {
      const indentMatch = /^\s+/.exec(rest);
      if (indentMatch) {
        prefixChars += countCharacters(indentMatch[0]);
        rest = rest.slice(indentMatch[0].length);
      }
    }
  }

  if (loc.ancestry.isHeading && loc.isFirstLineOfBlock) {
    const headingMatch = /^\s*#{1,6}\s+/.exec(rest);
    if (headingMatch) {
      prefixChars += countCharacters(headingMatch[0]);
      rest = rest.slice(headingMatch[0].length);
    }
  } else if (!loc.isFirstLineOfBlock) {
    const contIndent = /^\s+/.exec(rest);
    if (contIndent) {
      prefixChars += countCharacters(contIndent[0]);
      rest = rest.slice(contIndent[0].length);
    }
  }

  return { prefixChars, inlineSource: rest };
}

function buildTextLeafSegments(
  raw: string,
  text: string,
  srcOffset: number,
  visOffset: number,
): InlineSpan[] {
  const rawChars = Array.from(raw);
  const visChars = Array.from(text);

  if (rawChars.length === visChars.length) {
    return [
      {
        kind: "leaf",
        leaf: {
          srcStart: srcOffset,
          srcEnd: srcOffset + rawChars.length,
          visStart: visOffset,
          visEnd: visOffset + visChars.length,
        },
      },
    ];
  }

  const spans: InlineSpan[] = [];
  const entityRegex = /&(?:#\d+|#x[\da-fA-F]+|[a-zA-Z]+);/g;
  let lastRawIndex = 0;
  let srcCursor = srcOffset;
  let visCursor = visOffset;
  let match = entityRegex.exec(raw);

  while (match !== null) {
    if (match.index > lastRawIndex) {
      const plainSegment = raw.slice(lastRawIndex, match.index);
      const len = countCharacters(plainSegment);
      spans.push({
        kind: "leaf",
        leaf: {
          srcStart: srcCursor,
          srcEnd: srcCursor + len,
          visStart: visCursor,
          visEnd: visCursor + len,
        },
      });
      srcCursor += len;
      visCursor += len;
    }

    const entityLen = countCharacters(match[0]);
    spans.push({
      kind: "leaf",
      leaf: {
        srcStart: srcCursor,
        srcEnd: srcCursor + entityLen,
        visStart: visCursor,
        visEnd: visCursor + 1,
      },
    });
    srcCursor += entityLen;
    visCursor += 1;
    lastRawIndex = match.index + match[0].length;
    match = entityRegex.exec(raw);
  }

  if (lastRawIndex < raw.length) {
    const tail = raw.slice(lastRawIndex);
    const tailSrcLen = countCharacters(tail);
    const remainingVis = Math.max(0, visOffset + visChars.length - visCursor);
    spans.push({
      kind: "leaf",
      leaf: {
        srcStart: srcCursor,
        srcEnd: srcCursor + tailSrcLen,
        visStart: visCursor,
        visEnd: visCursor + remainingVis,
      },
    });
  }

  return spans;
}

function buildInlineSpans(
  tokens: readonly MarkdownLexerToken[],
  srcBase: number,
  visBase: number,
): { spans: InlineSpan[]; srcLen: number; visLen: number } {
  const spans: InlineSpan[] = [];
  let srcCursor = srcBase;
  let visCursor = visBase;

  for (const token of tokens) {
    const raw = token.raw ?? "";
    const rawLen = countCharacters(raw);

    if (
      token.type === "strong" ||
      token.type === "em" ||
      token.type === "del" ||
      token.type === "link"
    ) {
      const childTokens = token.tokens ?? [];
      const combinedChildRaw = childTokens.map((t) => t.raw ?? "").join("");
      const innerIdx = combinedChildRaw ? raw.indexOf(combinedChildRaw) : -1;

      if (innerIdx >= 0 && childTokens.length > 0) {
        const openChars = countCharacters(raw.slice(0, innerIdx));
        const innerResult = buildInlineSpans(childTokens, srcCursor + openChars, visCursor);
        spans.push({
          kind: "wrapper",
          wrapper: {
            openStart: srcCursor,
            innerStart: srcCursor + openChars,
            innerEnd: srcCursor + openChars + innerResult.srcLen,
            closeEnd: srcCursor + rawLen,
            visStart: visCursor,
            visEnd: visCursor + innerResult.visLen,
            children: innerResult.spans,
          },
        });
        srcCursor += rawLen;
        visCursor += innerResult.visLen;
        continue;
      }
    }

    if (token.type === "codespan") {
      const codeText = token.text ?? "";
      const fence = /^`+/.exec(raw)?.[0] ?? "";
      const fenceLen = fence.length;
      if (fenceLen > 0 && raw.length >= fenceLen * 2 && raw.endsWith(fence)) {
        const interior = raw.slice(fenceLen, raw.length - fenceLen);
        const normalizedInterior = interior.replace(/\r\n?|\n/g, " ");
        const hasStrippedPadding =
          normalizedInterior.length >= 2 &&
          normalizedInterior.startsWith(" ") &&
          normalizedInterior.endsWith(" ") &&
          /[^ ]/.test(normalizedInterior);
        const pad = hasStrippedPadding ? 1 : 0;
        const innerRaw = interior.slice(pad, interior.length - pad);
        const openChars = fenceLen + pad;
        const innerSrcChars = countCharacters(innerRaw);
        const codeChars = countCharacters(codeText);
        spans.push({
          kind: "wrapper",
          wrapper: {
            openStart: srcCursor,
            innerStart: srcCursor + openChars,
            innerEnd: srcCursor + openChars + innerSrcChars,
            closeEnd: srcCursor + rawLen,
            visStart: visCursor,
            visEnd: visCursor + codeChars,
            children: [
              {
                kind: "leaf",
                leaf: {
                  srcStart: srcCursor + openChars,
                  srcEnd: srcCursor + openChars + innerSrcChars,
                  visStart: visCursor,
                  visEnd: visCursor + codeChars,
                },
              },
            ],
          },
        });
        srcCursor += rawLen;
        visCursor += codeChars;
        continue;
      }
    }

    if (token.type === "text" && token.tokens?.length) {
      const innerResult = buildInlineSpans(token.tokens, srcCursor, visCursor);
      spans.push(...innerResult.spans);
      srcCursor += rawLen;
      visCursor += innerResult.visLen;
      continue;
    }

    if (token.type === "br") {
      spans.push({
        kind: "leaf",
        leaf: {
          srcStart: srcCursor,
          srcEnd: srcCursor + rawLen,
          visStart: visCursor,
          visEnd: visCursor + 1,
        },
      });
      srcCursor += rawLen;
      visCursor += 1;
      continue;
    }

    if (token.type === "html") {
      spans.push({
        kind: "leaf",
        leaf: {
          srcStart: srcCursor,
          srcEnd: srcCursor + rawLen,
          visStart: visCursor,
          visEnd: visCursor,
        },
      });
      srcCursor += rawLen;
      continue;
    }

    if (token.type === "escape") {
      const visChars = countCharacters(token.text ?? "");
      spans.push({
        kind: "leaf",
        leaf: {
          srcStart: srcCursor,
          srcEnd: srcCursor + rawLen,
          visStart: visCursor,
          visEnd: visCursor + visChars,
        },
      });
      srcCursor += rawLen;
      visCursor += visChars;
      continue;
    }

    if (token.type === "footnoteReference") {
      const fnMatch = /^\[\^([^\]]+)\]$/.exec(raw);
      const label = fnMatch?.[1] ?? token.text ?? "";
      const visChars = countCharacters(label);
      const openChars = raw.startsWith("[^") ? 2 : 0;
      spans.push({
        kind: "wrapper",
        wrapper: {
          openStart: srcCursor,
          innerStart: srcCursor + openChars,
          innerEnd: srcCursor + openChars + visChars,
          closeEnd: srcCursor + rawLen,
          visStart: visCursor,
          visEnd: visCursor + visChars,
          children: [
            {
              kind: "leaf",
              leaf: {
                srcStart: srcCursor + openChars,
                srcEnd: srcCursor + openChars + visChars,
                visStart: visCursor,
                visEnd: visCursor + visChars,
              },
            },
          ],
        },
      });
      srcCursor += rawLen;
      visCursor += visChars;
      continue;
    }

    const visText = token.text ?? raw;
    const leafSpans = buildTextLeafSegments(raw, visText, srcCursor, visCursor);
    spans.push(...leafSpans);
    srcCursor += rawLen;
    visCursor += countCharacters(visText);
  }

  return {
    spans,
    srcLen: srcCursor - srcBase,
    visLen: visCursor - visBase,
  };
}

function resolveVisOffsetInSpans(
  spans: readonly InlineSpan[],
  targetVis: number,
  rangeFromVis: number,
  rangeToVis: number,
  isEndEndpoint: boolean,
  isCollapsedInsideMark: boolean,
): number | null {
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index];
    const isLast = index === spans.length - 1;

    if (span.kind === "leaf") {
      const { leaf } = span;
      if (targetVis < leaf.visStart) return leaf.srcStart;
      const matchesHere = isEndEndpoint
        ? targetVis <= leaf.visEnd
        : targetVis < leaf.visEnd || (isLast && targetVis <= leaf.visEnd);
      if (matchesHere) {
        const spanVisLen = leaf.visEnd - leaf.visStart;
        const spanSrcLen = leaf.srcEnd - leaf.srcStart;
        if (spanVisLen === 0) return isEndEndpoint ? leaf.srcEnd : leaf.srcStart;
        if (spanVisLen === spanSrcLen) {
          return leaf.srcStart + (targetVis - leaf.visStart);
        }
        if (targetVis === leaf.visStart) return leaf.srcStart;
        return leaf.srcEnd;
      }
      continue;
    }

    const { wrapper } = span;
    if (targetVis < wrapper.visStart) return wrapper.openStart;
    const matchesHere = isEndEndpoint
      ? targetVis <= wrapper.visEnd
      : targetVis < wrapper.visEnd || (isLast && targetVis <= wrapper.visEnd);
    if (!matchesHere) continue;

    const bothInsideWrapper =
      rangeFromVis >= wrapper.visStart &&
      rangeToVis <= wrapper.visEnd &&
      (rangeFromVis < rangeToVis || isCollapsedInsideMark);

    const resolveChild = () =>
      resolveVisOffsetInSpans(
        wrapper.children,
        targetVis,
        rangeFromVis,
        rangeToVis,
        isEndEndpoint,
        isCollapsedInsideMark,
      );

    if (targetVis === wrapper.visStart) {
      if (
        bothInsideWrapper ||
        (!isEndEndpoint && rangeFromVis > 0 && rangeToVis > wrapper.visEnd)
      ) {
        return resolveChild() ?? wrapper.innerStart;
      }
      return wrapper.openStart;
    }
    if (targetVis === wrapper.visEnd) {
      if (bothInsideWrapper) {
        return resolveChild() ?? wrapper.innerEnd;
      }
      return wrapper.closeEnd;
    }

    const nested = resolveChild();
    if (nested !== null) return nested;
    return isEndEndpoint ? wrapper.innerEnd : wrapper.innerStart;
  }

  return null;
}

interface MarkdownInlineLexer {
  inlineTokens: (src: string) => unknown[];
}

function createDocumentInlineLexer(
  editor: Editor,
  normalizedSource: string,
): MarkdownInlineLexer | null {
  const manager = editor.markdown as MarkdownManager | undefined;
  const markedInstance = manager?.instance;
  if (!markedInstance?.Lexer) return null;

  try {
    const lexer = new markedInstance.Lexer(markedInstance.defaults);
    lexer.blockTokens(normalizedSource);
    return lexer as unknown as MarkdownInlineLexer;
  } catch {
    return null;
  }
}

function mapPlainOffsetsInInlineSource(
  inlineSource: string,
  prefixChars: number,
  plainFrom: number,
  plainTo: number,
  inlineLexer: MarkdownInlineLexer | null,
  isCollapsedInsideMark: boolean,
): { startCol: number; endCol: number } {
  if (!inlineLexer) {
    return {
      startCol: prefixChars + plainFrom + 1,
      endCol: prefixChars + plainTo + 1,
    };
  }

  try {
    const tokens = inlineLexer.inlineTokens(inlineSource) as unknown as MarkdownLexerToken[];
    const { spans, srcLen } = buildInlineSpans(tokens, 0, 0);

    const startSrc =
      resolveVisOffsetInSpans(spans, plainFrom, plainFrom, plainTo, false, isCollapsedInsideMark) ??
      srcLen;
    const endSrc =
      resolveVisOffsetInSpans(spans, plainTo, plainFrom, plainTo, true, isCollapsedInsideMark) ??
      srcLen;

    return {
      startCol: prefixChars + startSrc + 1,
      endCol: prefixChars + endSrc + 1,
    };
  } catch {
    return {
      startCol: prefixChars + plainFrom + 1,
      endCol: prefixChars + plainTo + 1,
    };
  }
}

function extractTableCellSource(
  sourceLine: string,
  cellIndex: number,
): { prefixChars: number; inlineSource: string } | null {
  const cells: { prefixChars: number; inlineSource: string }[] = [];
  let i = 0;
  const hasLeadingPipe = /^\s*\|/.test(sourceLine);
  if (hasLeadingPipe) {
    i = sourceLine.indexOf("|") + 1;
  }

  while (i <= sourceLine.length) {
    let cellEnd = i;
    while (cellEnd < sourceLine.length) {
      if (sourceLine[cellEnd] === "\\" && cellEnd + 1 < sourceLine.length) {
        cellEnd += 2;
        continue;
      }
      if (sourceLine[cellEnd] === "|") break;
      cellEnd += 1;
    }

    const rawCell = sourceLine.slice(i, cellEnd);
    const leadingSpaces = /^\s*/.exec(rawCell)?.[0] ?? "";
    const trimmed = rawCell.trim();
    if (cellEnd < sourceLine.length || trimmed.length > 0 || !hasLeadingPipe) {
      cells.push({
        prefixChars: countCharacters(sourceLine.slice(0, i)) + countCharacters(leadingSpaces),
        inlineSource: trimmed,
      });
    }

    if (cellEnd >= sourceLine.length) break;
    i = cellEnd + 1;
    if (hasLeadingPipe && i === sourceLine.length) break;
  }

  return cells[cellIndex] ?? null;
}

function positionToUtf16Offset(lines: readonly string[], pos: SelectionPosition): number {
  const lineIndex = Math.max(0, Math.min(pos.line - 1, lines.length - 1));
  let offset = 0;
  for (let i = 0; i < lineIndex; i += 1) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const targetLine = lines[lineIndex] ?? "";
  const chars = Array.from(targetLine);
  const colCharIndex = Math.max(0, Math.min(pos.column - 1, chars.length));
  for (let c = 0; c < colCharIndex; c += 1) {
    offset += chars[c]?.length ?? 0;
  }
  return offset;
}

function mapCombinedSrcOffsetToPosition(
  srcCharOffset: number,
  segmentLines: readonly { prefixChars: number; inlineSource: string; rawLineIndex: number }[],
  sourceLines: readonly string[],
): SelectionPosition {
  let remaining = Math.max(0, srcCharOffset);
  for (let index = 0; index < segmentLines.length; index += 1) {
    const seg = segmentLines[index];
    const segCharLen = countCharacters(seg.inlineSource);
    if (remaining <= segCharLen || index === segmentLines.length - 1) {
      const maxCol = countCharacters(sourceLines[seg.rawLineIndex] ?? "") + 1;
      return {
        line: seg.rawLineIndex + 1,
        column: Math.min(maxCol, seg.prefixChars + Math.min(remaining, segCharLen) + 1),
      };
    }
    remaining -= segCharLen + 1;
  }
  const last = segmentLines[segmentLines.length - 1];
  return { line: last.rawLineIndex + 1, column: last.prefixChars + 1 };
}

function resolveLineColumnForEndpoint(
  loc: LocatedMarkdownPos | null,
  lineNumbers: readonly (number | null)[],
  lineSpans: readonly number[],
  sourceLines: readonly string[],
  inlineLexer: MarkdownInlineLexer | null,
  pairedSameLineLoc: LocatedMarkdownPos | null,
  isEndEndpoint: boolean,
): SelectionPosition {
  const fallbackLine = Math.max(1, sourceLines.length);
  if (!loc) {
    return {
      line: fallbackLine,
      column: countCharacters(sourceLines[fallbackLine - 1] ?? "") + 1,
    };
  }

  let resolvedLine = lineNumbers[loc.logicalLineIndex] ?? null;
  if (resolvedLine === null) {
    for (let idx = loc.logicalLineIndex - 1; idx >= 0; idx -= 1) {
      if (lineNumbers[idx] !== null) {
        resolvedLine = lineNumbers[idx]!;
        break;
      }
    }
    resolvedLine ??= 1;
  }

  const lineIndex = Math.max(0, Math.min(resolvedLine - 1, sourceLines.length - 1));
  const sourceLine = sourceLines[lineIndex] ?? "";

  if (loc.kind === "hr") {
    return {
      line: lineIndex + 1,
      column: loc.isAfterNode ? countCharacters(sourceLine) + 1 : 1,
    };
  }

  if (loc.kind === "code") {
    const firstCodeLine =
      loc.blockStartLogicalLine !== undefined
        ? (lineNumbers[loc.blockStartLogicalLine] ?? resolvedLine)
        : resolvedLine;
    const hasContainers = loc.ancestry.containers.length > 0;
    const initialListSpaces = hasContainers
      ? resolveCodeListContinuationWidths(loc.ancestry.containers, lineNumbers, sourceLines)
      : undefined;
    const openerLineIndex = firstCodeLine - 2;
    const openerLine = openerLineIndex >= 0 ? (sourceLines[openerLineIndex] ?? "") : "";
    const openerRest = hasContainers
      ? stripContainerPrefixes(openerLine, loc.ancestry.containers, true, initialListSpaces).rest
      : openerLine;
    const fenceMatch = /^( {0,3})(?:```|~~~)/.exec(openerRest);
    const blockStartLogicalLine = loc.blockStartLogicalLine;
    const needsOpenerListLine =
      Boolean(fenceMatch) &&
      blockStartLogicalLine !== undefined &&
      firstCodeLine >= 2 &&
      loc.ancestry.containers.some(
        (frame) => frame.kind === "list" && frame.itemStartLogicalLine === blockStartLogicalLine,
      );
    const maxListSpaces =
      needsOpenerListLine && blockStartLogicalLine !== undefined
        ? resolveCodeListContinuationWidths(loc.ancestry.containers, lineNumbers, sourceLines, {
            logicalLine: blockStartLogicalLine,
            lineNum: firstCodeLine - 1,
          })
        : initialListSpaces;
    const { prefixChars, rest } = hasContainers
      ? stripContainerPrefixes(
          sourceLine,
          loc.ancestry.containers,
          fenceMatch ? false : loc.isFirstLineOfBlock,
          maxListSpaces,
        )
      : { prefixChars: 0, rest: sourceLine };
    let indentChars = 0;
    if (fenceMatch) {
      const fenceIndent = fenceMatch[1].length;
      if (fenceIndent > 0) {
        const leadingSpaces = /^ */.exec(rest)?.[0].length ?? 0;
        indentChars = Math.min(leadingSpaces, fenceIndent);
      }
    } else {
      indentChars = countCharacters(/^(?: {4}|\t)?/.exec(rest)?.[0] ?? "");
    }
    const maxCol = countCharacters(sourceLine) + 1;
    return {
      line: lineIndex + 1,
      column: Math.min(maxCol, prefixChars + indentChars + loc.plainOffset + 1),
    };
  }

  if (loc.kind === "table") {
    const strippedTableLine =
      loc.ancestry.containers.length > 0
        ? stripContainerPrefixes(sourceLine, loc.ancestry.containers, loc.isFirstLineOfBlock)
        : { prefixChars: 0, rest: sourceLine };
    const cellSource = extractTableCellSource(strippedTableLine.rest, loc.cellIndex ?? 0);
    if (!cellSource) {
      return {
        line: lineIndex + 1,
        column: Math.min(
          countCharacters(sourceLine) + 1,
          strippedTableLine.prefixChars + loc.plainOffset + 1,
        ),
      };
    }
    const sameCell =
      pairedSameLineLoc &&
      pairedSameLineLoc.logicalLineIndex === loc.logicalLineIndex &&
      pairedSameLineLoc.cellIndex === loc.cellIndex;
    const fromVis = sameCell
      ? Math.min(loc.plainOffset, pairedSameLineLoc.plainOffset)
      : isEndEndpoint
        ? 0
        : loc.plainOffset;
    const toVis = sameCell
      ? Math.max(loc.plainOffset, pairedSameLineLoc.plainOffset)
      : isEndEndpoint
        ? loc.plainOffset
        : Number.MAX_SAFE_INTEGER;
    const isCollapsedInsideMark =
      Boolean(sameCell && loc.plainOffset === pairedSameLineLoc?.plainOffset) &&
      loc.marksAtPos.length > 0;
    const cols = mapPlainOffsetsInInlineSource(
      cellSource.inlineSource,
      strippedTableLine.prefixChars + cellSource.prefixChars,
      fromVis,
      toVis,
      inlineLexer,
      isCollapsedInsideMark,
    );
    return {
      line: lineIndex + 1,
      column: isEndEndpoint ? cols.endCol : cols.startCol,
    };
  }

  const blockStartLogical = loc.blockStartLogicalLine ?? loc.logicalLineIndex;
  const segCounts = loc.segmentSoftLineCounts ?? [0];
  const segmentLines: { prefixChars: number; inlineSource: string; rawLineIndex: number }[] = [];
  let prevBaseLineIndex = lineIndex;

  for (let segIdx = 0; segIdx < segCounts.length; segIdx += 1) {
    const resolvedSegLine = lineNumbers[blockStartLogical + segIdx];
    const segBaseLineIndex =
      resolvedSegLine !== null && resolvedSegLine !== undefined
        ? Math.max(0, Math.min(resolvedSegLine - 1, sourceLines.length - 1))
        : Math.min(prevBaseLineIndex + (segIdx === 0 ? 0 : 1), sourceLines.length - 1);
    const resolvedSegSpan = lineSpans[blockStartLogical + segIdx] ?? 1;
    const segLineCount = Math.min(
      Math.max(1 + (segCounts[segIdx] ?? 0), resolvedSegSpan),
      Math.max(1, sourceLines.length - segBaseLineIndex),
    );
    for (let soft = 0; soft < segLineCount; soft += 1) {
      const rawLineIndex = segBaseLineIndex + soft;
      const { prefixChars, inlineSource } = stripTextblockLinePrefix(
        sourceLines[rawLineIndex] ?? "",
        {
          ...loc,
          isFirstLineOfBlock: segIdx === 0 && soft === 0,
        },
      );
      segmentLines.push({
        prefixChars,
        inlineSource,
        rawLineIndex,
      });
      prevBaseLineIndex = rawLineIndex;
    }
  }

  const combinedInline = segmentLines.map((seg) => seg.inlineSource).join("\n");
  const sameTextblock =
    pairedSameLineLoc !== null &&
    pairedSameLineLoc.kind === "textblock" &&
    (pairedSameLineLoc.blockStartLogicalLine ?? pairedSameLineLoc.logicalLineIndex) ===
      blockStartLogical;
  const fromVis = sameTextblock
    ? Math.min(loc.plainOffset, pairedSameLineLoc.plainOffset)
    : isEndEndpoint
      ? 0
      : loc.plainOffset;
  const toVis = sameTextblock
    ? Math.max(loc.plainOffset, pairedSameLineLoc.plainOffset)
    : isEndEndpoint
      ? loc.plainOffset
      : Number.MAX_SAFE_INTEGER;
  const isCollapsedInsideMark =
    Boolean(sameTextblock && loc.plainOffset === pairedSameLineLoc?.plainOffset) &&
    loc.marksAtPos.length > 0;

  const cols = mapPlainOffsetsInInlineSource(
    combinedInline,
    0,
    fromVis,
    toVis,
    inlineLexer,
    isCollapsedInsideMark,
  );
  const srcOffset = (isEndEndpoint ? cols.endCol : cols.startCol) - 1;
  return mapCombinedSrcOffsetToPosition(srcOffset, segmentLines, sourceLines);
}

export function computeMarkdownSourceSelectionRange(
  editor: Editor,
  sourceMarkdown: string,
  from: number,
  to: number,
): EditorSelectionRange {
  const normalizedSource = sourceMarkdown.replace(/\r\n?/g, "\n");
  const sourceLines = normalizedSource.split("\n");
  const startPos = Math.max(0, Math.min(from, to, editor.state.doc.content.size));
  const endPos = Math.max(startPos, Math.min(Math.max(from, to), editor.state.doc.content.size));

  const { lineNumbers, lineSpans } = resolveMarkdownDocLineInfo(editor, normalizedSource);
  const inlineLexer = createDocumentInlineLexer(editor, normalizedSource);
  const locFrom = locatePosInMarkdownDoc(editor.state.doc, startPos);

  if (startPos === endPos) {
    let resolvedLoc = locFrom;
    let isCollapsedInsideMark = false;
    if (locFrom) {
      try {
        const activeMarks = editor.state.storedMarks ?? editor.state.doc.resolve(startPos).marks();
        const resolvedMarks = activeMarks.map((m) => m.type.name);
        isCollapsedInsideMark = resolvedMarks.length > 0;
        resolvedLoc = { ...locFrom, marksAtPos: resolvedMarks };
      } catch {
        isCollapsedInsideMark = locFrom.marksAtPos.length > 0;
      }
    }
    const useEndEndpoint = Boolean(
      resolvedLoc && resolvedLoc.plainOffset > 0 && isCollapsedInsideMark,
    );
    const caret = resolveLineColumnForEndpoint(
      resolvedLoc,
      lineNumbers,
      lineSpans,
      sourceLines,
      inlineLexer,
      resolvedLoc,
      useEndEndpoint,
    );
    return { start: caret, end: caret, characterCount: 0 };
  }

  const locTo = locatePosInMarkdownDoc(editor.state.doc, endPos);

  const start = resolveLineColumnForEndpoint(
    locFrom,
    lineNumbers,
    lineSpans,
    sourceLines,
    inlineLexer,
    locTo,
    false,
  );
  const end = resolveLineColumnForEndpoint(
    locTo,
    lineNumbers,
    lineSpans,
    sourceLines,
    inlineLexer,
    locFrom,
    true,
  );

  const startOffset = positionToUtf16Offset(sourceLines, start);
  const endOffset = Math.max(startOffset, positionToUtf16Offset(sourceLines, end));
  const characterCount = countCharacters(normalizedSource.slice(startOffset, endOffset));

  return { start, end, characterCount };
}
