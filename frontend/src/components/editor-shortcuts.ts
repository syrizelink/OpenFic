import { Extension } from "@tiptap/react";

export interface EditorShortcutCallbacks {
  onFind?: () => void;
  onReplace?: () => void;
  onSave?: () => void;
}

export function shouldHandleScopedEditorHotkey(
  event: KeyboardEvent,
  shellElement: Element | null,
  isActive: boolean,
): boolean {
  if (!isActive || event.defaultPrevented) {
    return false;
  }
  if (!shellElement) return true;
  const target = event.target instanceof Element ? event.target : null;
  const targetShell = target?.closest(".chapter-editor-shell");
  return !targetShell || targetShell === shellElement;
}

export function createEditorShortcuts(callbacks: EditorShortcutCallbacks) {
  return Extension.create({
    name: "editorShortcuts",

    addKeyboardShortcuts() {
      return {
        "Mod-f": () => {
          callbacks.onFind?.();
          return true;
        },
        "Mod-h": () => {
          callbacks.onReplace?.();
          return true;
        },
        "Mod-s": () => {
          callbacks.onSave?.();
          return true;
        },
      };
    },
  });
}
