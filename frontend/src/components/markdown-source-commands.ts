export interface SourceTextEditResult {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface SourceSelectionState {
  headingValue: string;
  activeMarks: {
    bold: boolean;
    italic: boolean;
    strike: boolean;
    underline: boolean;
    code: boolean;
    blockquote: boolean;
    codeBlock: boolean;
    link: boolean;
    footnote: boolean;
    bulletList: boolean;
    orderedList: boolean;
    taskList: boolean;
  };
  linkMatch: {
    start: number;
    end: number;
    label: string;
    href: string;
  } | null;
  footnoteRefMatch: {
    start: number;
    end: number;
    label: string;
  } | null;
}

export interface MarkdownSourceToolbarAdapter {
  headingValue: string;
  activeMarks: SourceSelectionState["activeMarks"];
  canUndo: boolean;
  canRedo: boolean;
  setHeading: (value: string) => void;
  toggleBold: () => void;
  toggleItalic: () => void;
  toggleStrike: () => void;
  toggleUnderline: () => void;
  toggleCode: () => void;
  toggleBlockquote: () => void;
  toggleCodeBlock: () => void;
  getLinkContext: () => {
    initialHref: string;
    hasSelection: boolean;
    isLinkActive: boolean;
  };
  applyLink: (href: string) => void;
  toggleLinkInline?: () => void;
  getFootnoteContext: () => {
    isEditing: boolean;
    initialLabel: string;
    initialContent: string;
    maxNumber: number;
  };
  insertFootnote: (label: string, content: string) => void;
  insertFootnoteInline?: () => void;
  toggleBulletList: () => void;
  toggleOrderedList: () => void;
  toggleTaskList: () => void;
  indent: () => void;
  outdent: () => void;
  undo: () => void;
  redo: () => void;
}

function getSelectedLineRange(text: string, selectionStart: number, selectionEnd: number) {
  const lineStart = text.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
  const effectiveEnd =
    selectionEnd > selectionStart && text[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  const nextNewline = text.indexOf("\n", effectiveEnd);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  return { lineStart, lineEnd };
}

function findLinkAtPosition(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): SourceSelectionState["linkMatch"] {
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const line = text.slice(lineStart, lineEnd);
  const localStart = selectionStart - lineStart;
  const localEnd = selectionEnd - lineStart;
  const linkRegex = /\[([^\]]*)\]\(([^)]*)\)/g;
  let match = linkRegex.exec(line);
  while (match !== null) {
    const matchStart = match.index;
    const matchEnd = match.index + match[0].length;
    if (localStart >= matchStart && localEnd <= matchEnd) {
      return {
        start: lineStart + matchStart,
        end: lineStart + matchEnd,
        label: match[1] ?? "",
        href: match[2] ?? "",
      };
    }
    match = linkRegex.exec(line);
  }
  return null;
}

function findFootnoteRefAtPosition(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): SourceSelectionState["footnoteRefMatch"] {
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const line = text.slice(lineStart, lineEnd);
  const localStart = selectionStart - lineStart;
  const localEnd = selectionEnd - lineStart;
  const refRegex = /\[\^([^\]\s]+)\](?!:)/g;
  let match = refRegex.exec(line);
  while (match !== null) {
    const matchStart = match.index;
    const matchEnd = match.index + match[0].length;
    if (localStart >= matchStart && localEnd <= matchEnd) {
      return {
        start: lineStart + matchStart,
        end: lineStart + matchEnd,
        label: match[1] ?? "",
      };
    }
    match = refRegex.exec(line);
  }
  return null;
}

export function findSourceFootnoteDefinitionContent(text: string, label: string): string {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const defRegex = new RegExp(`^\\[\\^${escapedLabel}\\]:[ \\t]*(.*)$`, "m");
  const match = defRegex.exec(text);
  return match?.[1]?.trim() ?? "";
}

function collectInlineCodeRangesOnLine(line: string): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  let cursor = 0;
  while (cursor < line.length) {
    if (line.charCodeAt(cursor) === 96 /* ` */) {
      let tickCount = 1;
      while (cursor + tickCount < line.length && line.charCodeAt(cursor + tickCount) === 96) {
        tickCount += 1;
      }
      const closer = line.indexOf("`".repeat(tickCount), cursor + tickCount);
      if (closer === -1) break;
      const closeEnd = closer + tickCount;
      ranges.push({ from: cursor, to: closeEnd });
      cursor = closeEnd;
      continue;
    }
    cursor += 1;
  }
  return ranges;
}

function isInsideInlineCodeOnLine(line: string, index: number): boolean {
  let cursor = 0;
  while (cursor < line.length) {
    if (line.charCodeAt(cursor) === 96 /* ` */) {
      let tickCount = 1;
      while (cursor + tickCount < line.length && line.charCodeAt(cursor + tickCount) === 96) {
        tickCount += 1;
      }
      const closer = line.indexOf("`".repeat(tickCount), cursor + tickCount);
      if (closer === -1) return false;
      const closeEnd = closer + tickCount;
      if (index >= cursor && index < closeEnd) return true;
      cursor = closeEnd;
      continue;
    }
    cursor += 1;
  }
  return false;
}

export interface InlineWrapMatch {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
}

function findEnclosingStarWrap(
  line: string,
  lineStart: number,
  localStart: number,
  localEnd: number,
  kind: "bold" | "italic",
): InlineWrapMatch | null {
  interface StarRun {
    start: number;
    end: number;
    len: number;
    remaining: number;
    canOpen: boolean;
    canClose: boolean;
  }
  const codeRanges = line.includes("`") ? collectInlineCodeRangesOnLine(line) : [];
  let codeRangeIdx = 0;
  const runs: StarRun[] = [];
  let i = 0;
  while (i < line.length) {
    if (line.charCodeAt(i) === 42 /* * */) {
      while (codeRangeIdx < codeRanges.length && codeRanges[codeRangeIdx].to <= i) {
        codeRangeIdx += 1;
      }
      const activeCodeRange = codeRanges[codeRangeIdx];
      if (activeCodeRange !== undefined && i >= activeCodeRange.from && i < activeCodeRange.to) {
        i = activeCodeRange.to;
        continue;
      }
      let j = i + 1;
      while (j < line.length && line.charCodeAt(j) === 42) j += 1;
      if (i === 0 || line.charCodeAt(i - 1) !== 92 /* \ */) {
        const before = i > 0 ? line[i - 1] : " ";
        const after = j < line.length ? line[j] : " ";
        const beforeWs = /\s/.test(before);
        const afterWs = /\s/.test(after);
        const beforePunct = /[\p{P}\p{S}]/u.test(before);
        const afterPunct = /[\p{P}\p{S}]/u.test(after);
        const canOpen = !afterWs && (!afterPunct || beforeWs || beforePunct);
        const canClose = !beforeWs && (!beforePunct || afterWs || afterPunct);
        runs.push({ start: i, end: j, len: j - i, remaining: j - i, canOpen, canClose });
      }
      i = j;
      continue;
    }
    i += 1;
  }

  const pairs: {
    openStart: number;
    openEnd: number;
    closeStart: number;
    closeEnd: number;
    kind: "bold" | "italic";
  }[] = [];
  const stack: StarRun[] = [];

  for (const run of runs) {
    // Only right-flanking runs may close matching openers on the stack.
    if (run.canClose) {
      let sIdx = stack.length - 1;
      while (run.remaining > 0 && sIdx >= 0) {
        const opener = stack[sIdx];
        if (opener.remaining <= 0) {
          sIdx -= 1;
          continue;
        }
        // CommonMark rule 9/10 for intra-word emphasis runs that can both open and close.
        if (
          ((opener.canOpen && opener.canClose) || (run.canOpen && run.canClose)) &&
          (opener.len + run.len) % 3 === 0 &&
          !(opener.len % 3 === 0 && run.len % 3 === 0)
        ) {
          sIdx -= 1;
          continue;
        }
        if (run.remaining >= 2 && opener.remaining >= 2) {
          const closeStart = run.start + (run.len - run.remaining);
          const openEnd = opener.start + opener.remaining;
          pairs.push({
            openStart: openEnd - 2,
            openEnd,
            closeStart,
            closeEnd: closeStart + 2,
            kind: "bold",
          });
          opener.remaining -= 2;
          run.remaining -= 2;
          // Discard any skipped/unmatched openers strictly inside the matched pair.
          stack.length = opener.remaining === 0 ? sIdx : sIdx + 1;
          if (opener.remaining === 0) sIdx -= 1;
        } else if (run.remaining >= 1 && opener.remaining >= 1) {
          const closeStart = run.start + (run.len - run.remaining);
          const openEnd = opener.start + opener.remaining;
          pairs.push({
            openStart: openEnd - 1,
            openEnd,
            closeStart,
            closeEnd: closeStart + 1,
            kind: "italic",
          });
          opener.remaining -= 1;
          run.remaining -= 1;
          // Discard any skipped/unmatched openers strictly inside the matched pair.
          stack.length = opener.remaining === 0 ? sIdx : sIdx + 1;
          if (opener.remaining === 0) sIdx -= 1;
        } else {
          sIdx -= 1;
        }
      }
    }
    if (run.remaining > 0 && run.canOpen) {
      stack.push(run);
    }
  }

  let best: InlineWrapMatch | null = null;
  let bestLen = Infinity;
  for (const pair of pairs) {
    if (pair.kind !== kind) continue;
    if (localStart >= pair.openStart && localEnd <= pair.closeEnd) {
      const spanLen = pair.closeEnd - pair.openStart;
      if (spanLen < bestLen) {
        bestLen = spanLen;
        best = {
          openStart: lineStart + pair.openStart,
          openEnd: lineStart + pair.openEnd,
          closeStart: lineStart + pair.closeStart,
          closeEnd: lineStart + pair.closeEnd,
        };
      }
    }
  }
  return best;
}

export function findEnclosingInlineWrap(
  text: string,
  start: number,
  end: number,
  open: string,
  close: string = open,
): InlineWrapMatch | null {
  const { lineStart, lineEnd } = getSelectedLineRange(text, start, end);
  const line = text.slice(lineStart, lineEnd);
  const localStart = start - lineStart;
  const localEnd = end - lineStart;

  if (open === "**" && close === "**") {
    return findEnclosingStarWrap(line, lineStart, localStart, localEnd, "bold");
  }
  if (open === "*" && close === "*") {
    return findEnclosingStarWrap(line, lineStart, localStart, localEnd, "italic");
  }

  if (open === "`" && close === "`") {
    let cursor = 0;
    while (cursor < line.length) {
      if (line.charCodeAt(cursor) === 96 /* ` */) {
        let tickCount = 1;
        while (cursor + tickCount < line.length && line.charCodeAt(cursor + tickCount) === 96) {
          tickCount += 1;
        }
        const delimiter = "`".repeat(tickCount);
        const closer = line.indexOf(delimiter, cursor + tickCount);
        if (closer === -1) return null;
        const closeEnd = closer + tickCount;
        if (localStart >= cursor && localEnd <= closeEnd) {
          return {
            openStart: lineStart + cursor,
            openEnd: lineStart + cursor + tickCount,
            closeStart: lineStart + closer,
            closeEnd: lineStart + closeEnd,
          };
        }
        cursor = closeEnd;
        continue;
      }
      cursor += 1;
    }
    return null;
  }

  let best: InlineWrapMatch | null = null;
  let bestLen = Infinity;
  let searchFrom = 0;
  while (searchFrom < line.length) {
    const openPos = line.indexOf(open, searchFrom);
    if (openPos === -1) break;
    if (isInsideInlineCodeOnLine(line, openPos)) {
      searchFrom = openPos + open.length;
      continue;
    }
    let closePos = line.indexOf(close, openPos + open.length);
    while (closePos !== -1 && isInsideInlineCodeOnLine(line, closePos)) {
      closePos = line.indexOf(close, closePos + close.length);
    }
    if (closePos === -1) break;
    const closeEnd = closePos + close.length;
    if (localStart >= openPos && localEnd <= closeEnd) {
      const spanLen = closeEnd - openPos;
      if (spanLen < bestLen) {
        bestLen = spanLen;
        best = {
          openStart: lineStart + openPos,
          openEnd: lineStart + openPos + open.length,
          closeStart: lineStart + closePos,
          closeEnd: lineStart + closeEnd,
        };
      }
    }
    searchFrom = closeEnd;
  }
  return best;
}

function isWrappedWith(
  text: string,
  start: number,
  end: number,
  open: string,
  close: string = open,
): boolean {
  if (findEnclosingInlineWrap(text, start, end, open, close) !== null) {
    return true;
  }
  const hasOuter =
    start >= open.length &&
    text.slice(start - open.length, start) === open &&
    text.slice(end, end + close.length) === close;
  if (hasOuter) return true;

  const selected = text.slice(start, end);
  return (
    selected.length >= open.length + close.length &&
    selected.startsWith(open) &&
    selected.endsWith(close)
  );
}

interface EnclosingFencedCodeBlock {
  openLineStart: number;
  openLineEnd: number;
  closeLineStart: number;
  closeLineEnd: number;
}

function getLineFenceInfo(line: string): { char: "`" | "~"; len: number } | null {
  let i = 0;
  while (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) {
    i += 1;
  }
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (i + len < line.length && line[i + len] === ch) len += 1;
  return len >= 3 ? { char: ch, len } : null;
}

function findEnclosingFencedCodeBlock(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): EnclosingFencedCodeBlock | null {
  if (!text.includes("```") && !text.includes("~~~")) return null;
  let lineStart = 0;
  let open: { char: "`" | "~"; len: number; lineStart: number; lineEnd: number } | null = null;

  while (lineStart <= text.length) {
    const nextNewline = text.indexOf("\n", lineStart);
    const lineEnd = nextNewline === -1 ? text.length : nextNewline;
    const line = text.slice(lineStart, lineEnd);
    const fence = getLineFenceInfo(line);

    if (open) {
      const isClosing =
        fence !== null &&
        fence.char === open.char &&
        fence.len >= open.len &&
        line.trim() === fence.char.repeat(fence.len);
      if (isClosing) {
        if (selectionStart >= open.lineStart && selectionEnd <= lineEnd) {
          return {
            openLineStart: open.lineStart,
            openLineEnd: open.lineEnd,
            closeLineStart: lineStart,
            closeLineEnd: lineEnd,
          };
        }
        open = null;
      }
    } else if (fence !== null) {
      open = { char: fence.char, len: fence.len, lineStart, lineEnd };
    }

    if (nextNewline === -1) break;
    lineStart = nextNewline + 1;
  }

  return null;
}

export function inspectSourceSelection(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  options?: { isCodeBlock?: boolean },
): SourceSelectionState {
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const lines = text.slice(lineStart, lineEnd).split("\n");
  const firstLine = lines[0] ?? "";
  const headingMatch = /^(#{1,6})\s+/.exec(firstLine);
  const headingValue = headingMatch ? String(headingMatch[1].length) : "paragraph";

  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  const checkLines = nonEmptyLines.length > 0 ? nonEmptyLines : lines;

  const taskList = checkLines.every((line) => /^\s*[-*+]\s+\[[ xX]\]\s+/.test(line));
  const bulletList =
    !taskList && checkLines.every((line) => /^\s*[-*+]\s+(?!\[[ xX]\])/.test(line));
  const orderedList = checkLines.every((line) => /^\s*\d+\.\s+/.test(line));
  const blockquote = checkLines.every((line) => /^\s*>\s?/.test(line));
  const codeBlock =
    options?.isCodeBlock !== undefined
      ? options.isCodeBlock
      : findEnclosingFencedCodeBlock(text, selectionStart, selectionEnd) !== null;

  const bold = isWrappedWith(text, selectionStart, selectionEnd, "**");
  const italic = isWrappedWith(text, selectionStart, selectionEnd, "*");
  const strike = isWrappedWith(text, selectionStart, selectionEnd, "~~");
  const underline = isWrappedWith(text, selectionStart, selectionEnd, "<u>", "</u>");
  const code = isWrappedWith(text, selectionStart, selectionEnd, "`");
  const linkMatch = findLinkAtPosition(text, selectionStart, selectionEnd);
  const footnoteRefMatch = findFootnoteRefAtPosition(text, selectionStart, selectionEnd);

  return {
    headingValue,
    activeMarks: {
      bold,
      italic,
      strike,
      underline,
      code,
      blockquote,
      codeBlock,
      link: linkMatch !== null,
      footnote: footnoteRefMatch !== null,
      bulletList,
      orderedList,
      taskList,
    },
    linkMatch,
    footnoteRefMatch,
  };
}

export function toggleSourceInlineWrap(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  open: string,
  close: string = open,
): SourceTextEditResult {
  const enclosing = findEnclosingInlineWrap(text, selectionStart, selectionEnd, open, close);
  if (enclosing) {
    const openLen = enclosing.openEnd - enclosing.openStart;
    const closeLen = enclosing.closeEnd - enclosing.closeStart;
    const nextText =
      text.slice(0, enclosing.openStart) +
      text.slice(enclosing.openEnd, enclosing.closeStart) +
      text.slice(enclosing.closeEnd);
    const mapPos = (pos: number) => {
      if (pos <= enclosing.openStart) return pos;
      if (pos <= enclosing.openEnd) return enclosing.openStart;
      if (pos <= enclosing.closeStart) return pos - openLen;
      if (pos <= enclosing.closeEnd) return enclosing.closeStart - openLen;
      return pos - openLen - closeLen;
    };
    return {
      text: nextText,
      selectionStart: mapPos(selectionStart),
      selectionEnd: mapPos(selectionEnd),
    };
  }

  if (
    selectionStart >= open.length &&
    text.slice(selectionStart - open.length, selectionStart) === open &&
    text.slice(selectionEnd, selectionEnd + close.length) === close
  ) {
    const nextText =
      text.slice(0, selectionStart - open.length) +
      text.slice(selectionStart, selectionEnd) +
      text.slice(selectionEnd + close.length);
    return {
      text: nextText,
      selectionStart: selectionStart - open.length,
      selectionEnd: selectionEnd - open.length,
    };
  }

  const selected = text.slice(selectionStart, selectionEnd);
  if (
    selected.length >= open.length + close.length &&
    selected.startsWith(open) &&
    selected.endsWith(close)
  ) {
    const unwrapped = selected.slice(open.length, selected.length - close.length);
    const nextText = text.slice(0, selectionStart) + unwrapped + text.slice(selectionEnd);
    return {
      text: nextText,
      selectionStart,
      selectionEnd: selectionStart + unwrapped.length,
    };
  }

  const nextText =
    text.slice(0, selectionStart) + open + selected + close + text.slice(selectionEnd);
  return {
    text: nextText,
    selectionStart: selectionStart + open.length,
    selectionEnd: selectionEnd + open.length,
  };
}

export function setSourceHeading(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  value: string,
): SourceTextEditResult {
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const lines = text.slice(lineStart, lineEnd).split("\n");
  const level = value === "paragraph" ? 0 : Number.parseInt(value, 10);
  const prefix = level >= 1 && level <= 6 ? `${"#".repeat(level)} ` : "";

  const nextLines = lines.map((line) => {
    const stripped = line.replace(/^#{1,6}\s+/, "");
    return prefix ? `${prefix}${stripped}` : stripped;
  });

  const replacement = nextLines.join("\n");
  const nextText = text.slice(0, lineStart) + replacement + text.slice(lineEnd);
  const delta = replacement.length - (lineEnd - lineStart);
  const nextStart =
    selectionStart === selectionEnd ? Math.max(lineStart, selectionStart + delta) : lineStart;
  const nextEnd = selectionStart === selectionEnd ? nextStart : lineStart + replacement.length;

  return {
    text: nextText,
    selectionStart: nextStart,
    selectionEnd: nextEnd,
  };
}

export function toggleSourceLinePrefix(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  kind: "blockquote" | "bulletList" | "orderedList" | "taskList",
): SourceTextEditResult {
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const lines = text.slice(lineStart, lineEnd).split("\n");
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  const checkLines = nonEmptyLines.length > 0 ? nonEmptyLines : lines;

  const isTargetLine = (line: string) => {
    switch (kind) {
      case "blockquote":
        return /^\s*>\s?/.test(line);
      case "taskList":
        return /^\s*[-*+]\s+\[[ xX]\]\s+/.test(line);
      case "bulletList":
        return /^\s*[-*+]\s+(?!\[[ xX]\])/.test(line);
      case "orderedList":
        return /^\s*\d+\.\s+/.test(line);
    }
  };

  const shouldRemove = checkLines.every(isTargetLine);
  let orderedIndex = 1;

  const nextLines = lines.map((line) => {
    const indentMatch = /^(\s*)/.exec(line);
    const indent = indentMatch ? indentMatch[1] : "";
    const rest = line.slice(indent.length);

    if (shouldRemove) {
      switch (kind) {
        case "blockquote":
          return `${indent}${rest.replace(/^>\s?/, "")}`;
        case "taskList":
          return `${indent}${rest.replace(/^[-*+]\s+\[[ xX]\]\s+/, "")}`;
        case "bulletList":
          return `${indent}${rest.replace(/^[-*+]\s+/, "")}`;
        case "orderedList":
          return `${indent}${rest.replace(/^\d+\.\s+/, "")}`;
      }
    }

    if (kind === "blockquote") {
      return `${indent}> ${rest}`;
    }

    const strippedList = rest
      .replace(/^[-*+]\s+\[[ xX]\]\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "");

    if (kind === "taskList") {
      return `${indent}- [ ] ${strippedList}`;
    }
    if (kind === "bulletList") {
      return `${indent}- ${strippedList}`;
    }
    const numbered = `${indent}${orderedIndex}. ${strippedList}`;
    orderedIndex += 1;
    return numbered;
  });

  const replacement = nextLines.join("\n");
  const nextText = text.slice(0, lineStart) + replacement + text.slice(lineEnd);
  const delta = replacement.length - (lineEnd - lineStart);
  const nextStart =
    selectionStart === selectionEnd ? Math.max(lineStart, selectionStart + delta) : lineStart;
  const nextEnd = selectionStart === selectionEnd ? nextStart : lineStart + replacement.length;

  return {
    text: nextText,
    selectionStart: nextStart,
    selectionEnd: nextEnd,
  };
}

export function toggleSourceCodeBlock(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): SourceTextEditResult {
  const enclosing = findEnclosingFencedCodeBlock(text, selectionStart, selectionEnd);
  if (enclosing) {
    const openRemoveEnd = Math.min(text.length, enclosing.openLineEnd + 1);
    const isEmptyBlock = enclosing.openLineEnd + 1 === enclosing.closeLineStart;
    if (isEmptyBlock) {
      const nextText = text.slice(0, enclosing.openLineStart) + text.slice(enclosing.closeLineEnd);
      return {
        text: nextText,
        selectionStart: enclosing.openLineStart,
        selectionEnd: enclosing.openLineStart,
      };
    }

    const closeRemoveStart = Math.max(openRemoveEnd, enclosing.closeLineStart - 1);
    const openRemovedLen = openRemoveEnd - enclosing.openLineStart;
    const inner = text.slice(openRemoveEnd, closeRemoveStart);
    const nextText =
      text.slice(0, enclosing.openLineStart) + inner + text.slice(enclosing.closeLineEnd);

    const mapPos = (pos: number) => {
      if (pos <= enclosing.openLineStart) return pos;
      if (pos <= openRemoveEnd) return enclosing.openLineStart;
      if (pos <= closeRemoveStart) return pos - openRemovedLen;
      return enclosing.openLineStart + inner.length;
    };

    return {
      text: nextText,
      selectionStart: mapPos(selectionStart),
      selectionEnd: mapPos(selectionEnd),
    };
  }

  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const block = text.slice(lineStart, lineEnd);
  const wrapped = `\`\`\`\n${block}\n\`\`\``;
  const nextText = text.slice(0, lineStart) + wrapped + text.slice(lineEnd);
  return {
    text: nextText,
    selectionStart: lineStart + 4,
    selectionEnd: lineStart + 4 + block.length,
  };
}

export function indentSourceLines(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): SourceTextEditResult {
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const lines = text.slice(lineStart, lineEnd).split("\n");
  const replacement = lines.map((line) => `  ${line}`).join("\n");
  const nextText = text.slice(0, lineStart) + replacement + text.slice(lineEnd);
  return {
    text: nextText,
    selectionStart: selectionStart + 2,
    selectionEnd: selectionEnd + lines.length * 2,
  };
}

export function outdentSourceLines(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): SourceTextEditResult {
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const lines = text.slice(lineStart, lineEnd).split("\n");
  let firstLineRemoved = 0;
  let totalRemoved = 0;

  const nextLines = lines.map((line, index) => {
    let removed = 0;
    if (line.startsWith("\t")) {
      removed = 1;
    } else if (line.startsWith("  ")) {
      removed = 2;
    } else if (line.startsWith(" ")) {
      removed = 1;
    }
    if (index === 0) firstLineRemoved = removed;
    totalRemoved += removed;
    return line.slice(removed);
  });

  if (totalRemoved === 0) {
    return { text, selectionStart, selectionEnd };
  }

  const replacement = nextLines.join("\n");
  const nextText = text.slice(0, lineStart) + replacement + text.slice(lineEnd);
  return {
    text: nextText,
    selectionStart: Math.max(lineStart, selectionStart - firstLineRemoved),
    selectionEnd: Math.max(lineStart, selectionEnd - totalRemoved),
  };
}

export function applySourceLink(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  href: string,
): SourceTextEditResult {
  const trimmedHref = href.trim();
  const existingLink = findLinkAtPosition(text, selectionStart, selectionEnd);

  if (existingLink) {
    if (!trimmedHref) {
      const nextText =
        text.slice(0, existingLink.start) + existingLink.label + text.slice(existingLink.end);
      return {
        text: nextText,
        selectionStart: existingLink.start,
        selectionEnd: existingLink.start + existingLink.label.length,
      };
    }

    const updated = `[${existingLink.label}](${trimmedHref})`;
    const nextText = text.slice(0, existingLink.start) + updated + text.slice(existingLink.end);
    return {
      text: nextText,
      selectionStart: existingLink.start + 1,
      selectionEnd: existingLink.start + 1 + existingLink.label.length,
    };
  }

  if (!trimmedHref) {
    return { text, selectionStart, selectionEnd };
  }

  const selected = text.slice(selectionStart, selectionEnd);
  const label = selected || trimmedHref;
  const inserted = `[${label}](${trimmedHref})`;
  const nextText = text.slice(0, selectionStart) + inserted + text.slice(selectionEnd);
  return {
    text: nextText,
    selectionStart: selectionStart + 1,
    selectionEnd: selectionStart + 1 + label.length,
  };
}

export function insertSourceFootnote(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  rawLabel: string,
  rawContent: string,
): SourceTextEditResult {
  const label = rawLabel.trim().replace(/\s+/g, "-");
  if (!label) {
    return { text, selectionStart, selectionEnd };
  }

  const existingRef = findFootnoteRefAtPosition(text, selectionStart, selectionEnd);
  const replaceStart = existingRef ? existingRef.start : selectionStart;
  const replaceEnd = existingRef ? existingRef.end : selectionEnd;
  const oldLabel = existingRef?.label ?? label;

  const refText = `[^${label}]`;
  let nextText = text.slice(0, replaceStart) + refText + text.slice(replaceEnd);
  const nextPos = replaceStart + refText.length;

  const trimmedContent = rawContent.trim();
  const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const newDefRegex = new RegExp(`^\\[\\^${escapeRegex(label)}\\]:.*$`, "m");
  const oldDefRegex = new RegExp(`^\\[\\^${escapeRegex(oldLabel)}\\]:.*$`, "m");
  const oldRefRegex = new RegExp(`\\[\\^${escapeRegex(oldLabel)}\\](?!:)`);
  const hasRemainingOldRef = oldLabel !== label && oldRefRegex.test(nextText);

  if (trimmedContent) {
    if (newDefRegex.test(nextText)) {
      nextText = nextText.replace(newDefRegex, `[^${label}]: ${trimmedContent}`);
    } else if (
      existingRef &&
      oldLabel !== label &&
      !hasRemainingOldRef &&
      oldDefRegex.test(nextText)
    ) {
      nextText = nextText.replace(oldDefRegex, `[^${label}]: ${trimmedContent}`);
    } else {
      const separator = nextText.endsWith("\n\n") ? "" : nextText.endsWith("\n") ? "\n" : "\n\n";
      nextText = `${nextText}${separator}[^${label}]: ${trimmedContent}`;
    }
  }

  return {
    text: nextText,
    selectionStart: nextPos,
    selectionEnd: nextPos,
  };
}

export function toggleSourceLinkInline(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): SourceTextEditResult {
  const existingLink = findLinkAtPosition(text, selectionStart, selectionEnd);
  if (existingLink) {
    const nextText =
      text.slice(0, existingLink.start) + existingLink.label + text.slice(existingLink.end);
    return {
      text: nextText,
      selectionStart: existingLink.start,
      selectionEnd: existingLink.start + existingLink.label.length,
    };
  }

  if (selectionEnd > selectionStart) {
    const selected = text.slice(selectionStart, selectionEnd);
    const inserted = `[${selected}]()`;
    const nextText = text.slice(0, selectionStart) + inserted + text.slice(selectionEnd);
    const urlCaret = selectionStart + 1 + selected.length + 2;
    return {
      text: nextText,
      selectionStart: urlCaret,
      selectionEnd: urlCaret,
    };
  }

  const inserted = "[]()";
  const nextText = text.slice(0, selectionStart) + inserted + text.slice(selectionEnd);
  const labelCaret = selectionStart + 1;
  return {
    text: nextText,
    selectionStart: labelCaret,
    selectionEnd: labelCaret,
  };
}

function findFootnoteDefEndOutsideCode(text: string, label: string): number | null {
  const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const defRegex = new RegExp(`^\\[\\^${escapeRegex(label)}\\]:[ \\t]*.*$`);
  const lines = text.split("\n");
  let offset = 0;
  let fence: { char: "`" | "~"; len: number } | null = null;

  for (const line of lines) {
    const trimmedMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        trimmedMatch &&
        trimmedMatch[1][0] === fence.char &&
        trimmedMatch[1].length >= fence.len &&
        /^\s*$/.test(trimmedMatch[2])
      ) {
        fence = null;
      }
      offset += line.length + 1;
      continue;
    }
    if (trimmedMatch) {
      const markerChar = trimmedMatch[1][0] as "`" | "~";
      const info = trimmedMatch[2];
      // Per CommonMark, backtick info strings cannot contain backticks.
      if (markerChar !== "`" || !info.includes("`")) {
        fence = { char: markerChar, len: trimmedMatch[1].length };
        offset += line.length + 1;
        continue;
      }
    }
    if (defRegex.test(line)) {
      return offset + line.length;
    }
    offset += line.length + 1;
  }

  return null;
}

export function insertSourceFootnoteInline(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  rawLabel: string,
): SourceTextEditResult {
  const existingRef = findFootnoteRefAtPosition(text, selectionStart, selectionEnd);

  if (existingRef) {
    const endOfDef = findFootnoteDefEndOutsideCode(text, existingRef.label);
    if (endOfDef !== null) {
      return { text, selectionStart: endOfDef, selectionEnd: endOfDef };
    }
    const separator =
      text.length === 0 ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    const defPrefix = `[^${existingRef.label}]: `;
    const nextText = `${text}${separator}${defPrefix}`;
    return { text: nextText, selectionStart: nextText.length, selectionEnd: nextText.length };
  }

  const label = rawLabel.trim().replace(/\s+/g, "-");
  if (!label) {
    return { text, selectionStart, selectionEnd };
  }

  const insertPos = selectionEnd > selectionStart ? selectionEnd : selectionStart;
  const refText = `[^${label}]`;
  let nextText = text.slice(0, insertPos) + refText + text.slice(insertPos);

  const existingDefEnd = findFootnoteDefEndOutsideCode(nextText, label);
  if (existingDefEnd !== null) {
    return { text: nextText, selectionStart: existingDefEnd, selectionEnd: existingDefEnd };
  }

  const separator =
    nextText.length === 0
      ? ""
      : nextText.endsWith("\n\n")
        ? ""
        : nextText.endsWith("\n")
          ? "\n"
          : "\n\n";
  const defPrefix = `[^${label}]: `;
  nextText = `${nextText}${separator}${defPrefix}`;
  return {
    text: nextText,
    selectionStart: nextText.length,
    selectionEnd: nextText.length,
  };
}
