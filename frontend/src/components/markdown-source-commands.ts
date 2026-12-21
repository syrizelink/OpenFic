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
  getFootnoteContext: () => {
    isEditing: boolean;
    initialLabel: string;
    initialContent: string;
    maxNumber: number;
  };
  insertFootnote: (label: string, content: string) => void;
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

function isWrappedWith(
  text: string,
  start: number,
  end: number,
  open: string,
  close: string = open,
): boolean {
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

function isInsideFencedCodeBlock(text: string, position: number): boolean {
  if (position <= 0 || !text.includes("```")) return false;
  let inside = false;
  let lineStart = 0;
  while (lineStart < position) {
    const nextNewline = text.indexOf("\n", lineStart);
    if (nextNewline === -1 || nextNewline >= position) break;
    // Skip leading whitespace without slicing the whole line.
    let cursor = lineStart;
    while (cursor < nextNewline) {
      const code = text.charCodeAt(cursor);
      if (code !== 32 && code !== 9) break;
      cursor += 1;
    }
    if (
      cursor + 2 < nextNewline &&
      text.charCodeAt(cursor) === 96 &&
      text.charCodeAt(cursor + 1) === 96 &&
      text.charCodeAt(cursor + 2) === 96
    ) {
      inside = !inside;
    }
    lineStart = nextNewline + 1;
  }
  return inside;
}

export function inspectSourceSelection(
  text: string,
  selectionStart: number,
  selectionEnd: number,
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
    isInsideFencedCodeBlock(text, selectionStart) ||
    (lines.length >= 2 && /^\s*```/.test(lines[0]) && /^\s*```\s*$/.test(lines[lines.length - 1]));

  const bold = isWrappedWith(text, selectionStart, selectionEnd, "**");
  const italic =
    isWrappedWith(text, selectionStart, selectionEnd, "***") ||
    (!bold && isWrappedWith(text, selectionStart, selectionEnd, "*"));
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
  const { lineStart, lineEnd } = getSelectedLineRange(text, selectionStart, selectionEnd);
  const block = text.slice(lineStart, lineEnd);
  const lines = block.split("\n");

  if (
    lines.length >= 2 &&
    /^\s*```/.test(lines[0]) &&
    /^\s*```\s*$/.test(lines[lines.length - 1])
  ) {
    const inner = lines.slice(1, -1).join("\n");
    const nextText = text.slice(0, lineStart) + inner + text.slice(lineEnd);
    return {
      text: nextText,
      selectionStart: lineStart,
      selectionEnd: lineStart + inner.length,
    };
  }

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
