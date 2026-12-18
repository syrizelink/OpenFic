import { createContext, useContext } from "react";

import type { ToolJumpTarget } from "@/features/assistant/lib/tool-jump-target";

export type ToolJumpHandler = (target: ToolJumpTarget) => void;

const ToolJumpContext = createContext<ToolJumpHandler | null>(null);

export const ToolJumpProvider = ToolJumpContext.Provider;

export function useToolJump(): ToolJumpHandler | null {
  return useContext(ToolJumpContext);
}
