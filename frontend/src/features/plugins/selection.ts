import {
  computePlainTextSelectionRange,
  type EditorSelectionRange,
  type SelectionPosition,
} from "@/lib/editor-selection-range";

export type { EditorSelectionRange, SelectionPosition };

export type SelectionAgentMessageRole = "user" | "assistant" | "tool" | "system";

export interface SelectionAgentSubagentInfo {
  childRunId: string;
  childThreadId?: string;
  agentKey?: string;
  agentNumber?: string;
}

export interface SelectionSnapshot {
  text: string;
  source: {
    kind: "chapter" | "note" | "character" | "world-info" | "agent-message" | "agent-input";
    id?: string;
    projectId?: string;
    role?: SelectionAgentMessageRole;
    messageType?: string;
    toolName?: string;
    subagent?: SelectionAgentSubagentInfo;
  };
  bounds: { x: number; y: number; width: number; height: number };
  range?: EditorSelectionRange;
  target?: { projectId: string; tabId: string; taskId: string | null };
}

type SelectionRangeProvider = (domRange: Range) => EditorSelectionRange | null;

const selectionRangeProviders = new WeakMap<HTMLElement, SelectionRangeProvider>();

export function registerSelectionRangeProvider(
  element: HTMLElement,
  provider: SelectionRangeProvider,
): () => void {
  selectionRangeProviders.set(element, provider);
  return () => {
    if (selectionRangeProviders.get(element) === provider) {
      selectionRangeProviders.delete(element);
    }
  };
}

const VALID_AGENT_ROLES = new Set<SelectionAgentMessageRole>([
  "user",
  "assistant",
  "tool",
  "system",
]);

function readAgentMessageMetadata(
  source: HTMLElement,
): Pick<SelectionSnapshot["source"], "role" | "messageType" | "toolName" | "subagent"> {
  const rawRole = source.dataset.pluginSelectionRole as SelectionAgentMessageRole | undefined;
  const role = rawRole && VALID_AGENT_ROLES.has(rawRole) ? rawRole : undefined;
  const messageType = source.dataset.pluginSelectionMessageType || undefined;
  const toolName = source.dataset.pluginSelectionToolName || undefined;
  const subagentHost = source.closest<HTMLElement>("[data-plugin-selection-subagent-run-id]");
  const childRunId = subagentHost?.dataset.pluginSelectionSubagentRunId;
  const childThreadId = subagentHost?.dataset.pluginSelectionSubagentThreadId || undefined;
  const agentKey = subagentHost?.dataset.pluginSelectionSubagentAgentKey || undefined;
  const agentNumber = subagentHost?.dataset.pluginSelectionSubagentAgentNumber || undefined;

  return {
    ...(role ? { role } : {}),
    ...(messageType ? { messageType } : {}),
    ...(toolName ? { toolName } : {}),
    ...(childRunId
      ? {
          subagent: {
            childRunId,
            ...(childThreadId ? { childThreadId } : {}),
            ...(agentKey ? { agentKey } : {}),
            ...(agentNumber ? { agentNumber } : {}),
          },
        }
      : {}),
  };
}

function buildSelectionSnapshot(
  source: HTMLElement,
  text: string,
  bounds: { x: number; y: number; width: number; height: number },
  range?: EditorSelectionRange | null,
): SelectionSnapshot | null {
  const kind = source.dataset.pluginSelectionSource as SelectionSnapshot["source"]["kind"];
  if (
    !["chapter", "note", "character", "world-info", "agent-message", "agent-input"].includes(kind)
  )
    return null;
  if (!text.trim()) return null;
  const target =
    source.closest<HTMLElement>("[data-plugin-agent-tab]") ??
    document.querySelector<HTMLElement>('[data-plugin-agent-active="true"]');
  const targetProject = target?.dataset.pluginAgentProject;
  const targetTab = target?.dataset.pluginAgentTab;
  return {
    text,
    source: {
      kind,
      ...(source.dataset.pluginSelectionId ? { id: source.dataset.pluginSelectionId } : {}),
      ...(source.dataset.pluginSelectionProject
        ? { projectId: source.dataset.pluginSelectionProject }
        : {}),
      ...(kind === "agent-message" ? readAgentMessageMetadata(source) : {}),
    },
    bounds,
    ...(range ? { range } : {}),
    ...(targetProject &&
    targetTab &&
    (kind !== "world-info" || source.dataset.pluginSelectionProject) &&
    target?.closest<HTMLElement>(".app-layout-assistant-sidebar")?.dataset.active === "true" &&
    (!source.dataset.pluginSelectionProject ||
      source.dataset.pluginSelectionProject === targetProject)
      ? {
          target: {
            projectId: targetProject,
            tabId: targetTab,
            taskId: target.dataset.pluginAgentTask || null,
          },
        }
      : {}),
  };
}

export function readSelection(): SelectionSnapshot | null {
  const activeElement = document.activeElement;
  if (
    activeElement instanceof HTMLTextAreaElement ||
    (activeElement instanceof HTMLInputElement &&
      (activeElement.type === "text" || activeElement.type === "search"))
  ) {
    const start = activeElement.selectionStart;
    const end = activeElement.selectionEnd;
    if (start !== null && end !== null && end > start) {
      const source = activeElement.closest<HTMLElement>("[data-plugin-selection-source]");
      if (source) {
        const text = activeElement.value.slice(start, end);
        const rect = activeElement.getBoundingClientRect();
        const selectionRange = computePlainTextSelectionRange(activeElement.value, start, end);
        return buildSelectionSnapshot(
          source,
          text,
          {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
          },
          selectionRange,
        );
      }
    }
  }

  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const start =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const end =
    range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
  const source = start?.closest<HTMLElement>("[data-plugin-selection-source]");
  if (!source || source !== end?.closest("[data-plugin-selection-source]")) return null;
  const bounds = range.getBoundingClientRect();
  const selectionRange = selectionRangeProviders.get(source)?.(range) ?? null;
  return buildSelectionSnapshot(
    source,
    selection.toString(),
    {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    },
    selectionRange,
  );
}
