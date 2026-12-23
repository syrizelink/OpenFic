import { StateEffect, StateField, type Range } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

import type { SearchMatchRange } from "../search-and-replace";

export interface SearchHighlightPayload {
  matches: readonly SearchMatchRange[];
  currentIndex: number;
}

export const setSearchHighlightEffect = StateEffect.define<SearchHighlightPayload>();

const normalMatchMark = Decoration.mark({ class: "search-result" });
const currentMatchMark = Decoration.mark({
  class: "search-result search-result-current",
  attributes: { "data-search-current": "true" },
});

function buildSearchDecorations(
  docLength: number,
  matches: readonly SearchMatchRange[],
  currentIndex: number,
): DecorationSet {
  if (matches.length === 0) return Decoration.none;
  const clampedIndex = Math.min(Math.max(0, currentIndex), matches.length - 1);
  const ranges: Range<Decoration>[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const from = Math.max(0, Math.min(match.from, docLength));
    const to = Math.max(from, Math.min(match.to, docLength));
    if (to <= from) continue;
    ranges.push((i === clampedIndex ? currentMatchMark : normalMatchMark).range(from, to));
  }
  return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
}

export const searchHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = tr.docChanged ? decorations.map(tr.changes) : decorations;
    for (const effect of tr.effects) {
      if (effect.is(setSearchHighlightEffect)) {
        next = buildSearchDecorations(
          tr.state.doc.length,
          effect.value.matches,
          effect.value.currentIndex,
        );
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});
