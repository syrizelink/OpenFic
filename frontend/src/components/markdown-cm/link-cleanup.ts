import { EditorState, type Extension } from "@codemirror/state";

import { remoteSyncAnnotation } from "./content-limit";

interface LineLinkSpan {
  start: number;
  end: number;
  labelStart: number;
  labelEnd: number;
}

function collectLineLinks(lineText: string, lineFrom: number): LineLinkSpan[] {
  const spans: LineLinkSpan[] = [];
  let cursor = 0;

  while (cursor < lineText.length) {
    // Skip inline code spans so literal `[a](b)` inside backticks isn't touched.
    if (lineText.charCodeAt(cursor) === 96 /* ` */) {
      let ticks = 1;
      while (cursor + ticks < lineText.length && lineText.charCodeAt(cursor + ticks) === 96) {
        ticks += 1;
      }
      const closer = lineText.indexOf("`".repeat(ticks), cursor + ticks);
      if (closer === -1) break;
      cursor = closer + ticks;
      continue;
    }

    if (lineText.charCodeAt(cursor) === 91 /* [ */) {
      const isEscaped = cursor > 0 && lineText.charCodeAt(cursor - 1) === 92 /* \ */;
      const isImage = cursor > 0 && lineText.charCodeAt(cursor - 1) === 33 /* ! */;
      const isFootnote =
        cursor + 1 < lineText.length && lineText.charCodeAt(cursor + 1) === 94 /* ^ */;
      if (isEscaped || isImage || isFootnote) {
        cursor += 1;
        continue;
      }

      // Find matching unescaped `]`.
      let closeBracket = cursor + 1;
      let depth = 1;
      while (closeBracket < lineText.length && depth > 0) {
        const ch = lineText.charCodeAt(closeBracket);
        if (ch === 92) {
          closeBracket += 2;
          continue;
        }
        if (ch === 91) depth += 1;
        else if (ch === 93) depth -= 1;
        if (depth > 0) closeBracket += 1;
      }

      if (depth !== 0 || closeBracket >= lineText.length) {
        cursor += 1;
        continue;
      }

      const nextCh = lineText.charCodeAt(closeBracket + 1);
      // Inline link: [label](destination)
      if (nextCh === 40 /* ( */) {
        let closeParen = closeBracket + 2;
        let parenDepth = 1;
        while (closeParen < lineText.length && parenDepth > 0) {
          const ch = lineText.charCodeAt(closeParen);
          if (ch === 92) {
            closeParen += 2;
            continue;
          }
          if (ch === 40) parenDepth += 1;
          else if (ch === 41) parenDepth -= 1;
          if (parenDepth > 0) closeParen += 1;
        }
        if (parenDepth === 0) {
          spans.push({
            start: lineFrom + cursor,
            end: lineFrom + closeParen + 1,
            labelStart: lineFrom + cursor + 1,
            labelEnd: lineFrom + closeBracket,
          });
          cursor = closeParen + 1;
          continue;
        }
      }

      // Reference link: [label][ref] or [label][]
      if (nextCh === 91 /* [ */) {
        const closeRef = lineText.indexOf("]", closeBracket + 2);
        if (closeRef !== -1 && !lineText.slice(closeBracket + 2, closeRef).includes("[")) {
          spans.push({
            start: lineFrom + cursor,
            end: lineFrom + closeRef + 1,
            labelStart: lineFrom + cursor + 1,
            labelEnd: lineFrom + closeBracket,
          });
          cursor = closeRef + 1;
          continue;
        }
      }
    }

    cursor += 1;
  }

  return spans;
}

/**
 * Port of Winc's `expand_deleted_links`:
 * When a user deletes ALL visible label characters of a Markdown link
 * (`[label](url)`, `[label][ref]`, or `[label][]`), expand the deletion to
 * include the hidden link shell so no empty `[](url)` skeleton remains.
 */
export function createLinkCleanupExtension(): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged) return tr;
    if (tr.annotation(remoteSyncAnnotation)) return tr;
    if (tr.isUserEvent("undo") || tr.isUserEvent("redo") || tr.isUserEvent("input.complete")) {
      return tr;
    }
    if (
      !tr.isUserEvent("delete") &&
      !tr.isUserEvent("delete.backward") &&
      !tr.isUserEvent("delete.forward") &&
      !tr.isUserEvent("delete.selection") &&
      !tr.isUserEvent("delete.cut")
    ) {
      return tr;
    }

    const expansions: Array<{ from: number; to: number }> = [];
    let hasExpansion = false;

    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (toA <= fromA || inserted.length > 0) return;

      const doc = tr.startState.doc;
      const startLine = doc.lineAt(fromA);
      const endLine = doc.lineAt(toA);
      // Only expand within single-line deletions so multi-line block edits stay predictable.
      if (startLine.number !== endLine.number) return;

      const links = collectLineLinks(startLine.text, startLine.from);
      if (links.length === 0) return;

      for (const link of links) {
        if (link.labelEnd <= link.labelStart) continue;
        // User deleted the entire visible label (and possibly touched surrounding hidden syntax),
        // without deleting the entire outer link already.
        const coversAllVisibleText = fromA <= link.labelStart && toA >= link.labelEnd;
        const alreadyCoversShell = fromA <= link.start && toA >= link.end;
        if (coversAllVisibleText && !alreadyCoversShell) {
          expansions.push({ from: link.start, to: link.end });
          hasExpansion = true;
        }
      }
    });

    if (!hasExpansion) return tr;

    const specs: Array<{ from: number; to: number; insert: string }> = [];
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      let nextFrom = fromA;
      let nextTo = toA;
      for (const exp of expansions) {
        if (nextFrom <= exp.to && nextTo >= exp.from) {
          nextFrom = Math.min(nextFrom, exp.from);
          nextTo = Math.max(nextTo, exp.to);
        }
      }
      specs.push({ from: nextFrom, to: nextTo, insert: inserted.toString() });
    });

    // Merge overlapping expanded ranges.
    specs.sort((a, b) => a.from - b.from || a.to - b.to);
    const merged: typeof specs = [];
    for (const spec of specs) {
      const prev = merged[merged.length - 1];
      if (prev && spec.from <= prev.to) {
        prev.to = Math.max(prev.to, spec.to);
        prev.insert += spec.insert;
      } else {
        merged.push({ ...spec });
      }
    }

    const changeSet = tr.startState.changes(merged);
    const nextCursor = Math.min(
      merged.length > 0 ? merged[0].from : (tr.selection?.main.head ?? 0),
      changeSet.newLength,
    );

    return {
      changes: changeSet,
      selection: { anchor: nextCursor, head: nextCursor },
      scrollIntoView: tr.scrollIntoView,
      userEvent: "delete",
    };
  });
}
