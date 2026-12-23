import { Annotation, EditorState, type Extension } from "@codemirror/state";

import {
  getEditorContentLimit,
  MAX_EDITOR_CONTENT_CHARACTERS,
  MAX_EDITOR_CONTENT_LINES,
} from "@/lib/editor-content-limits";

export const remoteSyncAnnotation = Annotation.define<boolean>();

export function createContentLimitExtension(
  onLimitExceeded?: (content: string) => void,
): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged) return tr;
    if (tr.annotation(remoteSyncAnnotation)) return tr;

    const safeFastBound = Math.min(MAX_EDITOR_CONTENT_CHARACTERS, MAX_EDITOR_CONTENT_LINES) * 0.7;
    if (tr.newDoc.length <= safeFastBound && tr.newDoc.lines <= MAX_EDITOR_CONTENT_LINES * 0.7) {
      return tr;
    }

    const nextText = tr.newDoc.toString();
    const nextLimit = getEditorContentLimit(nextText);
    if (nextLimit.isWithinLimit) return tr;

    const prevText = tr.startState.doc.toString();
    const prevLimit = getEditorContentLimit(prevText);
    const reducesLines = nextLimit.lineCount < prevLimit.lineCount;
    const reducesChars = nextLimit.characterCount < prevLimit.characterCount;

    if (
      (prevLimit.characterCount > MAX_EDITOR_CONTENT_CHARACTERS &&
        reducesChars &&
        nextLimit.lineCount <= Math.max(prevLimit.lineCount, MAX_EDITOR_CONTENT_LINES)) ||
      (prevLimit.lineCount > MAX_EDITOR_CONTENT_LINES &&
        reducesLines &&
        nextLimit.characterCount <=
          Math.max(prevLimit.characterCount, MAX_EDITOR_CONTENT_CHARACTERS))
    ) {
      return tr;
    }

    onLimitExceeded?.(nextText);
    return [];
  });
}
