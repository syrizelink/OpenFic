/**
 * Assistant Feature
 *
 * AI 助手功能导出
 */

export { AssistantSidebar, type AssistantSidebarHandle } from "./components/assistant-sidebar";
export { ToolJumpProvider } from "./components/agent/message-blocks/tools/shared/tool-jump-context";
export type {
  ResolvedToolJumpTarget,
  ToolJumpEntityKind,
  ToolJumpTarget,
} from "./lib/tool-jump-target";
export * from "./lib/assistant.types";
export * from "./lib/assistant-state.types";
