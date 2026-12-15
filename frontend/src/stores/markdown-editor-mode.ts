import { create } from "zustand";
import { persist } from "zustand/middleware";

export type MarkdownEditorMode = "edit" | "source" | "read";

interface MarkdownEditorModeState {
  mode: MarkdownEditorMode;
  setMode: (mode: MarkdownEditorMode) => void;
}

const VALID_MODES = new Set<MarkdownEditorMode>(["edit", "source", "read"]);

export const useMarkdownEditorModeStore = create<MarkdownEditorModeState>()(
  persist(
    (set) => ({
      mode: "edit",
      setMode: (mode) => {
        if (VALID_MODES.has(mode)) {
          set({ mode });
        }
      },
    }),
    {
      name: "openfic:markdown-editor-mode",
      merge: (persistedState, currentState) => {
        const persistedMode = (persistedState as Partial<MarkdownEditorModeState> | undefined)
          ?.mode;
        return {
          ...currentState,
          mode: persistedMode && VALID_MODES.has(persistedMode) ? persistedMode : currentState.mode,
        };
      },
    },
  ),
);
