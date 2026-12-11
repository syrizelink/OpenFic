import type * as Y from "yjs";

export interface TextEdit {
  start: number;
  deleteCount: number;
  insert: string;
}

export interface YDeltaOp {
  retain?: number;
  delete?: number;
  insert?: unknown;
}

const MAX_LCS_CELLS = 250_000;

function splitLinesPreservingNewlines(text: string): string[] {
  if (!text) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

function refineSingleEdit(baseOffset: number, oldStr: string, newStr: string): TextEdit | null {
  if (oldStr === newStr) return null;

  let prefix = 0;
  const minLen = Math.min(oldStr.length, newStr.length);
  while (prefix < minLen && oldStr.charCodeAt(prefix) === newStr.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    oldStr.charCodeAt(oldStr.length - 1 - suffix) === newStr.charCodeAt(newStr.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  // Never split a UTF-16 surrogate pair at either edit boundary.
  if (prefix > 0 && prefix < oldStr.length) {
    const prevCode = oldStr.charCodeAt(prefix - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      prefix -= 1;
    }
  }
  if (suffix > 0) {
    const curIdx = oldStr.length - suffix;
    const nextIdx = newStr.length - suffix;
    if (curIdx > prefix && nextIdx > prefix) {
      const curCode = oldStr.charCodeAt(curIdx);
      const nextCode = newStr.charCodeAt(nextIdx);
      if ((curCode >= 0xdc00 && curCode <= 0xdfff) || (nextCode >= 0xdc00 && nextCode <= 0xdfff)) {
        suffix -= 1;
      }
    }
  }

  const deleteCount = oldStr.length - prefix - suffix;
  const insert = newStr.slice(prefix, newStr.length - suffix);
  if (deleteCount === 0 && insert.length === 0) return null;

  return {
    start: baseOffset + prefix,
    deleteCount,
    insert,
  };
}

function pushRefinedHunk(
  edits: TextEdit[],
  baseOffset: number,
  oldLines: ReadonlyArray<string>,
  newLines: ReadonlyArray<string>,
): void {
  if (oldLines.length > 1 && oldLines.length === newLines.length) {
    let lineOffset = baseOffset;
    for (let k = 0; k < oldLines.length; k += 1) {
      const edit = refineSingleEdit(lineOffset, oldLines[k]!, newLines[k]!);
      if (edit) edits.push(edit);
      lineOffset += oldLines[k]!.length;
    }
    return;
  }
  const edit = refineSingleEdit(baseOffset, oldLines.join(""), newLines.join(""));
  if (edit) edits.push(edit);
}

/**
 * Compute minimal non-overlapping edits (in ascending `prev` offsets) that
 * transform `prev` into `next` while keeping untouched lines/regions intact.
 */
export function computeTextEdits(prev: string, next: string): TextEdit[] {
  if (prev === next) return [];

  const prevLines = splitLinesPreservingNewlines(prev);
  const nextLines = splitLinesPreservingNewlines(next);

  let prefixLines = 0;
  const minLines = Math.min(prevLines.length, nextLines.length);
  while (prefixLines < minLines && prevLines[prefixLines] === nextLines[prefixLines]) {
    prefixLines += 1;
  }

  let suffixLines = 0;
  const maxSuffixLines = minLines - prefixLines;
  while (
    suffixLines < maxSuffixLines &&
    prevLines[prevLines.length - 1 - suffixLines] === nextLines[nextLines.length - 1 - suffixLines]
  ) {
    suffixLines += 1;
  }

  let prefixOffset = 0;
  for (let i = 0; i < prefixLines; i += 1) {
    prefixOffset += prevLines[i]!.length;
  }

  const midPrev = prevLines.slice(prefixLines, prevLines.length - suffixLines);
  const midNext = nextLines.slice(prefixLines, nextLines.length - suffixLines);

  if (
    midPrev.length === 0 ||
    midNext.length === 0 ||
    midPrev.length * midNext.length > MAX_LCS_CELLS
  ) {
    const edits: TextEdit[] = [];
    pushRefinedHunk(edits, prefixOffset, midPrev, midNext);
    return edits;
  }

  const rows = midPrev.length;
  const cols = midNext.length;
  const stride = cols + 1;
  const dp = new Int32Array((rows + 1) * stride);

  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      if (midPrev[i] === midNext[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
      } else {
        const down = dp[(i + 1) * stride + j]!;
        const right = dp[i * stride + (j + 1)]!;
        dp[i * stride + j] = down >= right ? down : right;
      }
    }
  }

  const edits: TextEdit[] = [];
  let i = 0;
  let j = 0;
  let offset = prefixOffset;

  while (i < rows || j < cols) {
    if (i < rows && j < cols && midPrev[i] === midNext[j]) {
      offset += midPrev[i]!.length;
      i += 1;
      j += 1;
      continue;
    }

    const hunkOffset = offset;
    const oldHunkLines: string[] = [];
    const newHunkLines: string[] = [];

    while (i < rows || j < cols) {
      if (i < rows && j < cols && midPrev[i] === midNext[j]) {
        break;
      }
      const canAdvancePrev = i < rows;
      const canAdvanceNext = j < cols;
      if (canAdvancePrev && canAdvanceNext) {
        if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
          oldHunkLines.push(midPrev[i]!);
          offset += midPrev[i]!.length;
          i += 1;
        } else {
          newHunkLines.push(midNext[j]!);
          j += 1;
        }
      } else if (canAdvancePrev) {
        oldHunkLines.push(midPrev[i]!);
        offset += midPrev[i]!.length;
        i += 1;
      } else {
        newHunkLines.push(midNext[j]!);
        j += 1;
      }
    }

    pushRefinedHunk(edits, hunkOffset, oldHunkLines, newHunkLines);
  }

  return edits;
}

export function textEditsToDelta(edits: ReadonlyArray<TextEdit>, prevLength: number): YDeltaOp[] {
  const delta: YDeltaOp[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start > cursor) {
      delta.push({ retain: edit.start - cursor });
    }
    if (edit.deleteCount > 0) {
      delta.push({ delete: edit.deleteCount });
    }
    if (edit.insert.length > 0) {
      delta.push({ insert: edit.insert });
    }
    cursor = edit.start + edit.deleteCount;
  }
  if (prevLength > cursor) {
    delta.push({ retain: prevLength - cursor });
  }
  return delta;
}

function insertLength(value: unknown): number {
  return typeof value === "string" ? value.length : 1;
}

function transformIndexThroughDelta(
  index: number,
  delta: ReadonlyArray<YDeltaOp>,
  bias: "left" | "right",
): number {
  let oldPos = 0;
  let newPos = 0;
  for (const op of delta) {
    if (typeof op.retain === "number") {
      if (index < oldPos + op.retain) {
        return newPos + (index - oldPos);
      }
      oldPos += op.retain;
      newPos += op.retain;
    } else if (typeof op.delete === "number") {
      if (index <= oldPos) {
        return newPos;
      }
      if (index < oldPos + op.delete) {
        return newPos;
      }
      oldPos += op.delete;
    } else if (op.insert !== undefined) {
      if (oldPos < index || (oldPos === index && bias === "right")) {
        newPos += insertLength(op.insert);
      }
    }
  }
  return newPos + (index - oldPos);
}

/**
 * Transform local edits (defined against the pre-delta document) forward across
 * a remote Yjs delta so concurrent remote insertions are never deleted and
 * local positions stay accurate.
 */
export function transformEditsThroughDelta(
  edits: ReadonlyArray<TextEdit>,
  delta: ReadonlyArray<YDeltaOp>,
  options: { preserveInsertedInDeletedRange?: boolean } = {},
): TextEdit[] {
  if (edits.length === 0 || delta.length === 0) return [...edits];

  const { preserveInsertedInDeletedRange = true } = options;
  const transformed: TextEdit[] = [];

  for (const edit of edits) {
    const editStart = edit.start;
    const editEnd = edit.start + edit.deleteCount;
    const insertPos = transformIndexThroughDelta(editStart, delta, "right");

    if (edit.deleteCount === 0) {
      if (edit.insert.length > 0) {
        transformed.push({ start: insertPos, deleteCount: 0, insert: edit.insert });
      }
      continue;
    }

    if (!preserveInsertedInDeletedRange) {
      const mappedStart = transformIndexThroughDelta(editStart, delta, "left");
      const mappedEnd = transformIndexThroughDelta(editEnd, delta, "right");
      const deleteCount = Math.max(0, mappedEnd - mappedStart);
      if (deleteCount > 0 || edit.insert.length > 0) {
        transformed.push({ start: mappedStart, deleteCount, insert: edit.insert });
      }
      continue;
    }

    // Collect only the segments of [editStart, editEnd) that survived `delta`
    // (i.e. were retained by `delta`). Any text inserted by `delta` inside the
    // deleted span is skipped so remote edits are never wiped out.
    const deleteSegments: Array<{ start: number; deleteCount: number }> = [];
    let oldPos = 0;
    let newPos = 0;

    for (const op of delta) {
      if (typeof op.retain === "number") {
        const segStart = Math.max(editStart, oldPos);
        const segEnd = Math.min(editEnd, oldPos + op.retain);
        if (segEnd > segStart) {
          deleteSegments.push({
            start: newPos + (segStart - oldPos),
            deleteCount: segEnd - segStart,
          });
        }
        oldPos += op.retain;
        newPos += op.retain;
      } else if (typeof op.delete === "number") {
        oldPos += op.delete;
      } else if (op.insert !== undefined) {
        newPos += insertLength(op.insert);
      }
    }

    if (editEnd > oldPos) {
      const segStart = Math.max(editStart, oldPos);
      if (editEnd > segStart) {
        deleteSegments.push({
          start: newPos + (segStart - oldPos),
          deleteCount: editEnd - segStart,
        });
      }
    }

    if (deleteSegments.length === 0) {
      if (edit.insert.length > 0) {
        transformed.push({ start: insertPos, deleteCount: 0, insert: edit.insert });
      }
      continue;
    }

    let inserted = false;
    for (const segment of deleteSegments) {
      if (!inserted && segment.start === insertPos) {
        transformed.push({
          start: segment.start,
          deleteCount: segment.deleteCount,
          insert: edit.insert,
        });
        inserted = true;
      } else {
        transformed.push({
          start: segment.start,
          deleteCount: segment.deleteCount,
          insert: "",
        });
      }
    }
    if (!inserted && edit.insert.length > 0) {
      transformed.push({ start: insertPos, deleteCount: 0, insert: edit.insert });
    }
  }

  transformed.sort((a, b) => a.start - b.start);
  return transformed;
}

/**
 * Apply ascending non-overlapping edits to `yText` in reverse order inside a
 * single Yjs transaction so earlier indices stay valid.
 */
export function applyEditsToYText(
  yText: Y.Text,
  edits: ReadonlyArray<TextEdit>,
  origin: unknown,
): boolean {
  if (edits.length === 0) return false;

  let mutated = false;

  yText.doc?.transact(() => {
    for (let i = edits.length - 1; i >= 0; i -= 1) {
      const edit = edits[i]!;
      const start = Math.max(0, Math.min(edit.start, yText.length));
      const deleteCount = Math.max(0, Math.min(edit.deleteCount, yText.length - start));
      if (deleteCount > 0) {
        yText.delete(start, deleteCount);
        mutated = true;
      }
      if (edit.insert.length > 0) {
        yText.insert(start, edit.insert);
        mutated = true;
      }
    }
  }, origin);

  return mutated;
}
