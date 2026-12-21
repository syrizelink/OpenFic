import NumberFlow from "@number-flow/react";
import { Box, Flex, IconButton, Text, Tooltip } from "@radix-ui/themes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import {
  ArrowBigDown,
  ArrowBigUp,
  ArrowDown,
  ArrowLeft,
  FileDiff,
  GitFork,
  History,
  Layers2,
  ListChevronsDownUp,
  SquareArrowOutUpRight,
  SquarePen,
} from "lucide-react";
import {
  forwardRef,
  memo,
  useState,
  useCallback,
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useImperativeHandle,
  type ComponentProps,
} from "react";
import { useTranslation } from "react-i18next";

import {
  CircularProgress,
  ConfirmDialog,
  Spinner,
  toast,
  getModelValue,
  type ModelIdSelectOption,
} from "@/components";
import { AgentBrandIcon } from "@/components/agent-brand-icon";
import { useAppShell } from "@/features/app-shell";
import { appendMentionMarkup } from "@/features/assistant/lib/mention-text";
import { fetchAgentDefinitions } from "@/features/settings/lib/agent-definitions-api";
import { fetchSettings, updateSettings } from "@/features/settings/lib/settings-api";
import type { Settings } from "@/features/settings/lib/settings.types";
import { useSummaryPanel } from "@/features/writing/hooks/use-summaries";
import { useVolumeTree } from "@/features/writing/hooks/use-volumes";
import { getAgentDisplayDescription, getAgentIconColor } from "@/lib/agent-branding";
import type {
  ActiveSubagentState,
  AgentForkResponse,
  AgentChangeSummary,
  AgentSessionCreateResponse,
  AgentSessionChanges,
  AgentMessage,
  ReasoningEffort,
  TokenUsageState,
} from "@/lib/agent.types";
import {
  fetchActiveSubagents,
  fetchAgentSessionChangeSummary,
  fetchAgentSessionState,
  fetchTask,
  subscribeBackgroundEvents,
} from "@/lib/api-client";
import { normalizeReasoningEffort, REASONING_EFFORT_VALUES } from "@/lib/reasoning-effort";
import type { TaskListItem } from "@/lib/task.types";
import { useLlmModelOptions } from "@/lib/use-llm-model-options";

import "./assistant-sidebar.css";

import { useSubagentSession } from "../hooks/use-subagent-session";
import { useTasks, useUpdateTask } from "../hooks/use-tasks";
import {
  createRestoredPendingAgentAttachments,
  type PendingAgentAttachment,
} from "../lib/agent-file-attachments";
import { loadAgentTaskBundle } from "../lib/agent-task-bundle";
import {
  createConversationStackState,
  getCurrentConversationDescriptor,
  getCurrentSubagentSnapshot,
  openSubagentConversation,
  returnToPrimaryConversation,
  syncParentConversationState,
  type AssistantConversationStackState,
} from "../lib/assistant-conversation-state";
import type { AssistantSidebarState } from "../lib/assistant-state.types";
import type { AssistantView } from "../lib/assistant.types";
import { formatSubagentDisplayLabel } from "../lib/subagent-display";
import { createPendingApprovalMessage } from "../lib/subagent-session-approval";
import { joinSubagentStatusStream, subscribeSubagentStatusEvents } from "../lib/subagent-socket";
import { buildAgentMessagesFromTaskMessages } from "../lib/task-message-agent-mapping";
import { AgentInput, AgentMessages, useAgentSidebar } from "./agent";
import { ActiveSubagentList } from "./agent/active-subagent-list";
import { AgentSessionChangesDialog } from "./agent/agent-changes";
import type { AgentComposerActions } from "./agent/agent-composer-editor";
import { AgentMessagesLoading } from "./agent/agent-messages";
import { AgentSpecialPanels } from "./agent/agent-special-panels";
import { getAgentSpecialPanels } from "./agent/agent-special-panels-state";
import { AllTasksPage } from "./tasks/all-tasks-page";
import { RecentTasksCard } from "./tasks/recent-tasks-card";
import { TaskRenameInput } from "./tasks/task-rename-input";

interface AssistantSidebarProps {
  projectId: string;
  initialTaskId?: string | null;
  onStateChange?: (state: AssistantSidebarState) => void;
  onOpenMentionChapter?: (chapterId: string, chapterTitle: string) => void;
  onClose?: () => void;
  isMobileOverlay?: boolean;
}

export type AssistantQuotePosition = "end" | "last-caret";

export interface AssistantSidebarHandle {
  appendToComposer: (markup: string, options?: { position?: AssistantQuotePosition }) => void;
}

const ASSISTANT_MODEL_STORAGE_KEY = "openfic.agent.selectedModelId";
const ASSISTANT_AGENT_STORAGE_KEY = "openfic.agent.selectedAgentKey";
const ASSISTANT_REASONING_EFFORT_STORAGE_KEY = "openfic.agent.reasoningEffort";
const DEFAULT_CONTEXT_LENGTH = 128000;

const CONTEXT_MID_FIELD_CHAPTER_COUNT = 10;
const CONTEXT_NEAR_FIELD_CHAPTER_COUNT = 9;
interface SessionTotalUsageState {
  sessionId: string;
  taskId: string | null;
  tokenInput: number;
  tokenOutput: number;
  tokenCache: number;
  cost: number;
}

function upsertActiveSubagent(
  items: ActiveSubagentState[],
  nextItem: ActiveSubagentState,
): ActiveSubagentState[] {
  const remaining = items.filter((item) => item.childRunId !== nextItem.childRunId);
  if (!nextItem.isActive) return remaining;
  return [...remaining, nextItem].sort((left, right) =>
    left.agentKey.localeCompare(right.agentKey),
  );
}

function needsContextCompletionWarning(status: string, isStale: boolean): boolean {
  if (status === "ready" && !isStale) return false;
  return (
    status === "not_generated" || status === "failed" || status === "queued" || status === "running"
  );
}

function createTokenUsageState(contextLength = DEFAULT_CONTEXT_LENGTH): TokenUsageState {
  return {
    tokenInput: 0,
    tokenOutput: 0,
    tokenCache: 0,
    contextInputTokens: 0,
    contextLength,
  };
}

function createSessionTotalUsageState(
  sessionId = "",
  taskId: string | null = null,
): SessionTotalUsageState {
  return {
    sessionId,
    taskId,
    tokenInput: 0,
    tokenOutput: 0,
    tokenCache: 0,
    cost: 0,
  };
}

const EMPTY_AGENT_CHANGE_SUMMARY: AgentChangeSummary = {
  itemCount: 0,
  added: 0,
  removed: 0,
  items: [],
};

function buildSubagentChanges(
  changes: AgentSessionChanges | null,
  childRunId: string | undefined,
  childThreadId: string | undefined,
): AgentSessionChanges | null {
  if (!changes || !childRunId || !childThreadId) return null;
  const turns = changes.turns.flatMap((turn) =>
    turn.subagentRuns.flatMap((run) => {
      if (run.childRunId !== childRunId || run.childThreadId !== childThreadId) return [];
      return [
        {
          revisionId: `${turn.revisionId}:${run.requestId ?? childRunId}`,
          userMessageId: run.childUserMessageId,
          changes: run.changes,
          subagentRuns: [],
        },
      ];
    }),
  );
  if (turns.length === 0) return null;
  const items = turns.flatMap((turn) => turn.changes.items);
  return {
    sessionId: childThreadId,
    turns,
    sessionChanges: {
      itemCount: items.length,
      added: items.reduce((total, item) => total + item.added, 0),
      removed: items.reduce((total, item) => total + item.removed, 0),
      items,
    },
  };
}

interface SessionComposerOptions {
  sessionId: string;
  agentKey: string | null;
  modelId: string | null;
  reasoningEffort: ReasoningEffort | null;
}

function parseStoredReasoningEffort(value: unknown): ReasoningEffort | null {
  if (typeof value !== "string") return null;
  if (value === "off" || REASONING_EFFORT_VALUES.includes(value as ReasoningEffort)) {
    return normalizeReasoningEffort(value);
  }
  return null;
}

function readStoredReasoningEfforts(): Record<string, ReasoningEffort> {
  if (typeof window === "undefined") return {};
  try {
    const raw = JSON.parse(
      window.localStorage.getItem(ASSISTANT_REASONING_EFFORT_STORAGE_KEY) ?? "{}",
    ) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const parsed: Record<string, ReasoningEffort> = {};
    for (const [modelId, value] of Object.entries(raw)) {
      const normalized = parseStoredReasoningEffort(value);
      if (normalized) parsed[modelId] = normalized;
    }
    return parsed;
  } catch {
    return {};
  }
}

function extractSessionComposerOptions(
  sessionId: string,
  state: Record<string, unknown> | undefined,
): SessionComposerOptions | null {
  if (!state) return null;
  const agentKey = typeof state.agent_key === "string" && state.agent_key ? state.agent_key : null;
  const modelId =
    typeof state.model_record_id === "string" && state.model_record_id
      ? state.model_record_id
      : null;
  const reasoningEffort = parseStoredReasoningEffort(state.reasoning_effort);
  if (!agentKey && !modelId && !reasoningEffort) return null;
  return {
    sessionId,
    agentKey,
    modelId,
    reasoningEffort,
  };
}

function resolveEffectiveModelId(
  llmModelOptions: ModelIdSelectOption[],
  sessionModelId: string | null | undefined,
  selectedModelId: string,
  defaultModelId: string | undefined,
): string {
  if (sessionModelId && llmModelOptions.some((model) => getModelValue(model) === sessionModelId)) {
    return sessionModelId;
  }
  if (
    selectedModelId &&
    llmModelOptions.some((model) => getModelValue(model) === selectedModelId)
  ) {
    return selectedModelId;
  }
  if (defaultModelId && llmModelOptions.some((model) => getModelValue(model) === defaultModelId)) {
    return defaultModelId;
  }
  if (llmModelOptions.length > 0) return getModelValue(llmModelOptions[0]);
  return "";
}

function getInitialReasoningEffort(
  modelId: string,
  settings: Settings | undefined,
  storedEfforts: Record<string, ReasoningEffort>,
): ReasoningEffort {
  if (modelId && storedEfforts[modelId]) {
    return storedEfforts[modelId];
  }
  if (modelId && modelId === settings?.defaultModel) {
    return settings.defaultModelReasoningEffort;
  }
  if (modelId && modelId === settings?.lightModel) {
    return settings.lightModelReasoningEffort;
  }
  return "medium";
}

function getSubagentStatusLabel(
  status: ActiveSubagentState["status"] | "" | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (status === "queued") return t("writing.aiSidebar.subagentStatusQueued");
  if (status === "running") return t("writing.aiSidebar.subagentStatusRunning");
  if (status === "waiting_user") return t("writing.aiSidebar.subagentStatusWaitingUser");
  if (status === "completed") return t("writing.aiSidebar.subagentStatusCompleted");
  if (status === "error") return t("writing.aiSidebar.subagentStatusError");
  if (status === "cancelled") return t("writing.aiSidebar.subagentStatusCancelled");
  return t("writing.aiSidebar.subagentInactive");
}

function formatTokenCount(value: number): string {
  if (value >= 1000000) return `${(value / 1000000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}

const COST_FORMATTER = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
const SMALL_COST_FORMATTER = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 3,
});

function formatCost(value: number): string {
  return (value < 1 ? SMALL_COST_FORMATTER : COST_FORMATTER).format(value);
}

function formatDetailedCost(value: number): string {
  return String(value);
}

function getAnimatedTokenDisplay(value: number): { value: number; suffix: string } {
  if (value >= 1000000) {
    return {
      value: Number((value / 1000000).toFixed(1)),
      suffix: "M",
    };
  }
  if (value >= 1000) {
    return {
      value: Number((value / 1000).toFixed(1)),
      suffix: "K",
    };
  }
  return { value, suffix: "" };
}

function AnimatedTokenCount({ value }: { value: number }) {
  const display = getAnimatedTokenDisplay(value);

  return (
    <NumberFlow
      value={display.value}
      suffix={display.suffix}
      locales="en-US"
      format={{
        minimumFractionDigits: display.suffix ? 1 : 0,
        maximumFractionDigits: display.suffix ? 1 : 0,
      }}
      className="ai-sidebar-token-number"
    />
  );
}

function buildTaskConversationUsage(
  task: {
    tokenInput: number;
    tokenOutput: number;
    tokenCache: number;
    contextInputTokens: number;
  },
  contextLength: number,
): TokenUsageState {
  return {
    tokenInput: task.tokenInput,
    tokenOutput: task.tokenOutput,
    tokenCache: task.tokenCache,
    contextInputTokens: task.contextInputTokens,
    contextLength,
  };
}

type KnownKeys<T> = {
  [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K];
};

type IsolatedAgentInputProps = Omit<
  KnownKeys<ComponentProps<typeof AgentInput>>,
  "value" | "onChange"
> & {
  inputValueRef: React.MutableRefObject<string>;
  externalInputSetterRef: React.MutableRefObject<((value: string) => void) | null>;
};

const IsolatedAgentInput = memo(function IsolatedAgentInput({
  inputValueRef,
  externalInputSetterRef,
  ...rest
}: IsolatedAgentInputProps) {
  const [value, setValue] = useState(() => inputValueRef.current);

  useLayoutEffect(() => {
    externalInputSetterRef.current = setValue;
    if (inputValueRef.current !== value) {
      setValue(inputValueRef.current);
    }
    return () => {
      if (externalInputSetterRef.current === setValue) {
        externalInputSetterRef.current = null;
      }
    };
    // Register setter once per mount; subsequent syncs go through externalInputSetterRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalInputSetterRef, inputValueRef]);

  const handleChange = useCallback(
    (nextValue: string) => {
      inputValueRef.current = nextValue;
      setValue(nextValue);
    },
    [inputValueRef],
  );

  return (
    <AgentInput
      {...rest}
      value={value}
      onChange={handleChange}
    />
  );
});

export const AssistantSidebar = forwardRef<AssistantSidebarHandle, AssistantSidebarProps>(
  function AssistantSidebar(
    {
      projectId,
      initialTaskId,
      onStateChange,
      onOpenMentionChapter,
      onClose,
      isMobileOverlay = false,
    }: AssistantSidebarProps,
    ref,
  ) {
    const { t } = useTranslation();
    const { openSettings } = useAppShell();
    const queryClient = useQueryClient();

    const [selectedModelId, setSelectedModelId] = useState<string>(() => {
      if (typeof window === "undefined") return "";
      return window.localStorage.getItem(ASSISTANT_MODEL_STORAGE_KEY) ?? "";
    });
    const [selectedAgentKey, setSelectedAgentKey] = useState<string>(() => {
      if (typeof window === "undefined") return "";
      return window.localStorage.getItem(ASSISTANT_AGENT_STORAGE_KEY) ?? "";
    });
    const [storedReasoningEfforts, setStoredReasoningEfforts] = useState<
      Record<string, ReasoningEffort>
    >(() => readStoredReasoningEfforts());
    const [sessionComposerOptions, setSessionComposerOptions] =
      useState<SessionComposerOptions | null>(null);
    const [conversationState, setConversationState] = useState<AssistantConversationStackState>(
      () => createConversationStackState(""),
    );
    const [activeSubagents, setActiveSubagents] = useState<ActiveSubagentState[]>([]);
    const inputValueRef = useRef("");
    const externalInputSetterRef = useRef<((value: string) => void) | null>(null);
    const getInputValue = useCallback(() => inputValueRef.current, []);
    const setInputValue = useCallback((next: string | ((current: string) => string)) => {
      const resolved = typeof next === "function" ? next(inputValueRef.current) : next;
      inputValueRef.current = resolved;
      externalInputSetterRef.current?.(resolved);
    }, []);
    const [pendingAttachments, setPendingAttachments] = useState<PendingAgentAttachment[]>([]);
    const [view, setView] = useState<AssistantView>("tasks");
    const [isSessionChangesOpen, setIsSessionChangesOpen] = useState(false);
    const [sessionChangesDialogSummary, setSessionChangesDialogSummary] =
      useState<AgentChangeSummary | null>(null);
    const [sessionChangesDialogRevisionId, setSessionChangesDialogRevisionId] = useState<
      string | null
    >(null);
    const handleOpenChangeSummary = useCallback(
      (summary: AgentChangeSummary, revisionId?: string) => {
        setSessionChangesDialogSummary(summary);
        setSessionChangesDialogRevisionId(revisionId ?? null);
        setIsSessionChangesOpen(true);
      },
      [],
    );
    const [isLoadingTask, setIsLoadingTask] = useState(Boolean(initialTaskId));
    const sessionEntryRequestedRef = useRef(false);
    const sessionEntryAnimationRef = useRef<Animation | null>(null);
    const sessionEntryObserverRef = useRef<MutationObserver | null>(null);
    const initialTaskIdRef = useRef(initialTaskId);
    const [isMessagesLoading, setIsMessagesLoading] = useState(false);
    const [messageViewport, setMessageViewport] = useState<HTMLDivElement | null>(null);
    useEffect(() => {
      if (isLoadingTask || !messageViewport || !sessionEntryRequestedRef.current) return;
      sessionEntryRequestedRef.current = false;
      const content = messageViewport.querySelector<HTMLElement>(".agent-message-scroll-content");
      if (
        !content ||
        content.closest("[hidden], [inert]") ||
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        return;

      sessionEntryAnimationRef.current?.cancel();
      sessionEntryObserverRef.current?.disconnect();
      const animation = content.animate(
        [
          { opacity: 0, transform: "translateY(10px)" },
          { opacity: 1, transform: "translateY(0)" },
        ],
        { duration: 300, easing: "ease-out" },
      );
      const observer = new MutationObserver(() => {
        if (content.closest("[hidden], [inert]")) animation.cancel();
      });
      for (let parent = content.parentElement; parent; parent = parent.parentElement) {
        observer.observe(parent, { attributes: true, attributeFilter: ["hidden", "inert"] });
      }
      sessionEntryAnimationRef.current = animation;
      sessionEntryObserverRef.current = observer;
      const cleanup = () => {
        observer.disconnect();
        if (sessionEntryAnimationRef.current === animation) sessionEntryAnimationRef.current = null;
        if (sessionEntryObserverRef.current === observer) sessionEntryObserverRef.current = null;
      };
      animation.onfinish = cleanup;
      animation.oncancel = cleanup;
    }, [isLoadingTask, messageViewport]);
    useEffect(
      () => () => {
        sessionEntryAnimationRef.current?.cancel();
        sessionEntryObserverRef.current?.disconnect();
      },
      [],
    );
    const [historyStatusHost, setHistoryStatusHost] = useState<HTMLDivElement | null>(null);
    const [currentTaskTitle, setCurrentTaskTitle] = useState<string>("");
    const [currentTaskId, setCurrentTaskId] = useState<string | null>(null);
    const currentTaskIdRef = useRef<string | null>(null);
    const taskRenameSeqRef = useRef<Map<string, number>>(new Map());
    useLayoutEffect(() => {
      currentTaskIdRef.current = currentTaskId;
    }, [currentTaskId]);
    const [forkedFromTaskId, setForkedFromTaskId] = useState<string | null>(null);
    const [forkedFromTaskTitle, setForkedFromTaskTitle] = useState<string | null>(null);
    const [isEditingTaskTitle, setIsEditingTaskTitle] = useState(false);
    const [isSavingTaskTitle, setIsSavingTaskTitle] = useState(false);
    const [summaryWarningOpen, setSummaryWarningOpen] = useState(false);
    const [sessionTotalUsage, setSessionTotalUsage] = useState<SessionTotalUsageState>(() =>
      createSessionTotalUsageState(),
    );
    const [conversationUsageBySession, setConversationUsageBySession] = useState<
      Record<string, TokenUsageState>
    >({});
    const pendingSendActionRef = useRef<(() => void) | null>(null);
    const [isMessagesAtBottom, setIsMessagesAtBottom] = useState(true);
    const scrollToBottomFnRef = useRef<(() => void) | null>(null);

    const { data: tasksData, refetch: refetchRecentTasks } = useTasks(projectId, { limit: 3 });
    const updateTaskMutation = useUpdateTask();
    const { data: chaptersData } = useVolumeTree(projectId);
    const { data: summaryPanelData } = useSummaryPanel(projectId);

    const {
      options: llmModelOptions,
      isLoading: isModelsLoading,
      error: modelsError,
    } = useLlmModelOptions();

    const { data: agentDefinitions = [] } = useQuery({
      queryKey: ["agent-definitions"],
      queryFn: fetchAgentDefinitions,
      staleTime: 5 * 60 * 1000,
    });

    const primaryAgents = useMemo(
      () => agentDefinitions.filter((d) => d.kind === "primary" && d.enabled),
      [agentDefinitions],
    );

    const effectiveAgentKey = useMemo(() => {
      if (sessionComposerOptions?.agentKey) {
        const matched = primaryAgents.find((d) => d.key === sessionComposerOptions.agentKey);
        if (matched) return matched.key;
      }
      if (selectedAgentKey) {
        const matched = primaryAgents.find((d) => d.key === selectedAgentKey);
        if (matched) return matched.key;
      }
      const fallback = primaryAgents.find((d) => d.key === "build");
      if (fallback) return fallback.key;
      if (primaryAgents.length > 0) return primaryAgents[0].key;
      return "";
    }, [sessionComposerOptions?.agentKey, selectedAgentKey, primaryAgents]);

    const { data: settings } = useQuery({
      queryKey: ["settings"],
      queryFn: fetchSettings,
      staleTime: 5 * 60 * 1000,
    });

    const { mutate: toggleToolApprovalBypass, isPending: isTogglingToolApprovalBypass } =
      useMutation({
        mutationFn: async (enabled: boolean) =>
          updateSettings({
            agent_bypass_tool_approval: enabled,
          }),
        onSuccess: (savedSettings) => {
          queryClient.setQueryData(["settings"], savedSettings);
        },
        onError: () => {
          toast.error(t("writing.aiSidebar.toggleApprovalBypassFailed"));
        },
      });

    const effectiveModelId = useMemo(
      () =>
        resolveEffectiveModelId(
          llmModelOptions,
          sessionComposerOptions?.modelId,
          selectedModelId,
          settings?.defaultModel,
        ),
      [sessionComposerOptions?.modelId, selectedModelId, llmModelOptions, settings?.defaultModel],
    );

    const currentModel = useMemo(
      () => llmModelOptions.find((model) => getModelValue(model) === effectiveModelId),
      [effectiveModelId, llmModelOptions],
    );
    const reasoningEffort = useMemo<ReasoningEffort>(() => {
      if (
        sessionComposerOptions?.reasoningEffort &&
        sessionComposerOptions.modelId &&
        sessionComposerOptions.modelId === effectiveModelId
      ) {
        return sessionComposerOptions.reasoningEffort;
      }
      return getInitialReasoningEffort(effectiveModelId, settings, storedReasoningEfforts);
    }, [
      effectiveModelId,
      sessionComposerOptions?.modelId,
      sessionComposerOptions?.reasoningEffort,
      settings,
      storedReasoningEfforts,
    ]);
    const latestComposerSelectionRef = useRef<{
      agentKey: string;
      modelId: string;
      reasoningEffort: ReasoningEffort | null;
    }>({
      agentKey: effectiveAgentKey,
      modelId: effectiveModelId,
      reasoningEffort,
    });
    useLayoutEffect(() => {
      latestComposerSelectionRef.current = {
        agentKey: effectiveAgentKey,
        modelId: effectiveModelId,
        reasoningEffort,
      };
    }, [effectiveAgentKey, effectiveModelId, reasoningEffort]);
    const isToolApprovalBypassEnabled = settings?.agentBypassToolApproval ?? false;
    const agentSidebarRef = useRef<ReturnType<typeof useAgentSidebar> | null>(null);
    const taskLoadGenerationRef = useRef(0);
    const composerActionsRef = useRef<AgentComposerActions | null>(null);
    const isViewingSubagentRef = useRef(false);

    useImperativeHandle(
      ref,
      () => ({
        appendToComposer(markup: string, options?: { position?: AssistantQuotePosition }) {
          if (!markup.trim()) return;
          setView("tasks");
          if (
            options?.position === "last-caret" &&
            !isViewingSubagentRef.current &&
            composerActionsRef.current?.insertMarkup(markup, "last-caret")
          ) {
            return;
          }
          setInputValue((current) => appendMentionMarkup(current, markup));
        },
      }),
      [setInputValue],
    );

    useEffect(() => {
      if (selectedModelId) {
        window.localStorage.setItem(ASSISTANT_MODEL_STORAGE_KEY, selectedModelId);
      }
    }, [selectedModelId]);

    useEffect(() => {
      if (selectedAgentKey) {
        window.localStorage.setItem(ASSISTANT_AGENT_STORAGE_KEY, selectedAgentKey);
      }
    }, [selectedAgentKey]);

    const updateTaskTitleCache = useCallback(
      (taskId: string, title: string, updatedAt?: string) => {
        queryClient.setQueriesData({ queryKey: ["tasks", projectId], exact: false }, (current) => {
          if (!current || typeof current !== "object" || !("items" in current)) return current;
          const response = current as { items: TaskListItem[]; total: number };
          return {
            ...response,
            items: response.items.map((task) =>
              task.id === taskId
                ? { ...task, title, updatedAt: updatedAt ?? task.updatedAt }
                : task,
            ),
          };
        });
        queryClient.setQueryData(["task", taskId], (current) => {
          if (!current || typeof current !== "object") return current;
          return {
            ...current,
            title,
            updatedAt: updatedAt ?? (current as { updatedAt?: string }).updatedAt,
          };
        });
      },
      [projectId, queryClient],
    );

    const handleAgentTaskTitleUpdated = useCallback(
      (taskId: string, title: string, updatedAt?: string) => {
        setCurrentTaskId(taskId);
        setCurrentTaskTitle(title);
        updateTaskTitleCache(taskId, title, updatedAt);
      },
      [updateTaskTitleCache],
    );

    const handleAgentForkCreated = useCallback(
      async (response: AgentForkResponse) => {
        const generation = ++taskLoadGenerationRef.current;
        agentSidebarRef.current?.invalidatePagination();
        try {
          const fullTask = await fetchTask(response.task_id);
          if (generation !== taskLoadGenerationRef.current) return;
          const forkTask: TaskListItem = {
            id: fullTask.id,
            projectId: fullTask.projectId,
            title: fullTask.title,
            tokenInput: fullTask.tokenInput,
            tokenOutput: fullTask.tokenOutput,
            tokenCache: fullTask.tokenCache,
            cost: fullTask.cost,
            contextInputTokens: fullTask.contextInputTokens,
            forkedFromTaskId: fullTask.forkedFromTaskId ?? null,
            forkedFromTaskTitle: fullTask.forkedFromTaskTitle ?? null,
            isRunning: fullTask.isRunning,
            isFavorited: fullTask.isFavorited,
            createdAt: fullTask.createdAt,
            updatedAt: fullTask.updatedAt,
          };
          const agentMessages = buildAgentMessagesFromTaskMessages(
            fullTask.messages,
            forkTask,
            fullTask.createdAt,
          );
          if (!fullTask.agentSessionId) {
            toast.error(t("assistant.forkMissingSessionId"));
            return;
          }
          const sessionId = fullTask.agentSessionId;
          const sessionChanges = await fetchAgentSessionChangeSummary(sessionId);
          if (generation !== taskLoadGenerationRef.current) return;
          agentSidebarRef.current?.loadSession(sessionId, agentMessages, {
            taskId: fullTask.id,
            messagesCursor: fullTask.messagesCursor,
            messagesHasMore: fullTask.messagesHasMore,
            reconnect: false,
            isRemoteRunning: false,
            initialChanges: sessionChanges,
          });
          setView("tasks");
          setIsLoadingTask(false);
          setIsEditingTaskTitle(false);
          setIsSavingTaskTitle(false);
          setCurrentTaskId(fullTask.id);
          setCurrentTaskTitle(fullTask.title);
          setForkedFromTaskId(fullTask.forkedFromTaskId ?? null);
          setForkedFromTaskTitle(fullTask.forkedFromTaskTitle ?? null);
          const latestSelection = latestComposerSelectionRef.current;
          setSessionComposerOptions({
            sessionId,
            agentKey: latestSelection.agentKey || null,
            modelId: latestSelection.modelId || null,
            reasoningEffort: latestSelection.reasoningEffort,
          });
          setSessionTotalUsage({
            sessionId,
            taskId: fullTask.id,
            tokenInput: fullTask.tokenInput,
            tokenOutput: fullTask.tokenOutput,
            tokenCache: fullTask.tokenCache,
            cost: fullTask.cost,
          });
          setConversationUsageBySession((current) => ({
            ...current,
            [sessionId]: buildTaskConversationUsage(
              fullTask,
              currentModel?.contextWindow ?? DEFAULT_CONTEXT_LENGTH,
            ),
          }));
          queryClient.invalidateQueries({ queryKey: ["tasks", projectId], exact: false });
        } catch (error) {
          if (generation !== taskLoadGenerationRef.current) return;
          console.error("Failed to load fork task:", error);
          toast.error(t("assistant.forkLoadFailed"));
        }
      },
      [currentModel, projectId, queryClient, t],
    );

    const handleToggleToolApprovalBypass = useCallback(() => {
      if (isTogglingToolApprovalBypass) return;
      const nextEnabled = !isToolApprovalBypassEnabled;
      toggleToolApprovalBypass(nextEnabled);
    }, [isToolApprovalBypassEnabled, isTogglingToolApprovalBypass, toggleToolApprovalBypass]);

    const handleAgentSessionCreated = useCallback(
      (response: AgentSessionCreateResponse) => {
        taskLoadGenerationRef.current += 1;
        setIsEditingTaskTitle(false);
        setIsSavingTaskTitle(false);
        setCurrentTaskId(response.task_id);
        setCurrentTaskTitle(response.task_title);
        setForkedFromTaskId(null);
        setForkedFromTaskTitle(null);
        const latestSelection = latestComposerSelectionRef.current;
        setSessionComposerOptions({
          sessionId: response.session_id,
          agentKey: latestSelection.agentKey || null,
          modelId: latestSelection.modelId || null,
          reasoningEffort: latestSelection.reasoningEffort,
        });
        setSessionTotalUsage(createSessionTotalUsageState(response.session_id, response.task_id));
        setConversationUsageBySession((current) => ({
          ...current,
          [response.session_id]: createTokenUsageState(
            currentModel?.contextWindow ?? DEFAULT_CONTEXT_LENGTH,
          ),
        }));
      },
      [currentModel?.contextWindow],
    );

    const handleConversationTokenUsage = useCallback(
      (sessionId: string, usage: TokenUsageState) => {
        setConversationUsageBySession((current) => ({
          ...current,
          [sessionId]: usage,
        }));
      },
      [],
    );

    const handleTaskUsageSnapshot = useCallback(
      (payload: {
        sessionId: string;
        taskId: string;
        tokenInput: number;
        tokenOutput: number;
        tokenCache: number;
        cost: number;
      }) => {
        setSessionTotalUsage((current) => {
          if (current.sessionId && current.sessionId !== payload.sessionId) return current;
          return {
            sessionId: payload.sessionId,
            taskId: payload.taskId,
            tokenInput: payload.tokenInput,
            tokenOutput: payload.tokenOutput,
            tokenCache: payload.tokenCache,
            cost: payload.cost,
          };
        });
      },
      [],
    );

    const handleTaskUsageDelta = useCallback(
      (payload: {
        sessionId: string;
        taskId: string;
        tokenInput: number;
        tokenOutput: number;
        tokenCache: number;
        cost: number;
      }) => {
        setSessionTotalUsage((current) => {
          if (current.sessionId && current.sessionId !== payload.sessionId) return current;
          return {
            sessionId: payload.sessionId,
            taskId: payload.taskId,
            tokenInput: current.tokenInput + payload.tokenInput,
            tokenOutput: current.tokenOutput + payload.tokenOutput,
            tokenCache: current.tokenCache + payload.tokenCache,
            cost: current.cost + payload.cost,
          };
        });
      },
      [],
    );

    const currentConversation = useMemo(
      () => getCurrentConversationDescriptor(conversationState),
      [conversationState],
    );
    const currentSubagentSnapshot = useMemo(
      () => getCurrentSubagentSnapshot(conversationState),
      [conversationState],
    );
    const isViewingSubagent = currentConversation?.kind === "subagent";
    isViewingSubagentRef.current = isViewingSubagent;
    const projectedSubagentSpecialPanels = useMemo(() => {
      if (isViewingSubagent) return [];
      const approvalMessages = activeSubagents.reduce<AgentMessage[]>((result, subagent) => {
        const message = createPendingApprovalMessage(subagent.pendingApproval);
        if (message) result.push(message);
        return result;
      }, []);
      return getAgentSpecialPanels(approvalMessages);
    }, [activeSubagents, isViewingSubagent]);

    const handleRestoreAttachments = useCallback(
      (attachments: Parameters<typeof createRestoredPendingAgentAttachments>[0]) => {
        setPendingAttachments((current) => {
          current.forEach((attachment) => {
            if (attachment.file) URL.revokeObjectURL(attachment.previewUrl);
          });
          return createRestoredPendingAgentAttachments(attachments);
        });
      },
      [],
    );

    const agentSidebar = useAgentSidebar({
      onLoadingChange: setIsMessagesLoading,
      historyStatusHost,
      projectId,
      scrollToBottomKey: currentTaskId,
      modelId: effectiveModelId,
      reasoningEffort,
      agentKey: effectiveAgentKey,
      getInputValue,
      attachments: pendingAttachments,
      onClearInput: () => setInputValue(""),
      onClearAttachments: () => {
        pendingAttachments.forEach((attachment) => {
          if (attachment.file) URL.revokeObjectURL(attachment.previewUrl);
        });
        setPendingAttachments([]);
      },
      onRestoreAttachments: handleRestoreAttachments,
      onSetInputValue: setInputValue,
      onOpenMentionChapter,
      onOpenChanges: handleOpenChangeSummary,
      onTokenUsage: handleConversationTokenUsage,
      onTaskUsageSnapshot: handleTaskUsageSnapshot,
      onTaskUsageDelta: handleTaskUsageDelta,
      onTaskTitleUpdated: handleAgentTaskTitleUpdated,
      currentTaskTitle,
      onForkCreated: handleAgentForkCreated,
      onSessionCreated: handleAgentSessionCreated,
      projectedSpecialPanels: projectedSubagentSpecialPanels,
      onAtBottomChange: setIsMessagesAtBottom,
      scrollToBottomFnRef,
    });
    const currentSubagentChanges = useMemo(
      () =>
        buildSubagentChanges(
          agentSidebar.changes,
          currentConversation?.kind === "subagent" ? currentConversation.childRunId : undefined,
          currentConversation?.kind === "subagent" ? currentConversation.childThreadId : undefined,
        ),
      [agentSidebar.changes, currentConversation],
    );
    const sessionChangesSummary =
      agentSidebar.changes?.sessionChanges ?? EMPTY_AGENT_CHANGE_SUMMARY;
    useEffect(() => {
      agentSidebarRef.current = agentSidebar;
    }, [agentSidebar]);
    const agentSidebarSessionId = agentSidebar.sessionId;
    const reconnectAgentTransport = agentSidebar.reconnectTransport;
    const refreshAgentChanges = agentSidebar.refreshChanges;
    const parentConversationSessionId =
      agentSidebarSessionId ||
      (currentConversation?.kind === "parent"
        ? currentConversation.sessionId
        : currentConversation?.parentSessionId) ||
      "";
    useEffect(() => {
      if (!isViewingSubagent) return;
      void refreshAgentChanges();
    }, [isViewingSubagent, refreshAgentChanges]);
    const subagentSession = useSubagentSession(
      currentConversation?.kind === "subagent" ? currentConversation.childRunId : null,
      currentConversation?.kind === "subagent" ? currentConversation.childThreadId : null,
      handleConversationTokenUsage,
    );
    const handleSubagentStatusEvent = subagentSession.handleStatusEvent;

    const currentConversationSessionId =
      currentConversation?.kind === "subagent"
        ? currentConversation.childThreadId
        : agentSidebarSessionId ||
          (currentConversation?.kind === "parent" ? currentConversation.sessionId : "") ||
          "";
    const currentConversationUsage = useMemo<TokenUsageState>(() => {
      if (isViewingSubagent) {
        return (
          conversationUsageBySession[currentConversationSessionId] ??
          subagentSession.tokenUsage ??
          createTokenUsageState(currentModel?.contextWindow ?? DEFAULT_CONTEXT_LENGTH)
        );
      }
      return (
        conversationUsageBySession[currentConversationSessionId] ??
        createTokenUsageState(currentModel?.contextWindow ?? DEFAULT_CONTEXT_LENGTH)
      );
    }, [
      conversationUsageBySession,
      currentConversationSessionId,
      currentModel?.contextWindow,
      isViewingSubagent,
      subagentSession.tokenUsage,
    ]);
    const sessionTotalDisplay = useMemo(
      () => ({
        tokenInput: sessionTotalUsage.tokenInput,
        tokenOutput: sessionTotalUsage.tokenOutput,
        tokenCache: sessionTotalUsage.tokenCache,
        cost: sessionTotalUsage.cost,
      }),
      [
        sessionTotalUsage.cost,
        sessionTotalUsage.tokenCache,
        sessionTotalUsage.tokenInput,
        sessionTotalUsage.tokenOutput,
      ],
    );

    const contextUsagePercent = Math.min(
      100,
      Math.max(
        0,
        currentConversationUsage.contextLength > 0
          ? (currentConversationUsage.contextInputTokens / currentConversationUsage.contextLength) *
              100
          : 0,
      ),
    );
    const contextUsageTooltip = t("assistant.contextUsageTooltip", {
      used: `${formatTokenCount(currentConversationUsage.contextInputTokens)} (${contextUsagePercent.toFixed(1)}%)`,
      total: formatTokenCount(currentConversationUsage.contextLength),
    });

    useEffect(() => {
      if (!onStateChange || initialTaskIdRef.current || isLoadingTask) return;
      onStateChange({
        agentStatus: isViewingSubagent ? subagentSession.status : agentSidebar.status,
        isAgentRunning: isViewingSubagent ? subagentSession.isRunning : agentSidebar.isRunning,
        conversationDescriptor: currentConversation,
        activeSubagents,
        taskTitle: currentTaskTitle,
        taskId: currentTaskId,
      });
    }, [
      activeSubagents,
      currentTaskTitle,
      currentTaskId,
      isLoadingTask,
      isViewingSubagent,
      agentSidebar.isRunning,
      agentSidebar.status,
      currentConversation,
      onStateChange,
      subagentSession.isRunning,
      subagentSession.status,
    ]);

    useEffect(() => {
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        setInputValue("");
        setView("tasks");
        setIsLoadingTask(false);
        setIsEditingTaskTitle(false);
        setIsSavingTaskTitle(false);
        setCurrentTaskId(null);
        setCurrentTaskTitle("");
        setForkedFromTaskId(null);
        setForkedFromTaskTitle(null);
        setSummaryWarningOpen(false);
        pendingSendActionRef.current = null;
        setConversationState(createConversationStackState(""));
        setActiveSubagents([]);
        setSessionTotalUsage(createSessionTotalUsageState());
        setConversationUsageBySession({});
        setSessionComposerOptions(null);
      });
      return () => {
        cancelled = true;
        taskLoadGenerationRef.current += 1;
      };
    }, [projectId, setInputValue]);

    useEffect(() => {
      if (!agentSidebarSessionId) return undefined;
      let cancelled = false;
      const sessionId = agentSidebarSessionId;
      queueMicrotask(() => {
        if (cancelled) return;
        setConversationState((current) => {
          const synced = syncParentConversationState(current, sessionId);
          const parentEntry = synced.entries[0];
          if (!parentEntry || parentEntry.kind !== "parent") return synced;
          const nextTaskId = currentTaskId ?? parentEntry.taskId ?? null;
          const nextTaskTitle = currentTaskTitle || parentEntry.taskTitle || null;
          if (parentEntry.taskId === nextTaskId && parentEntry.taskTitle === nextTaskTitle) {
            return synced;
          }
          return {
            entries: [
              {
                ...parentEntry,
                taskId: nextTaskId,
                taskTitle: nextTaskTitle,
              },
              ...synced.entries.slice(1),
            ],
          };
        });
      });
      return () => {
        cancelled = true;
      };
    }, [agentSidebarSessionId, currentTaskId, currentTaskTitle]);

    useEffect(() => {
      if (!agentSidebarSessionId) return;
      void reconnectAgentTransport();
    }, [agentSidebarSessionId, reconnectAgentTransport]);

    useEffect(() => {
      if (!parentConversationSessionId) return undefined;

      const cleanup = subscribeSubagentStatusEvents(
        parentConversationSessionId,
        (event) => {
          handleSubagentStatusEvent(event);
          setActiveSubagents((current) => upsertActiveSubagent(current, event));
          if (event.status === "completed" || event.status === "error" || !event.isActive) {
            void refreshAgentChanges();
          }
          setConversationState((current) => {
            let changed = false;
            const nextEntries = current.entries.map((entry) => {
              if (entry.kind !== "subagent" || entry.childRunId !== event.childRunId) return entry;
              changed = true;
              return {
                ...entry,
                subagent: event,
              };
            });
            return changed ? { entries: nextEntries } : current;
          });
        },
        (error) => {
          console.warn("Subagent status stream disconnected", error);
        },
      );

      void joinSubagentStatusStream(parentConversationSessionId).catch((error) => {
        console.warn("Failed to join subagent status stream", error);
      });

      return () => {
        cleanup();
      };
    }, [handleSubagentStatusEvent, parentConversationSessionId, refreshAgentChanges]);

    useEffect(() => {
      if (!projectId) return;
      const subscription = subscribeBackgroundEvents(
        projectId,
        (event) => {
          if (event.type === "task_title_updated" && event.task_id && event.title) {
            const taskId = event.task_id;
            const title = event.title;
            if (taskId === currentTaskId) setCurrentTaskTitle(title);
            if (taskId === forkedFromTaskId) setForkedFromTaskTitle(title);
            queryClient.setQueriesData(
              { queryKey: ["tasks", projectId], exact: false },
              (current) => {
                if (!current || typeof current !== "object" || !("items" in current))
                  return current;
                const response = current as { items: TaskListItem[]; total: number };
                return {
                  ...response,
                  items: response.items.map((task) =>
                    task.id === taskId
                      ? { ...task, title, updatedAt: event.updated_at ?? task.updatedAt }
                      : task,
                  ),
                };
              },
            );
            queryClient.setQueryData(["task", taskId], (current) => {
              if (!current || typeof current !== "object") return current;
              return {
                ...current,
                title,
                updatedAt: event.updated_at ?? (current as { updatedAt?: string }).updatedAt,
              };
            });
            return;
          }

          if (event.type === "task_run_status_updated" && event.task_id) {
            const taskId = event.task_id;
            const isRunning = event.is_running === true;
            if (
              event.is_running === false &&
              event.agent_session_id &&
              !queryClient.getQueryData(["task", taskId])
            ) {
              void agentSidebarRef.current?.refreshCanContinue(event.agent_session_id);
            }
            queryClient.setQueryData(["task", taskId], (current) => {
              if (!current || typeof current !== "object") return current;
              return {
                ...current,
                isRunning,
                updatedAt: event.updated_at ?? (current as { updatedAt?: string }).updatedAt,
              };
            });
            void queryClient.invalidateQueries({
              queryKey: ["tasks", projectId],
              exact: false,
            });
          }
        },
        () => {
          console.warn("Background event stream disconnected");
        },
      );
      return () => subscription.close();
    }, [currentTaskId, forkedFromTaskId, projectId, queryClient]);

    const loadTaskById = useCallback(
      async (
        taskId: string,
        options: {
          initialTask?: TaskListItem;
          onNotFound?: () => void;
        } = {},
      ): Promise<boolean> => {
        const generation = ++taskLoadGenerationRef.current;
        agentSidebar.invalidatePagination();
        sessionEntryRequestedRef.current = false;
        setIsEditingTaskTitle(false);
        setIsSavingTaskTitle(false);
        setView("tasks");
        setIsLoadingTask(true);

        try {
          const bundle = await loadAgentTaskBundle(taskId, {
            fetchTask,
            fetchAgentSessionState,
            fetchActiveSubagents,
            fetchAgentSessionChangeSummary,
          });
          const fullTask = bundle.task;
          if (generation !== taskLoadGenerationRef.current) return false;

          if (!fullTask.agentSessionId) {
            toast.error(t("writing.aiSidebar.agentSessionNotFound"));
            setIsLoadingTask(false);
            return false;
          }
          const sessionId = fullTask.agentSessionId;

          const taskSnapshot = options.initialTask ?? {
            id: fullTask.id,
            projectId: fullTask.projectId,
            title: fullTask.title,
            tokenInput: fullTask.tokenInput,
            tokenOutput: fullTask.tokenOutput,
            tokenCache: fullTask.tokenCache,
            cost: fullTask.cost,
            contextInputTokens: fullTask.contextInputTokens,
            forkedFromTaskId: fullTask.forkedFromTaskId ?? null,
            forkedFromTaskTitle: fullTask.forkedFromTaskTitle ?? null,
            isRunning: fullTask.isRunning,
            isFavorited: fullTask.isFavorited,
            createdAt: fullTask.createdAt,
            updatedAt: fullTask.updatedAt,
          };

          const agentMessages = buildAgentMessagesFromTaskMessages(
            fullTask.messages,
            taskSnapshot,
            fullTask.createdAt,
          );

          const isRemoteRunning = bundle.sessionState?.isRunning ?? false;
          const restoredComposerOptions = extractSessionComposerOptions(
            sessionId,
            bundle.sessionState?.state,
          );
          const targetModelId = resolveEffectiveModelId(
            llmModelOptions,
            restoredComposerOptions?.modelId,
            selectedModelId,
            settings?.defaultModel,
          );
          const targetModelOption = llmModelOptions.find(
            (model) => getModelValue(model) === targetModelId,
          );

          agentSidebar.loadSession(sessionId, agentMessages, {
            taskId: fullTask.id,
            messagesCursor: fullTask.messagesCursor,
            messagesHasMore: fullTask.messagesHasMore,
            reconnect: true,
            isRemoteRunning,
            pendingInterrupts: bundle.sessionState?.interrupts,
            currentError: bundle.sessionState?.currentError,
            currentRoundId: bundle.sessionState
              ? typeof bundle.sessionState.state.current_revision_id === "string"
                ? bundle.sessionState.state.current_revision_id
                : null
              : fullTask.currentRevisionId,
            primaryAgentKey:
              typeof bundle.sessionState?.state.agent_key === "string"
                ? bundle.sessionState.state.agent_key
                : undefined,
            initialChanges: bundle.sessionChanges,
          });
          setSessionComposerOptions(restoredComposerOptions);
          setActiveSubagents(bundle.activeSubagentRows);
          setCurrentTaskId(fullTask.id);
          setCurrentTaskTitle(fullTask.title);
          setForkedFromTaskId(fullTask.forkedFromTaskId ?? null);
          setForkedFromTaskTitle(fullTask.forkedFromTaskTitle ?? null);
          setConversationState((current) => {
            const synced = syncParentConversationState(current, sessionId);
            const parentEntry = synced.entries[0];
            if (!parentEntry || parentEntry.kind !== "parent") return synced;
            return {
              entries: [
                {
                  ...parentEntry,
                  taskId: fullTask.id,
                  taskTitle: fullTask.title,
                },
                ...synced.entries.slice(1),
              ],
            };
          });
          setSessionTotalUsage({
            sessionId,
            taskId: fullTask.id,
            tokenInput: fullTask.tokenInput,
            tokenOutput: fullTask.tokenOutput,
            tokenCache: fullTask.tokenCache,
            cost: fullTask.cost,
          });
          setConversationUsageBySession((current) => ({
            ...current,
            [sessionId]: buildTaskConversationUsage(
              fullTask,
              targetModelOption?.contextWindow ?? DEFAULT_CONTEXT_LENGTH,
            ),
          }));

          sessionEntryRequestedRef.current = Boolean(options.initialTask);
          setIsLoadingTask(false);
          return true;
        } catch (error) {
          if (generation !== taskLoadGenerationRef.current) return false;
          if (isAxiosError(error) && error.response?.status === 404) {
            options.onNotFound?.();
          }
          setIsLoadingTask(false);
          toast.error(t("writing.aiSidebar.taskLoadFailed"));
          return false;
        }
      },
      [agentSidebar, llmModelOptions, selectedModelId, settings?.defaultModel, t],
    );

    const loadTask = useCallback(
      async (task: TaskListItem) => {
        void loadTaskById(task.id, {
          initialTask: task,
        });
      },
      [loadTaskById],
    );

    useEffect(() => {
      if (!initialTaskIdRef.current) return;
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled || !initialTaskIdRef.current) return;
        const taskId = initialTaskIdRef.current;
        initialTaskIdRef.current = undefined;
        void loadTaskById(taskId);
      });
      return () => {
        cancelled = true;
      };
    }, [loadTaskById]);

    const handleToggleFavorite = useCallback(
      (taskId: string, isFavorited: boolean) => {
        updateTaskMutation.mutate({
          taskId,
          data: { is_favorited: isFavorited },
        });
      },
      [updateTaskMutation],
    );

    const handleRenameTask = useCallback(
      async (taskId: string, title: string) => {
        const nextSeq = (taskRenameSeqRef.current.get(taskId) ?? 0) + 1;
        taskRenameSeqRef.current.set(taskId, nextSeq);
        await updateTaskMutation.mutateAsync({
          taskId,
          data: { title },
        });
        if (
          taskRenameSeqRef.current.get(taskId) === nextSeq &&
          currentTaskIdRef.current === taskId
        ) {
          setCurrentTaskTitle(title);
        }
      },
      [updateTaskMutation],
    );

    const handleCommitHeaderTitleEdit = useCallback(
      async (nextTitle: string) => {
        const trimmedTitle = nextTitle.trim();
        const submittedTaskId = currentTaskId;
        const submittedGeneration = taskLoadGenerationRef.current;
        if (!submittedTaskId || !trimmedTitle || trimmedTitle === currentTaskTitle) {
          setIsEditingTaskTitle(false);
          return;
        }
        setIsSavingTaskTitle(true);
        try {
          const renamePromise = handleRenameTask(submittedTaskId, trimmedTitle);
          const submittedRenameSeq = taskRenameSeqRef.current.get(submittedTaskId);
          await renamePromise;
          if (taskRenameSeqRef.current.get(submittedTaskId) !== submittedRenameSeq) {
            return;
          }
          if (taskLoadGenerationRef.current === submittedGeneration) {
            handleAgentTaskTitleUpdated(submittedTaskId, trimmedTitle);
          } else {
            updateTaskTitleCache(submittedTaskId, trimmedTitle);
            if (currentTaskIdRef.current === submittedTaskId) {
              setCurrentTaskTitle(trimmedTitle);
            }
          }
        } catch {
          // useUpdateTask already surfaces the error toast.
        } finally {
          if (taskLoadGenerationRef.current === submittedGeneration) {
            setIsSavingTaskTitle(false);
            setIsEditingTaskTitle(false);
          }
        }
      },
      [
        currentTaskId,
        currentTaskTitle,
        handleAgentTaskTitleUpdated,
        handleRenameTask,
        updateTaskTitleCache,
      ],
    );

    const handleJumpToForkSource = useCallback(() => {
      if (!forkedFromTaskId || isLoadingTask) return;
      const targetId = forkedFromTaskId;
      void loadTaskById(targetId, {
        onNotFound: () => {
          setForkedFromTaskId((current) => (current === targetId ? null : current));
        },
      });
    }, [forkedFromTaskId, isLoadingTask, loadTaskById]);

    const backToTaskList = useCallback(() => {
      sessionEntryRequestedRef.current = false;
      taskLoadGenerationRef.current += 1;
      setSessionTotalUsage(createSessionTotalUsageState());
      setConversationUsageBySession({});
      setSessionComposerOptions(null);

      agentSidebar.resetSession();

      setConversationState(createConversationStackState(""));
      setActiveSubagents([]);
      setView("tasks");
      setIsLoadingTask(false);
      setIsEditingTaskTitle(false);
      setIsSavingTaskTitle(false);
      setCurrentTaskId(null);
      setCurrentTaskTitle("");
      setForkedFromTaskId(null);
      setForkedFromTaskTitle(null);
      void refetchRecentTasks();
    }, [agentSidebar, refetchRecentTasks]);

    const openAllTasks = useCallback(() => {
      queryClient.invalidateQueries({ queryKey: ["tasks", projectId], exact: false });
      setView("allTasks");
    }, [projectId, queryClient]);

    const latestChapterOrder = useMemo(
      () =>
        Math.max(
          0,
          ...(chaptersData?.volumes ?? []).flatMap((volume) =>
            volume.chapters.map((chapter) => chapter.order),
          ),
        ),
      [chaptersData?.volumes],
    );

    const hasIncompleteContextSummaries = useMemo(() => {
      const maintenance = summaryPanelData?.maintenance;
      if (!maintenance || latestChapterOrder <= 0) return false;

      const midStartOrder = Math.max(
        1,
        latestChapterOrder - CONTEXT_NEAR_FIELD_CHAPTER_COUNT - CONTEXT_MID_FIELD_CHAPTER_COUNT,
      );
      const midEndOrder = latestChapterOrder - CONTEXT_NEAR_FIELD_CHAPTER_COUNT - 1;
      const hasIncompleteMidSummaries =
        midEndOrder >= midStartOrder &&
        maintenance.missingOrFailedChapterSummaries.some((item) => {
          if (!needsContextCompletionWarning(item.status, item.isStale)) return false;
          return item.chapterOrder >= midStartOrder && item.chapterOrder <= midEndOrder;
        });

      const farMaxEndOrder =
        latestChapterOrder - CONTEXT_NEAR_FIELD_CHAPTER_COUNT - CONTEXT_MID_FIELD_CHAPTER_COUNT - 1;
      const hasIncompleteFarSummaries =
        farMaxEndOrder >= 1 &&
        maintenance.missingOrFailedLongTermSummaries.some((item) => {
          if (!needsContextCompletionWarning(item.status, item.isStale)) return false;
          return item.endOrder <= farMaxEndOrder;
        });

      return hasIncompleteMidSummaries || hasIncompleteFarSummaries;
    }, [latestChapterOrder, summaryPanelData?.maintenance]);

    const performSend = useCallback(
      (messageOverride?: string) => {
        const hasCurrentTask = Boolean(agentSidebar.sessionId);
        const message = messageOverride ?? inputValueRef.current;

        if (!hasCurrentTask && message.trim()) {
          const title = message.trim();
          setCurrentTaskTitle(title.length > 50 ? `${title.slice(0, 50)}...` : title);
        }

        void agentSidebar.onSend(messageOverride);
      },
      [agentSidebar],
    );

    const handleSend = useCallback(
      (messageOverride?: string) => {
        const snapshotMessage = messageOverride ?? inputValueRef.current;
        if (!snapshotMessage.trim() && pendingAttachments.length === 0) return;
        if (!hasIncompleteContextSummaries) {
          performSend(snapshotMessage);
          return;
        }

        pendingSendActionRef.current = () => performSend(snapshotMessage);
        setSummaryWarningOpen(true);
      },
      [hasIncompleteContextSummaries, pendingAttachments.length, performSend],
    );

    const handleConfirmSummaryWarning = useCallback(() => {
      setSummaryWarningOpen(false);
      const action = pendingSendActionRef.current;
      pendingSendActionRef.current = null;
      action?.();
    }, []);

    const handleSummaryWarningOpenChange = useCallback((open: boolean) => {
      setSummaryWarningOpen(open);
      if (!open) pendingSendActionRef.current = null;
    }, []);

    const handleAbort = useCallback(() => {
      agentSidebar.onAbort();
    }, [agentSidebar]);

    const canCompactAgentSession =
      Boolean(agentSidebar.sessionId) &&
      !isViewingSubagent &&
      !isLoadingTask &&
      !agentSidebar.isRunning &&
      !agentSidebar.isCompacting &&
      (agentSidebar.status === "idle" ||
        agentSidebar.status === "completed" ||
        agentSidebar.status === "error");
    const compactionTooltip = agentSidebar.isCompacting
      ? t("assistant.compactionInProgressTooltip")
      : isLoadingTask
        ? t("assistant.compactionLoadingSession")
        : isViewingSubagent
          ? t("assistant.compactionSubagentDisabled")
          : agentSidebar.isRunning
            ? t("assistant.compactionRunningDisabled")
            : agentSidebar.status === "waiting_answer" || agentSidebar.status === "waiting_approval"
              ? t("assistant.compactionPendingActionRequired")
              : agentSidebar.sessionId
                ? t("assistant.compactionAvailable")
                : t("assistant.compactionNoSession");
    const handleCompactSession = useCallback(() => {
      if (!canCompactAgentSession) return;
      void agentSidebar.compactSession();
    }, [agentSidebar, canCompactAgentSession]);

    const canOpenSessionChanges =
      !isViewingSubagent && Boolean(agentSidebar.sessionId) && sessionChangesSummary.itemCount > 0;
    const handleOpenSessionChanges = useCallback(() => {
      if (!canOpenSessionChanges) return;
      setSessionChangesDialogSummary(null);
      setSessionChangesDialogRevisionId(null);
      setIsSessionChangesOpen(true);
    }, [canOpenSessionChanges]);

    const handleModelChange = useCallback((nextModelId: string) => {
      latestComposerSelectionRef.current = {
        ...latestComposerSelectionRef.current,
        modelId: nextModelId,
        reasoningEffort: null,
      };
      setSelectedModelId(nextModelId);
      setSessionComposerOptions((current) => {
        const sessionId = current?.sessionId ?? agentSidebarRef.current?.sessionId;
        if (!sessionId) return null;
        return {
          sessionId,
          agentKey: current?.agentKey ?? null,
          modelId: nextModelId,
          reasoningEffort: null,
        };
      });
      window.localStorage.setItem(ASSISTANT_MODEL_STORAGE_KEY, nextModelId);
    }, []);

    const handleReasoningEffortChange = useCallback(
      (nextReasoningEffort: ReasoningEffort) => {
        if (!effectiveModelId) return;
        latestComposerSelectionRef.current = {
          ...latestComposerSelectionRef.current,
          modelId: effectiveModelId,
          reasoningEffort: nextReasoningEffort,
        };
        setSessionComposerOptions((current) => {
          const sessionId = current?.sessionId ?? agentSidebarRef.current?.sessionId;
          if (!sessionId) return null;
          return {
            sessionId,
            agentKey: current?.agentKey ?? null,
            modelId: effectiveModelId,
            reasoningEffort: nextReasoningEffort,
          };
        });
        const nextStoredEfforts = {
          ...readStoredReasoningEfforts(),
          [effectiveModelId]: nextReasoningEffort,
        };
        setStoredReasoningEfforts(nextStoredEfforts);
        window.localStorage.setItem(
          ASSISTANT_REASONING_EFFORT_STORAGE_KEY,
          JSON.stringify(nextStoredEfforts),
        );
      },
      [effectiveModelId],
    );

    const handleAgentChange = useCallback((nextAgentKey: string) => {
      latestComposerSelectionRef.current = {
        ...latestComposerSelectionRef.current,
        agentKey: nextAgentKey,
      };
      setSelectedAgentKey(nextAgentKey);
      setSessionComposerOptions((current) => {
        const sessionId = current?.sessionId ?? agentSidebarRef.current?.sessionId;
        if (!sessionId) return null;
        return {
          sessionId,
          agentKey: nextAgentKey,
          modelId: current?.modelId ?? null,
          reasoningEffort: current?.reasoningEffort ?? null,
        };
      });
      window.localStorage.setItem(ASSISTANT_AGENT_STORAGE_KEY, nextAgentKey);
    }, []);

    const agentSelectorOptions = useMemo(
      () =>
        primaryAgents.map((d) => ({
          value: d.key,
          label: d.display_name || d.key,
          description: getAgentDisplayDescription(d.key, d.description || "") || undefined,
          labelColor: getAgentIconColor(d.color),
          prefix: (
            <AgentBrandIcon
              color={d.color}
              icon={d.icon}
              size={14}
            />
          ),
        })),
      [primaryAgents],
    );

    const handleGoToSettings = useCallback(() => {
      openSettings({ category: "models", modelTab: "llm" });
    }, [openSettings]);

    const handleOpenSubagent = useCallback(
      (subagent: ActiveSubagentState) => {
        if (!parentConversationSessionId) return;
        taskLoadGenerationRef.current += 1;
        agentSidebarRef.current?.invalidatePagination();
        setIsEditingTaskTitle(false);
        setIsSavingTaskTitle(false);
        setView("tasks");
        setConversationState((current) =>
          openSubagentConversation(current, parentConversationSessionId, subagent),
        );
      },
      [parentConversationSessionId],
    );

    const handleReturnToPrimary = useCallback(async () => {
      const parentEntry = conversationState.entries[0];
      if (
        !agentSidebar.sessionId &&
        parentEntry?.kind === "parent" &&
        typeof parentEntry.taskId === "string" &&
        parentEntry.taskId
      ) {
        const restored = await loadTaskById(parentEntry.taskId);
        if (!restored) return;
      }
      setConversationState((current) => returnToPrimaryConversation(current));
    }, [agentSidebar.sessionId, conversationState.entries, loadTaskById]);

    const recentTasks = tasksData?.items ?? [];
    const hasRecentTasks = recentTasks.length > 0;

    const hasActiveTask = Boolean(parentConversationSessionId);

    const isSendingMessage = agentSidebar.isRunning;
    const shouldShowSubagentConversation = isViewingSubagent;
    const shouldShowParentSubagentStrip =
      view === "tasks" &&
      hasActiveTask &&
      !isLoadingTask &&
      !isViewingSubagent &&
      activeSubagents.length > 0;
    const subagentSpecialPanels = useMemo(
      () => getAgentSpecialPanels(subagentSession.messages),
      [subagentSession.messages],
    );
    const subagentHeaderLabel = formatSubagentDisplayLabel(
      subagentSession.session?.agentKey ?? currentSubagentSnapshot?.agentKey,
      subagentSession.session?.agentNumber ?? currentSubagentSnapshot?.agentNumber,
    );
    const subagentStatusValue =
      subagentSession.session?.status ?? currentSubagentSnapshot?.status ?? "";
    const subagentStatusLabel = getSubagentStatusLabel(subagentStatusValue, t);
    const subagentReadOnlyMessage = (
      <span className="ai-sidebar-readonly-message">
        {!subagentStatusValue ? <span>{t("writing.aiSidebar.subagentInactive")} · </span> : null}
        <span>{t("writing.aiSidebar.subagentReadOnly")}</span>
        <button
          type="button"
          className="ai-sidebar-readonly-return-link"
          onClick={() => {
            void handleReturnToPrimary();
          }}
          aria-label={t("writing.aiSidebar.returnToPrimary")}
        >
          <span className="ai-sidebar-readonly-return-label">
            {t("writing.aiSidebar.returnToPrimary")}
          </span>
          <SquareArrowOutUpRight
            size={12}
            strokeWidth={2}
            className="ai-sidebar-readonly-return-icon"
            aria-hidden="true"
          />
        </button>
      </span>
    );
    const headerBackLabel = isViewingSubagent
      ? t("writing.aiSidebar.returnToPrimary")
      : t("common.back");
    const handleHeaderBack = isViewingSubagent ? handleReturnToPrimary : backToTaskList;
    const isForkedSession = Boolean(forkedFromTaskId || forkedFromTaskTitle);
    const forkSourceLabel = forkedFromTaskTitle?.trim() || t("assistant.taskFallbackTitle");
    const forkTooltipText = t("assistant.forkedFrom", { title: forkSourceLabel });
    const displayTaskTitle = currentTaskTitle || t("assistant.taskFallbackTitle");
    const canEditTaskTitle = Boolean(currentTaskId) && !isViewingSubagent && !isLoadingTask;
    const forkTooltipContent = (
      <span
        className={
          forkedFromTaskId
            ? "ai-sidebar-fork-tooltip ai-sidebar-fork-tooltip--interactive"
            : "ai-sidebar-fork-tooltip"
        }
        onClick={
          forkedFromTaskId
            ? (event) => {
                event.stopPropagation();
                handleJumpToForkSource();
              }
            : undefined
        }
      >
        <span className="ai-sidebar-fork-tooltip-text">{forkTooltipText}</span>
        {forkedFromTaskId ? (
          <SquareArrowOutUpRight
            size={12}
            aria-hidden="true"
          />
        ) : null}
      </span>
    );

    return (
      <Flex
        direction="column"
        height="100%"
        className="ai-sidebar-shell"
      >
        {isMobileOverlay && view !== "allTasks" && !hasActiveTask && (
          <Box className="ai-sidebar-header ai-sidebar-mobile-back">
            <Flex
              align="center"
              className="ai-sidebar-task-header-row"
            >
              <IconButton
                variant="ghost"
                color="gray"
                highContrast
                size="1"
                onClick={onClose}
                aria-label={t("common.close")}
              >
                <ArrowLeft size={16} />
              </IconButton>
            </Flex>
          </Box>
        )}

        {view !== "allTasks" && hasActiveTask && (
          <Box className="ai-sidebar-header">
            <Flex
              align="center"
              justify="between"
              gap="2"
              className="ai-sidebar-task-header-row"
            >
              <Flex
                align="center"
                gap="2"
                className="ai-sidebar-task-title-wrap"
              >
                <IconButton
                  variant="ghost"
                  color="gray"
                  highContrast
                  size="1"
                  className="ai-sidebar-task-back-button"
                  onClick={handleHeaderBack}
                  aria-label={headerBackLabel}
                >
                  <ArrowLeft size={16} />
                </IconButton>
                {isViewingSubagent ? (
                  <Flex
                    align="center"
                    gap="2"
                    className="ai-sidebar-task-title-stack"
                  >
                    <Text
                      size="2"
                      weight="medium"
                      title={subagentHeaderLabel || t("assistant.subagentFallbackTitle")}
                      className="ai-sidebar-task-title"
                    >
                      {subagentHeaderLabel || t("assistant.subagentFallbackTitle")}
                    </Text>
                    <Text
                      size="1"
                      color="gray"
                      className="ai-sidebar-task-subtitle"
                    >
                      {subagentStatusLabel}
                    </Text>
                  </Flex>
                ) : (
                  <Flex
                    align="center"
                    className="ai-sidebar-task-title-group"
                  >
                    {isEditingTaskTitle && canEditTaskTitle ? (
                      <TaskRenameInput
                        key={currentTaskId ?? "active-task-title"}
                        initialValue={currentTaskTitle}
                        disabled={isSavingTaskTitle}
                        className="ai-sidebar-task-title-input"
                        ariaLabel={t("assistant.renameTaskTitleLabel")}
                        onConfirm={handleCommitHeaderTitleEdit}
                        onCancel={() => setIsEditingTaskTitle(false)}
                      />
                    ) : canEditTaskTitle ? (
                      <button
                        type="button"
                        className="ai-sidebar-task-title-button"
                        title={displayTaskTitle}
                        aria-label={t("assistant.renameTaskTitleAction", {
                          title: displayTaskTitle,
                        })}
                        onClick={() => setIsEditingTaskTitle(true)}
                      >
                        <Text
                          size="2"
                          weight="medium"
                          className="ai-sidebar-task-title"
                        >
                          {displayTaskTitle}
                        </Text>
                      </button>
                    ) : (
                      <Text
                        size="2"
                        weight="medium"
                        title={displayTaskTitle}
                        className="ai-sidebar-task-title"
                      >
                        {displayTaskTitle}
                      </Text>
                    )}
                    {isForkedSession ? (
                      <Tooltip content={forkTooltipContent}>
                        {forkedFromTaskId ? (
                          <button
                            type="button"
                            className="ai-sidebar-fork-badge ai-sidebar-fork-badge--interactive"
                            onClick={handleJumpToForkSource}
                            aria-label={forkTooltipText}
                          >
                            <GitFork
                              size={13}
                              aria-hidden="true"
                            />
                          </button>
                        ) : (
                          <span
                            className="ai-sidebar-fork-badge"
                            role="img"
                            aria-label={forkTooltipText}
                          >
                            <GitFork
                              size={13}
                              aria-hidden="true"
                            />
                          </span>
                        )}
                      </Tooltip>
                    ) : null}
                  </Flex>
                )}
              </Flex>

              <Flex
                align="center"
                gap="1"
                className="ai-sidebar-task-actions"
              >
                <Tooltip content={compactionTooltip}>
                  <IconButton
                    variant="ghost"
                    color="gray"
                    size="1"
                    onClick={handleCompactSession}
                    disabled={!canCompactAgentSession}
                    aria-label={t("assistant.compactContext")}
                    aria-busy={agentSidebar.isCompacting || undefined}
                  >
                    {agentSidebar.isCompacting ? (
                      <Spinner size={18} />
                    ) : (
                      <ListChevronsDownUp size={16} />
                    )}
                  </IconButton>
                </Tooltip>
                <Tooltip
                  content={
                    canOpenSessionChanges
                      ? t("assistant.sessionChanges.open")
                      : t("assistant.sessionChanges.noChanges")
                  }
                >
                  <IconButton
                    variant="ghost"
                    color="gray"
                    size="1"
                    onClick={handleOpenSessionChanges}
                    disabled={!canOpenSessionChanges}
                    aria-label={t("assistant.sessionChanges.open")}
                    aria-pressed={isSessionChangesOpen}
                  >
                    <FileDiff size={16} />
                  </IconButton>
                </Tooltip>
                <Tooltip content={t("assistant.history")}>
                  <IconButton
                    variant="ghost"
                    color="gray"
                    size="1"
                    onClick={openAllTasks}
                    aria-label={t("assistant.history")}
                  >
                    <History size={16} />
                  </IconButton>
                </Tooltip>
                <Tooltip content={t("assistant.newTask")}>
                  <IconButton
                    variant="ghost"
                    color="gray"
                    size="1"
                    onClick={backToTaskList}
                    aria-label={t("assistant.newTask")}
                  >
                    <SquarePen size={16} />
                  </IconButton>
                </Tooltip>
              </Flex>
            </Flex>
            <Flex
              align="center"
              justify="between"
              gap="3"
              className="ai-sidebar-token-row"
            >
              <Flex
                align="center"
                gap="2"
                className="ai-sidebar-token-metrics"
              >
                <Text
                  size="1"
                  weight="medium"
                  color="gray"
                >
                  {t("assistant.tokens")}
                </Text>
                <Tooltip
                  content={t("assistant.totalOutputTokens", {
                    count: sessionTotalDisplay.tokenOutput,
                  })}
                >
                  <Flex
                    align="center"
                    gap="1"
                    className="ai-sidebar-token-metric"
                  >
                    <ArrowBigUp size={13} />
                    <Text
                      as="span"
                      size="1"
                    >
                      <AnimatedTokenCount value={sessionTotalDisplay.tokenOutput} />
                    </Text>
                  </Flex>
                </Tooltip>
                <Tooltip
                  content={t("assistant.totalInputTokens", {
                    count: sessionTotalDisplay.tokenInput,
                  })}
                >
                  <Flex
                    align="center"
                    gap="1"
                    className="ai-sidebar-token-metric"
                  >
                    <ArrowBigDown size={13} />
                    <Text
                      as="span"
                      size="1"
                    >
                      <AnimatedTokenCount value={sessionTotalDisplay.tokenInput} />
                    </Text>
                  </Flex>
                </Tooltip>
                <Tooltip
                  content={t("assistant.cachedTokens", { count: sessionTotalDisplay.tokenCache })}
                >
                  <Flex
                    align="center"
                    gap="1"
                    className="ai-sidebar-token-metric"
                  >
                    <Layers2 size={13} />
                    <Text
                      as="span"
                      size="1"
                    >
                      <AnimatedTokenCount value={sessionTotalDisplay.tokenCache} />
                    </Text>
                  </Flex>
                </Tooltip>
              </Flex>
              {sessionTotalDisplay.cost > 0 ? (
                <Tooltip
                  content={t("assistant.totalCost", {
                    cost: formatDetailedCost(sessionTotalDisplay.cost),
                  })}
                >
                  <Flex
                    align="center"
                    className="ai-sidebar-cost ai-sidebar-token-metric"
                  >
                    <Text
                      as="span"
                      size="1"
                      className="ai-sidebar-token-number"
                    >
                      $ {formatCost(sessionTotalDisplay.cost)}
                    </Text>
                  </Flex>
                </Tooltip>
              ) : null}
              <Flex
                align="center"
                className="ai-sidebar-context-wrap"
              >
                <Tooltip content={contextUsageTooltip}>
                  <Box
                    asChild
                    className="ai-sidebar-context-indicator-hitbox"
                  >
                    <CircularProgress
                      value={currentConversationUsage.contextInputTokens}
                      max={currentConversationUsage.contextLength}
                      size={16}
                      strokeWidth={1.75}
                      ariaLabel={t("assistant.contextUsage")}
                    />
                  </Box>
                </Tooltip>
              </Flex>
            </Flex>
          </Box>
        )}

        {shouldShowParentSubagentStrip ? (
          <Box className="ai-sidebar-subagent-strip-wrap">
            <ActiveSubagentList
              items={activeSubagents}
              title={t("writing.aiSidebar.activeSubagents")}
              onOpen={handleOpenSubagent}
            />
          </Box>
        ) : null}

        {view === "allTasks" ? (
          <AllTasksPage
            projectId={projectId}
            onBack={() => {
              setView("tasks");
              void refetchRecentTasks();
            }}
            onTaskClick={loadTask}
            onRenameTask={handleRenameTask}
          />
        ) : (
          <>
            <Box
              ref={setHistoryStatusHost}
              className="ai-sidebar-history-status-host"
            />
            <Box
              ref={setMessageViewport}
              className="ai-sidebar-messages ai-sidebar-messages--frame"
            >
              {isLoadingTask || (shouldShowSubagentConversation && subagentSession.isLoading) ? (
                <AgentMessagesLoading
                  scrollParent={messageViewport}
                  onLoadingChange={setIsMessagesLoading}
                />
              ) : null}
              {isLoadingTask ||
              (shouldShowSubagentConversation &&
                subagentSession.isLoading) ? null : shouldShowSubagentConversation ? (
                <div
                  style={{ display: "contents" }}
                  data-plugin-selection-subagent-run-id={
                    currentConversation?.kind === "subagent"
                      ? currentConversation.childRunId
                      : undefined
                  }
                  data-plugin-selection-subagent-thread-id={
                    currentConversation?.kind === "subagent"
                      ? currentConversation.childThreadId
                      : undefined
                  }
                  data-plugin-selection-subagent-agent-key={
                    subagentSession.session?.agentKey ??
                    currentSubagentSnapshot?.agentKey ??
                    undefined
                  }
                  data-plugin-selection-subagent-agent-number={
                    subagentSession.session?.agentNumber ??
                    currentSubagentSnapshot?.agentNumber ??
                    undefined
                  }
                >
                  <AgentMessages
                    messages={subagentSession.messages}
                    onLoadingChange={setIsMessagesLoading}
                    historyStatusHost={historyStatusHost}
                    onLoadEarlier={subagentSession.loadEarlier}
                    isLoadingEarlier={subagentSession.isLoadingEarlier}
                    messagesHasMore={subagentSession.messagesHasMore}
                    hasEarlierError={subagentSession.hasEarlierError}
                    historyGeneration={subagentSession.generation}
                    isRunning={subagentSession.isRunning}
                    isRollbacking={false}
                    status={subagentSession.status}
                    currentStage={subagentSession.currentStage}
                    scrollToBottomKey={
                      currentConversation?.kind === "subagent"
                        ? currentConversation.childRunId + `:${subagentSession.sessionLoadVersion}`
                        : undefined
                    }
                    onRollback={async () => null}
                    onAbortRetry={subagentSession.cancelSession}
                    changes={currentSubagentChanges}
                    onOpenChanges={handleOpenChangeSummary}
                    onAtBottomChange={setIsMessagesAtBottom}
                    scrollToBottomFnRef={scrollToBottomFnRef}
                  />
                </div>
              ) : !hasActiveTask ? (
                <RecentTasksCard
                  tasks={recentTasks}
                  hasRecentTasks={hasRecentTasks}
                  onTaskClick={loadTask}
                  onToggleFavorite={handleToggleFavorite}
                  onRenameTask={handleRenameTask}
                  onViewAll={openAllTasks}
                />
              ) : (
                agentSidebar.MessagesComponent
              )}
            </Box>

            <div
              className="ai-sidebar-scroll-to-bottom"
              data-visible={!isLoadingTask && hasActiveTask && !isMessagesAtBottom}
            >
              <IconButton
                size="2"
                variant="solid"
                color="gray"
                onClick={() => scrollToBottomFnRef.current?.()}
                aria-label={t("assistant.scrollToBottom")}
              >
                <ArrowDown size={16} />
              </IconButton>
            </div>

            <IsolatedAgentInput
              inputValueRef={inputValueRef}
              externalInputSetterRef={externalInputSetterRef}
              voiceScope={`${projectId}:${currentTaskId ?? "new"}:${agentSidebar.sessionId ?? "new"}`}
              sessionKey={currentTaskId ?? "draft"}
              onComposerActionsReady={(actions) => {
                composerActionsRef.current = actions;
              }}
              specialPanels={
                isViewingSubagent ? (
                  <AgentSpecialPanels
                    panels={subagentSpecialPanels}
                    embedded
                    onApproveTool={subagentSession.handleToolApproval}
                    readOnly
                  />
                ) : (
                  agentSidebar.SpecialPanelsComponent
                )
              }
              attachments={pendingAttachments}
              projectId={projectId}
              modelId={effectiveModelId}
              models={llmModelOptions}
              reasoningEffort={reasoningEffort}
              isSending={isSendingMessage}
              canContinue={
                !isViewingSubagent &&
                !isLoadingTask &&
                !isMessagesLoading &&
                !agentSidebar.isCompacting &&
                !agentSidebar.isRollbacking &&
                projectedSubagentSpecialPanels.length === 0 &&
                agentSidebar.canContinue
              }
              isContinuing={agentSidebar.isContinuing}
              isStopping={agentSidebar.isStopping}
              onContinue={isViewingSubagent ? undefined : agentSidebar.onContinue}
              disabled={
                isViewingSubagent || isLoadingTask || isMessagesLoading || agentSidebar.isStopping
              }
              pendingMessage={isViewingSubagent ? null : agentSidebar.pendingMessage}
              isModelsLoading={isModelsLoading}
              modelsError={!!modelsError}
              onAttachmentsChange={setPendingAttachments}
              onUploadAttachments={async (files) => {
                setPendingAttachments((current) => [
                  ...current,
                  ...files.map((file) => ({
                    id: crypto.randomUUID(),
                    file,
                    previewUrl: URL.createObjectURL(file),
                    status: "pending" as const,
                  })),
                ]);
              }}
              onSend={isViewingSubagent ? () => undefined : handleSend}
              onAbort={isViewingSubagent ? () => undefined : handleAbort}
              onCancelPendingMessage={
                isViewingSubagent ? undefined : agentSidebar.onCancelPendingMessage
              }
              onOpenMentionChapter={onOpenMentionChapter}
              onModelChange={handleModelChange}
              onReasoningEffortChange={handleReasoningEffortChange}
              agentKey={effectiveAgentKey}
              agentOptions={agentSelectorOptions}
              onAgentChange={handleAgentChange}
              onGoToSettings={handleGoToSettings}
              agentStatus={isViewingSubagent ? subagentSession.status : agentSidebar.status}
              toolApprovalBypassEnabled={isToolApprovalBypassEnabled}
              toolApprovalBypassDisabled={!settings || isTogglingToolApprovalBypass}
              onToggleToolApprovalBypass={handleToggleToolApprovalBypass}
              forceSpecialPanels={!isViewingSubagent && projectedSubagentSpecialPanels.length > 0}
              readOnly={isViewingSubagent}
              readOnlyMessage={subagentReadOnlyMessage}
            />
            <ConfirmDialog
              open={summaryWarningOpen}
              onOpenChange={handleSummaryWarningOpenChange}
              onConfirm={handleConfirmSummaryWarning}
              title={t("assistant.summaryWarningTitle")}
              description={t("assistant.summaryWarningDescription")}
              confirmText={t("assistant.summaryWarningConfirm")}
              cancelText={t("common.cancel")}
              confirmColor="blue"
            />
          </>
        )}
        {agentSidebar.isRollbacking ? (
          <Flex
            className="ai-sidebar-rollback-overlay"
            align="center"
            justify="center"
            role="status"
            aria-live="polite"
          >
            <Flex
              className="ai-sidebar-rollback-panel"
              align="center"
              justify="center"
              gap="3"
            >
              <Spinner size={18} />
              <Text
                size="2"
                weight="medium"
                className="ai-sidebar-rollback-text"
              >
                {t("assistant.rollbacking")}
              </Text>
            </Flex>
          </Flex>
        ) : null}
        <AgentSessionChangesDialog
          key={agentSidebar.sessionId ?? "no-session"}
          changes={agentSidebar.changes}
          details={agentSidebar.changeDetails}
          detailsRevisionId={agentSidebar.changeDetailsRevisionId}
          onLoadDetails={agentSidebar.loadChangeDetails}
          revisionId={sessionChangesDialogRevisionId}
          summaryOverride={sessionChangesDialogSummary}
          open={isSessionChangesOpen}
          onOpenChange={setIsSessionChangesOpen}
        />
      </Flex>
    );
  },
);
