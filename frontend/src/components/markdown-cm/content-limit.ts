import { Annotation, EditorState, StateField, type Extension } from "@codemirror/state";

import {
  getEditorContentLimit,
  MAX_EDITOR_CONTENT_CHARACTERS,
  MAX_EDITOR_CONTENT_LINES,
} from "@/lib/editor-content-limits";

export const remoteSyncAnnotation = Annotation.define<boolean>();

// Extra line separators counted by `getEditorContentLimit` beyond CM6's `\n`/`\r`/`\r\n`.
function isExtraLineSeparatorCode(code: number): boolean {
  return (
    code === 0x000b ||
    code === 0x000c ||
    code === 0x001c ||
    code === 0x001d ||
    code === 0x001e ||
    code === 0x0085 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function countExtraLineSeparators(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (isExtraLineSeparatorCode(text.charCodeAt(i))) {
      count += 1;
    }
  }
  return count;
}

const extraLineSeparatorCountField = StateField.define<number>({
  create: (state) => countExtraLineSeparators(state.doc.toString()),
  update(prev, tr) {
    if (!tr.docChanged) return prev;
    let delta = 0;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (toA > fromA) {
        delta -= countExtraLineSeparators(tr.startState.doc.sliceString(fromA, toA));
      }
      if (inserted.length > 0) {
        delta += countExtraLineSeparators(inserted.toString());
      }
    });
    return Math.max(0, prev + delta);
  },
});

export function createContentLimitExtension(
  onLimitExceeded?: (content: string) => void,
): Extension {
  return [
    extraLineSeparatorCountField,
    EditorState.transactionFilter.of((tr) => {
      if (!tr.docChanged) return tr;
      if (tr.annotation(remoteSyncAnnotation)) return tr;

      let nextExtraCount = tr.startState.field(extraLineSeparatorCountField);
      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        if (toA > fromA) {
          nextExtraCount -= countExtraLineSeparators(tr.startState.doc.sliceString(fromA, toA));
        }
        if (inserted.length > 0) {
          nextExtraCount += countExtraLineSeparators(inserted.toString());
        }
      });

      if (
        nextExtraCount <= 0 &&
        tr.newDoc.length <= MAX_EDITOR_CONTENT_CHARACTERS * 0.9 &&
        tr.newDoc.lines <= MAX_EDITOR_CONTENT_LINES * 0.9
      ) {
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
    }),
  ];
}
