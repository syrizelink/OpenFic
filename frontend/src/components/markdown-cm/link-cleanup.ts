import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, type Extension, type Text } from "@codemirror/state";

import { remoteSyncAnnotation } from "./content-limit";

interface LineLinkSpan {
  start: number;
  end: number;
  labelStart: number;
  labelEnd: number;
}

function findLinkLabelEnd(doc: Text, linkFrom: number, linkTo: number): number {
  const raw = doc.sliceString(linkFrom, linkTo);
  let i = 1;
  let depth = 1;
  while (i < raw.length && depth > 0) {
    const ch = raw.charCodeAt(i);
    if (ch === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 91 /* [ */) depth += 1;
    else if (ch === 93 /* ] */) depth -= 1;
    if (depth > 0) i += 1;
  }
  return depth === 0 ? linkFrom + i : -1;
}

function collectLineLinksFromSyntaxTree(
  state: EditorState,
  lineFrom: number,
  lineTo: number,
): LineLinkSpan[] {
  const doc = state.doc;
  const tree = ensureSyntaxTree(state, Math.min(lineTo, doc.length), 50) ?? syntaxTree(state);
  const spans: LineLinkSpan[] = [];

  tree.iterate({
    from: lineFrom,
    to: lineTo,
    enter(node) {
      const { name, from, to } = node;
      if (name === "FencedCode" || name === "CodeBlock" || name === "InlineCode") {
        return false;
      }
      if (name !== "Link") return undefined;
      if (from < lineFrom || to > lineTo) return false;
      // Ignore image links (`![alt](src)`).
      if (from > 0 && doc.sliceString(from - 1, from) === "!") return false;
      // Only treat inline `[label](dest)` and reference `[label][ref]` / `[label][]` shells.
      const labelEnd = findLinkLabelEnd(doc, from, to);
      if (labelEnd === -1 || labelEnd >= to) return false;
      const nextCh = doc.sliceString(labelEnd + 1, labelEnd + 2);
      if (nextCh !== "(" && nextCh !== "[") return false;
      spans.push({
        start: from,
        end: to,
        labelStart: from + 1,
        labelEnd,
      });
      return false;
    },
  });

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
      if (!startLine.text.includes("[") || !startLine.text.includes("]")) return;

      const links = collectLineLinksFromSyntaxTree(tr.startState, startLine.from, startLine.to);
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
