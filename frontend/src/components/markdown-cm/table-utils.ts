export type TableAlignment = "left" | "center" | "right" | null;

export interface ParsedTableCell {
  text: string;
  rawStart: number;
  rawEnd: number;
  lineIndex: number;
}

export interface ParsedTable {
  cols: number;
  alignments: TableAlignment[];
  header: ParsedTableCell[];
  body: ParsedTableCell[][];
  allRows: ParsedTableCell[][];
  lineCount: number;
}

export interface TableMutationResult {
  nextRaw: string;
  targetRow: number;
  targetCol: number;
}

const DELIMITER_LINE_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

export function isValidMarkdownTable(raw: string): boolean {
  const lines = raw.split("\n");
  if (lines.length < 2) return false;
  return lines[0].includes("|") && DELIMITER_LINE_RE.test(lines[1]);
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function splitTableLine(
  lineText: string,
  lineOffset: number,
  lineIndex: number,
): { cells: ParsedTableCell[]; hasLeadingPipe: boolean; hasTrailingPipe: boolean } {
  let start = 0;
  let end = lineText.length;
  while (start < end && (lineText[start] === " " || lineText[start] === "\t")) start += 1;
  while (end > start && (lineText[end - 1] === " " || lineText[end - 1] === "\t")) end -= 1;

  const hasLeadingPipe = start < end && lineText[start] === "|";
  if (hasLeadingPipe) start += 1;
  const hasTrailingPipe =
    end > start && lineText[end - 1] === "|" && !isEscapedAt(lineText, end - 1);
  if (hasTrailingPipe) end -= 1;

  const cells: ParsedTableCell[] = [];
  let cellStart = start;
  for (let i = start; i <= end; i += 1) {
    const isEnd = i === end;
    const isUnescapedPipe = !isEnd && lineText[i] === "|" && !isEscapedAt(lineText, i);
    if (isEnd || isUnescapedPipe) {
      const slice = lineText.slice(cellStart, i);
      cells.push({
        text: slice.trim(),
        rawStart: lineOffset + cellStart,
        rawEnd: lineOffset + i,
        lineIndex,
      });
      cellStart = i + 1;
    }
  }
  return { cells, hasLeadingPipe, hasTrailingPipe };
}

function parseAlignToken(token: string): TableAlignment {
  const trimmed = token.trim();
  const left = trimmed.startsWith(":");
  const right = trimmed.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

function formatAlignToken(align: TableAlignment): string {
  switch (align) {
    case "left":
      return ":---";
    case "center":
      return ":---:";
    case "right":
      return "---:";
    default:
      return "---";
  }
}

export function parseMarkdownTable(raw: string): ParsedTable | null {
  if (!isValidMarkdownTable(raw)) return null;
  const lines = raw.split("\n");
  const lineOffsets: number[] = [];
  let cursor = 0;
  for (const line of lines) {
    lineOffsets.push(cursor);
    cursor += line.length + 1;
  }

  const header = splitTableLine(lines[0], lineOffsets[0], 0).cells;
  const delimiter = splitTableLine(lines[1], lineOffsets[1], 1).cells;
  const body: ParsedTableCell[][] = [];
  for (let i = 2; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    body.push(splitTableLine(lines[i], lineOffsets[i], i).cells);
  }

  const cols = Math.max(header.length, delimiter.length, ...body.map((row) => row.length), 1);

  const alignments: TableAlignment[] = [];
  for (let c = 0; c < cols; c += 1) {
    alignments.push(parseAlignToken(delimiter[c]?.text ?? ""));
  }

  return {
    cols,
    alignments,
    header,
    body,
    allRows: [header, ...body],
    lineCount: lines.length,
  };
}

export function sanitizeCellInput(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n/g, "<br>");
  // Escape unescaped pipes (even number of preceding backslashes) so consecutive `||` cannot split cells.
  let result = "";
  let backslashes = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === "\\") {
      backslashes += 1;
      result += ch;
      continue;
    }
    if (ch === "|" && backslashes % 2 === 0) {
      result += "\\|";
    } else {
      result += ch;
    }
    backslashes = 0;
  }
  return result;
}

export function unescapeCellTextForEdit(text: string): string {
  return text;
}

function formatRow(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

// Preserve continuation line indentation (e.g., tables nested inside list items).
function continuationIndent(raw: string): string {
  return /^[ \t]*/.exec(raw.split("\n")[1] ?? "")?.[0] ?? "";
}

function buildMatrixFromRaw(raw: string): {
  cols: number;
  alignments: TableAlignment[];
  rows: string[][];
  indent: string;
} | null {
  const parsed = parseMarkdownTable(raw);
  if (!parsed) return null;
  const rows = parsed.allRows.map((row) => {
    const texts: string[] = [];
    for (let c = 0; c < parsed.cols; c += 1) {
      texts.push(row[c]?.text ?? "");
    }
    return texts;
  });
  return {
    cols: parsed.cols,
    alignments: [...parsed.alignments],
    rows,
    indent: continuationIndent(raw),
  };
}

function serializeMatrix(
  alignments: readonly TableAlignment[],
  rows: readonly string[][],
  indent: string,
): string {
  const header = rows[0] ?? [];
  const delimiter = alignments.map(formatAlignToken);
  const body = rows.slice(1);
  const lines = [formatRow(header), formatRow(delimiter), ...body.map(formatRow)];
  return [lines[0], ...lines.slice(1).map((line) => `${indent}${line}`)].join("\n");
}

export function buildCellReplacement(
  raw: string,
  tableFrom: number,
  rowIdx: number,
  colIdx: number,
  nextText: string,
): { from: number; to: number; insert: string } | null {
  const parsed = parseMarkdownTable(raw);
  if (!parsed) return null;
  const row = parsed.allRows[rowIdx];
  if (!row) return null;

  const sanitized = sanitizeCellInput(nextText.trim());
  const existingCell = row[colIdx];
  if (existingCell) {
    return {
      from: tableFrom + existingCell.rawStart,
      to: tableFrom + existingCell.rawEnd,
      insert: ` ${sanitized} `,
    };
  }

  // Row had fewer columns than table.cols — pad missing cells on that line cleanly.
  const lines = raw.split("\n");
  const lineIndex = row[0]?.lineIndex ?? (rowIdx === 0 ? 0 : rowIdx + 1);
  const line = lines[lineIndex];
  if (line === undefined) return null;

  const cells: string[] = [];
  for (let c = 0; c < parsed.cols; c += 1) {
    cells.push(c === colIdx ? sanitized : (row[c]?.text ?? ""));
  }
  let lineOffset = 0;
  for (let i = 0; i < lineIndex; i += 1) {
    lineOffset += lines[i].length + 1;
  }
  return {
    from: tableFrom + lineOffset,
    to: tableFrom + lineOffset + line.length,
    insert: `${lineIndex === 0 ? "" : continuationIndent(raw)}${formatRow(cells)}`,
  };
}

export function insertTableRow(
  raw: string,
  rowIdx: number,
  position: "above" | "below",
): TableMutationResult | null {
  const matrix = buildMatrixFromRaw(raw);
  if (!matrix) return null;
  if (position === "above" && rowIdx <= 0) return null;

  const insertIndex = position === "above" ? rowIdx : rowIdx + 1;
  const emptyRow = Array.from({ length: matrix.cols }, () => "");
  matrix.rows.splice(insertIndex, 0, emptyRow);

  return {
    nextRaw: serializeMatrix(matrix.alignments, matrix.rows, matrix.indent),
    targetRow: insertIndex,
    targetCol: 0,
  };
}

export function deleteTableRow(raw: string, rowIdx: number): TableMutationResult | null {
  const matrix = buildMatrixFromRaw(raw);
  if (!matrix || rowIdx <= 0 || rowIdx >= matrix.rows.length) return null;

  if (matrix.rows.length <= 2) {
    // Keep at least one empty body row so GFM table structure stays intact.
    matrix.rows[1] = Array.from({ length: matrix.cols }, () => "");
    return {
      nextRaw: serializeMatrix(matrix.alignments, matrix.rows, matrix.indent),
      targetRow: 1,
      targetCol: 0,
    };
  }

  matrix.rows.splice(rowIdx, 1);
  return {
    nextRaw: serializeMatrix(matrix.alignments, matrix.rows, matrix.indent),
    targetRow: Math.min(rowIdx, matrix.rows.length - 1),
    targetCol: 0,
  };
}

export function insertTableColumn(
  raw: string,
  colIdx: number,
  side: "left" | "right",
): TableMutationResult | null {
  const matrix = buildMatrixFromRaw(raw);
  if (!matrix) return null;
  const insertIndex = side === "left" ? colIdx : colIdx + 1;
  matrix.alignments.splice(insertIndex, 0, null);
  for (const row of matrix.rows) {
    row.splice(insertIndex, 0, "");
  }
  return {
    nextRaw: serializeMatrix(matrix.alignments, matrix.rows, matrix.indent),
    targetRow: 0,
    targetCol: insertIndex,
  };
}

export function deleteTableColumn(raw: string, colIdx: number): TableMutationResult | null {
  const matrix = buildMatrixFromRaw(raw);
  if (!matrix || matrix.cols <= 1 || colIdx < 0 || colIdx >= matrix.cols) return null;
  matrix.alignments.splice(colIdx, 1);
  for (const row of matrix.rows) {
    row.splice(colIdx, 1);
  }
  return {
    nextRaw: serializeMatrix(matrix.alignments, matrix.rows, matrix.indent),
    targetRow: 0,
    targetCol: Math.min(colIdx, matrix.alignments.length - 1),
  };
}

export function setTableColumnAlignment(
  raw: string,
  colIdx: number,
  align: TableAlignment,
): TableMutationResult | null {
  const matrix = buildMatrixFromRaw(raw);
  if (!matrix || colIdx < 0 || colIdx >= matrix.cols) return null;
  matrix.alignments[colIdx] = matrix.alignments[colIdx] === align ? null : align;
  return {
    nextRaw: serializeMatrix(matrix.alignments, matrix.rows, matrix.indent),
    targetRow: 0,
    targetCol: colIdx,
  };
}
