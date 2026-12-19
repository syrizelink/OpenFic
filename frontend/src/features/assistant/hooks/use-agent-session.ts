/**
 * Agent Hook
 *
 * Agent 会话管理 Hook
 */

import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { useState, useCallback, useEffect, useRef } from "react";

import { toast } from "@/components";
import { useCharactersStore } from "@/features/characters/store/use-characters-store";
import type { Settings } from "@/features/settings/lib/settings.types";
import { useWorldInfoStore } from "@/features/world-info/store/use-world-info-store";
import { invalidateWritingEditorEntityQueries } from "@/features/writing/hooks/use-writing-editor-entity";
import { useTabsStore } from "@/features/writing/store/use-tabs-store";
import i18n from "@/i18n";
import type {
  AgentAttachment,
  AgentAttachmentError,
  AgentMessage,
  AgentRunError,
  AgentPendingMessage,
  AgentSessionChanges,
  AgentSessionCreateResponse,
  AgentSessionStatus,
  AgentEvent,
  ClarificationQuestion,
  ReasoningEffort,
} from "@/lib/agent.types";
import type { TokenUsageState } from "@/lib/agent.types";
import type { AgentForkResponse } from "@/lib/agent.types";
import {
  cancelPendingAgentMessage,
  compactAgentSession,
  continueAgentSession,
  createAgentSession,
  forkAgentSession,
  sendAgentMessage,
  submitAgentQuestionAnswer,
  submitAgentInterruptBatch,
  previewAgentRollback,
  rollbackAgentRevision,
  cancelAgentSession,
  fetchAgentSessionChangeSummary,
  fetchAgentSessionChanges,
  fetchAgentSessionState,
  fetchTask,
  uploadAgentAttachment,
  submitAgentToolApproval,
} from "@/lib/api-client";
import type { CharacterListResponse } from "@/lib/character.types";
import { showSystemNotification } from "@/lib/system-notification";
import type { WorldInfoEntryBriefListResponse } from "@/lib/world-info.types";

import type { ClarificationAnswerItem } from "../components/agent/message-blocks/messages/special/clarification-flow-state";
import {
  normalizeAgentAttachments,
  requiresAgentAttachmentProcessing,
  isSupportedAgentImage,
} from "../lib/agent-file-attachments";
import {
  getAgentNotificationType,
  getLastAssistantOutput,
  getLatestUserPrompt,
  getQuestionNotificationBody,
  isTerminalAgentError,
  shouldShowAgentNotification,
} from "../lib/agent-notifications";
import { joinAgentSession, subscribeAgentSessionEvents } from "../lib/agent-socket";
import {
  applyAgentTranscriptEventToLiveState,
  createAgentTranscriptLiveState,
  syncAgentTranscriptLiveState,
} from "../lib/agent-transcript-live-state";
import {
  abortCompactionTranscriptState,
  failCompactionTranscriptState,
  getStageTextForAgentKey,
  getStageTextForStageKey,
  restoreManualCompactionTranscriptState,
  type AgentTranscriptState,
} from "../lib/agent-transcript-state";
import { createApprovalPreviewToolMessage } from "../lib/chapter-tool-preview";
import { removeListItemFromCache } from "../lib/entity-list-cache";
import {
  applyPendingUserMessageEvent,
  createPendingUserMessage,
} from "../lib/pending-user-message-state";
import { clearRetryMessages } from "../lib/retry-message-state";
import {
  createStreamingDeltaCoalescer,
  isStreamingDeltaEvent,
} from "../lib/streaming-delta-coalescer";
import { buildAgentMessagesFromTaskMessages } from "../lib/task-message-agent-mapping";
import { applyTransportReconnectState } from "./agent-session-transport-state";
import { prependAgentMessages, useAgentMessagePagination } from "./use-agent-message-pagination";
import {
  cancelStreamingAgentMessages,
  shouldSuppressAgentErrorAfterCompactionError,
  shouldSuppressAgentEventAfterAbort,
} from "./use-agent-session-message-state";
import {
  AGENT_STAGE_TEXT,
  getBestEffortContinueStage,
  getLoadedAgentSessionState,
  hasRunningAsyncSubagent,
  shouldJoinLoadedAgentSession,
} from "./use-agent-session-reconnect";

interface AgentAttachmentInput {
  id?: string;
  file?: File;
  uploadedAttachment?: AgentAttachment;
}

interface AgentSendResult {
  sent: boolean;
  failedAttachmentIds: string[];
}

function isUserTextMessage(message: AgentMessage | undefined): message is AgentMessage {
  return Boolean(
    message &&
    (message.type === "user_request" || (message.type === "text" && message.role === "user")),
  );
}

function createOptimisticAttachment(
  input: AgentAttachmentInput,
  index: number,
): AgentAttachment | null {
  const clientId = input.id ?? `pending-attachment-${Date.now()}-${index}`;
  if (input.uploadedAttachment) {
    return {
      ...input.uploadedAttachment,
      clientId,
      status: "completed",
    };
  }
  if (!input.file) return null;

  return {
    id: clientId,
    clientId,
    sessionId: "",
    storageName: "",
    fileName: input.file.name,
    mimeType: input.file.type || "application/octet-stream",
    sizeBytes: input.file.size,
    contentLength: 0,
    width: null,
    height: null,
    url:
      isSupportedAgentImage(input.file) && typeof URL.createObjectURL === "function"
        ? URL.createObjectURL(input.file)
        : "",
    status: "uploading",
  };
}

function getAttachmentProcessingIds(attachments: AgentAttachmentInput[]): string[] {
  return attachments.flatMap((attachment) => {
    if (!attachment.id || !attachment.file) return [];
    return requiresAgentAttachmentProcessing(attachment.file) ? [attachment.id] : [];
  });
}

function createOptimisticUserMessage(
  content: string,
  attachments: AgentAttachmentInput[] = [],
): AgentMessage {
  const timestamp = Date.now();
  return {
    id: `optimistic-user-${timestamp}`,
    type: "user_request",
    role: "user",
    timestamp,
    content,
    attachments: attachments.flatMap((attachment, index) => {
      const optimisticAttachment = createOptimisticAttachment(attachment, index);
      return optimisticAttachment ? [optimisticAttachment] : [];
    }),
    isDraft: true,
  };
}

async function uploadPendingAgentAttachments(
  sessionId: string,
  attachments: AgentAttachmentInput[],
): Promise<{
  attachments: AgentAttachment[];
  failedAttachmentIds: string[];
  failedAttachments: AgentAttachmentError[];
}> {
  const results = await Promise.all(
    attachments.map(async (attachment) => {
      if (attachment.uploadedAttachment) {
        return {
          attachment: attachment.uploadedAttachment,
          failedId: null,
          failedAttachment: null,
        };
      }
      if (!attachment.file) {
        return { attachment: null, failedId: attachment.id ?? null, failedAttachment: null };
      }

      try {
        return {
          attachment: await uploadAgentAttachment(sessionId, attachment.file, attachment.id),
          failedId: null,
          failedAttachment: null,
        };
      } catch (error) {
        console.error("Failed to upload agent attachment:", error);
        const failedId = attachment.id ?? "";
        return {
          attachment: null,
          failedId: failedId || null,
          failedAttachment: failedId
            ? {
                id: failedId,
                fileName: attachment.file.name,
                mimeType: attachment.file.type || "application/octet-stream",
                sizeBytes: attachment.file.size,
                error: getAgentApiErrorMessage(
                  error,
                  i18n.t("writing.aiSidebar.attachmentUploadFailed"),
                ),
              }
            : null,
        };
      }
    }),
  );
  const failedAttachmentIds = results.flatMap((result) =>
    result.failedId ? [result.failedId] : [],
  );
  if (failedAttachmentIds.length > 0) {
    toast.error(i18n.t("writing.aiSidebar.attachmentUploadFailed"));
  }
  return {
    attachments: results.flatMap((result) => (result.attachment ? [result.attachment] : [])),
    failedAttachmentIds,
    failedAttachments: results.flatMap((result) =>
      result.failedAttachment ? [result.failedAttachment] : [],
    ),
  };
}

interface RollbackInputRestore {
  content: string;
  attachments: AgentAttachment[];
}

function hasApprovalMessage(messages: AgentMessage[]): boolean {
  return messages.some(
    (message) =>
      (message.type === "approval" || message.type === "tool_approval") &&
      Boolean(message.toolApproval?.approval_id),
  );
}

function removeApprovalMessageById(messages: AgentMessage[], approvalId: string): AgentMessage[] {
  return messages.filter((message) => {
    if (message.type !== "approval" && message.type !== "tool_approval") return true;
    return message.toolApproval?.approval_id !== approvalId;
  });
}

function clearPendingInterruptMessages(messages: AgentMessage[]): AgentMessage[] {
  return messages.filter((message) => {
    if (
      message.type !== "approval" &&
      message.type !== "tool_approval" &&
      message.type !== "question" &&
      message.type !== "clarification"
    ) {
      return true;
    }
    return (
      message.status !== undefined && message.status !== "pending" && message.status !== "running"
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function getString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function updateAttachmentStatusInMessages(
  messages: AgentMessage[],
  payload: Record<string, unknown>,
): AgentMessage[] {
  const clientId = getString(payload.client_attachment_id);
  if (!clientId) return messages;
  const status = getString(payload.status) || "uploading";
  const completedAttachment = isRecord(payload.attachment)
    ? normalizeAgentAttachments([payload.attachment])[0]
    : undefined;

  return messages.map((message) => {
    if (
      !message.attachments?.some(
        (attachment) => (attachment.clientId || attachment.id) === clientId,
      )
    ) {
      return message;
    }
    return {
      ...message,
      attachments: message.attachments.map((attachment) => {
        if ((attachment.clientId || attachment.id) !== clientId) return attachment;
        if (status === "completed" && completedAttachment) {
          if (
            attachment.url.startsWith("blob:") &&
            attachment.url !== completedAttachment.url &&
            typeof URL.revokeObjectURL === "function"
          ) {
            URL.revokeObjectURL(attachment.url);
          }
          return { ...completedAttachment, clientId, status: "completed" };
        }
        return {
          ...attachment,
          status: status === "error" ? "error" : "uploading",
          ...(status === "error" && getString(payload.error)
            ? { error: getString(payload.error) }
            : {}),
        };
      }),
    };
  });
}

function updateAttachmentErrorsInMessages(
  messages: AgentMessage[],
  failedAttachments: AgentAttachmentError[],
): AgentMessage[] {
  if (failedAttachments.length === 0) return messages;
  const errorsById = new Map(
    failedAttachments.map((attachment) => [attachment.id, attachment.error]),
  );
  return messages.map((message) => ({
    ...message,
    attachments: message.attachments?.map((attachment) => {
      const attachmentId = attachment.clientId || attachment.id;
      const error = errorsById.get(attachmentId);
      return error ? { ...attachment, status: "error" as const, error } : attachment;
    }),
  }));
}

function getAgentApiErrorMessage(error: unknown, fallback: string): string {
  const response = isRecord(error) ? error.response : undefined;
  const responseData = isRecord(response) ? response.data : undefined;
  if (isRecord(responseData)) {
    const detail = responseData.detail;
    const detailMessage = isRecord(detail)
      ? getString(detail.message) || getString(detail.reason) || getString(detail.error)
      : getString(detail);
    return (
      getString(responseData.message) ||
      detailMessage ||
      getString(responseData.detail) ||
      getString(responseData.reason) ||
      getString(responseData.error) ||
      fallback
    );
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function buildPendingInterruptMessages(interrupts: Record<string, unknown>[]): AgentMessage[] {
  const restoredBatchId =
    interrupts.length > 1 ? `restored-interrupt-batch-${Date.now()}` : undefined;
  return interrupts.flatMap((interrupt, index): AgentMessage[] => {
    const interruptId = getString(interrupt.interrupt_id) || getString(interrupt.id);
    if (!interruptId) return [];
    const timestamp = Date.now() + index;
    const batchFields = {
      interruptBatchId: getString(interrupt.batch_id) || restoredBatchId,
      interruptBatchIndex:
        typeof interrupt.batch_index === "number" ? interrupt.batch_index : index,
      interruptBatchTotal:
        typeof interrupt.batch_total === "number" ? interrupt.batch_total : interrupts.length,
    };
    if (interrupt.type === "ask_user") {
      const questions = Array.isArray(interrupt.questions)
        ? (interrupt.questions as ClarificationQuestion[])
        : [];
      return [
        {
          id: interruptId,
          type: "question",
          role: "system",
          status: "pending",
          display: "panel",
          timestamp,
          questions,
          payload: { action_id: interruptId, questions, ...batchFields },
          correlationId: interruptId,
          ...batchFields,
        },
      ];
    }
    if (interrupt.type !== "tool_approval") return [];
    const toolName = getString(interrupt.tool_name) || "";
    const toolArgs = isRecord(interrupt.args)
      ? interrupt.args
      : isRecord(interrupt.tool_args)
        ? interrupt.tool_args
        : {};
    const approvalId = getString(interrupt.approval_id) || interruptId;
    const toolResultPreview = isRecord(interrupt.tool_result_preview)
      ? interrupt.tool_result_preview
      : undefined;
    return [
      {
        id: interruptId,
        type: "approval",
        role: "system",
        status: "pending",
        display: "panel",
        timestamp,
        toolApproval: {
          approval_id: approvalId,
          tool_name: toolName,
          tool_args: toolArgs,
          tool_call_id: getString(interrupt.tool_call_id),
          tool_result_preview: toolResultPreview,
          message:
            getString(interrupt.message) ||
            i18n.t("assistant.tools.toolApprovalQuestion", { toolName }),
          interrupt_behavior: interrupt.interrupt_behavior === "block" ? "block" : "cancel",
        },
        payload: {
          approval_id: approvalId,
          tool_name: toolName,
          tool_args: toolArgs,
          tool_call_id: getString(interrupt.tool_call_id),
          tool_result_preview: toolResultPreview,
          ...batchFields,
        },
        correlationId: interruptId,
        ...batchFields,
      },
    ];
  });
}

interface UseAgentSessionOptions {
  projectId: string;
  modelId: string;
  reasoningEffort?: ReasoningEffort;
  agentKey?: string;
  maxIterations?: number;
  onTokenUsage?: (sessionId: string, usage: TokenUsageState) => void;
  onTaskUsageSnapshot?: (payload: {
    sessionId: string;
    taskId: string;
    tokenInput: number;
    tokenOutput: number;
    tokenCache: number;
    cost: number;
  }) => void;
  onTaskUsageDelta?: (payload: {
    sessionId: string;
    taskId: string;
    tokenInput: number;
    tokenOutput: number;
    tokenCache: number;
    cost: number;
  }) => void;
  onTaskTitleUpdated?: (taskId: string, title: string, updatedAt?: string) => void;
  onSessionCreated?: (session: AgentSessionCreateResponse) => void;
}

export function useAgentSession({
  projectId,
  modelId,
  reasoningEffort,
  agentKey,
  maxIterations = 5,
  onTokenUsage,
  onTaskUsageSnapshot,
  onTaskUsageDelta,
  onTaskTitleUpdated,
  onSessionCreated,
}: UseAgentSessionOptions) {
  const queryClient = useQueryClient();
  const socketUnsubscribeRef = useRef<(() => void) | null>(null);
  const ignoredApprovalIdsRef = useRef<Set<string>>(new Set());
  const interruptBatchRef = useRef<{
    batchId: string;
    panels: AgentMessage[];
    decisions: Record<string, Record<string, unknown>>;
  } | null>(null);
  const suppressSocketEventsAfterAbortRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const sessionGenerationRef = useRef(0);
  const currentRoundIdRef = useRef<string | null>(null);
  const retiredRoundIdsRef = useRef(new Set<string>());
  const isStartingRoundRef = useRef(false);
  const canContinueRef = useRef(false);
  const continueRefreshRef = useRef(0);
  const isContinuingRef = useRef(false);
  const isStoppingRef = useRef(false);
  const activeModelIdRef = useRef<string | null>(null);
  const pendingMessageRef = useRef<AgentPendingMessage | null>(null);
  const isCompactingRef = useRef(false);
  const attachmentProcessingIdsRef = useRef<Set<string>>(new Set());
  const completedAttachmentProcessingIdsRef = useRef<Set<string>>(new Set());
  const manualCompactionPreviousStateRef = useRef<Pick<
    AgentTranscriptState,
    "status" | "isRunning" | "currentStage"
  > | null>(null);
  const suppressNextErrorAfterCompactionErrorRef = useRef(false);
  const transcriptStateRef = useRef(createAgentTranscriptLiveState());
  const transportRetryAttemptRef = useRef(0);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [sessionLoadVersion, setSessionLoadVersion] = useState(0);
  const [changes, setChanges] = useState<AgentSessionChanges | null>(null);
  const [changeDetails, setChangeDetails] = useState<AgentSessionChanges | null>(null);
  const [changeDetailsRevisionId, setChangeDetailsRevisionId] = useState<string | null>(null);
  const [pendingMessage, setPendingMessage] = useState<AgentPendingMessage | null>(null);
  const [status, setStatus] = useState<AgentSessionStatus>("idle");
  const [isRunning, setIsRunning] = useState(false);
  const [canContinue, setCanContinue] = useState(false);
  const [isContinuing, setIsContinuing] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [isCompacting, setIsCompacting] = useState(false);
  const [isRollbacking, setIsRollbacking] = useState(false);
  const [isAttachmentProcessing, setIsAttachmentProcessing] = useState(false);
  const [currentStage, setCurrentStage] = useState<string>("");

  const clearCanContinue = useCallback(() => {
    continueRefreshRef.current += 1;
    canContinueRef.current = false;
    setCanContinue(false);
  }, []);

  const refreshCanContinue = useCallback(
    async (targetSessionId = sessionIdRef.current, afterCancellation = false) => {
      if (
        !targetSessionId ||
        targetSessionId !== sessionIdRef.current ||
        (isStoppingRef.current && !afterCancellation)
      )
        return;
      const generation = sessionGenerationRef.current;
      const refresh = ++continueRefreshRef.current;
      try {
        const state = await fetchAgentSessionState(targetSessionId);
        if (
          generation !== sessionGenerationRef.current ||
          refresh !== continueRefreshRef.current ||
          targetSessionId !== sessionIdRef.current ||
          (isStoppingRef.current && !afterCancellation)
        )
          return;
        const current = transcriptStateRef.current;
        const eligible =
          state.canContinue &&
          !state.isRunning &&
          state.interrupts.length === 0 &&
          !current.isRunning &&
          (current.status === "idle" || current.status === "error");
        canContinueRef.current = eligible;
        setCanContinue(eligible);
      } catch (error) {
        if (
          generation !== sessionGenerationRef.current ||
          refresh !== continueRefreshRef.current ||
          (isStoppingRef.current && !afterCancellation)
        )
          return;
        clearCanContinue();
        console.error("Failed to refresh agent continuation eligibility:", error);
      }
    },
    [clearCanContinue],
  );

  useEffect(() => {
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      const current = transcriptStateRef.current;
      if (
        !sessionIdRef.current ||
        isStoppingRef.current ||
        current.isRunning ||
        (current.status !== "idle" && current.status !== "error")
      )
        return;

      const [kind, key] = event.query.queryKey;
      const data: unknown = event.query.state.data;
      if (!isRecord(data)) return;
      const tasks =
        kind === "task"
          ? [data]
          : kind === "tasks" && key === projectId && Array.isArray(data.items)
            ? data.items
            : [];
      if (
        tasks.some(
          (task: unknown) =>
            isRecord(task) &&
            task.agentSessionId === sessionIdRef.current &&
            task.isRunning === false,
        )
      ) {
        void refreshCanContinue();
      }
    });
  }, [projectId, queryClient, refreshCanContinue]);

  useEffect(() => {
    return () => {
      sessionGenerationRef.current += 1;
      socketUnsubscribeRef.current?.();
      socketUnsubscribeRef.current = null;
      deltaCoalescerRef.current?.dispose();
      deltaCoalescerRef.current = null;
    };
  }, []);

  const invalidateChapterQueries = useCallback(
    (targetChapterId?: string, operation?: string) => {
      queryClient.invalidateQueries({ queryKey: ["volume-tree", projectId] });
      if (operation === "delete") {
        if (targetChapterId) {
          void queryClient.cancelQueries({
            queryKey: ["chapter", targetChapterId],
            exact: true,
          });
        }
        queryClient.invalidateQueries({ queryKey: ["projects"] });
        return;
      }
      if (targetChapterId) {
        queryClient.invalidateQueries({ queryKey: ["chapter", targetChapterId] });
      }
      invalidateWritingEditorEntityQueries(queryClient, "chapter", targetChapterId);
      queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
    [projectId, queryClient],
  );

  const invalidateNoteQueries = useCallback(
    (targetNoteId?: string, operation?: string) => {
      queryClient.invalidateQueries({ queryKey: ["note-tree", projectId] });
      if (operation === "delete") return;

      if (targetNoteId) {
        queryClient.invalidateQueries({ queryKey: ["note", targetNoteId] });
      }
      invalidateWritingEditorEntityQueries(queryClient, "note", targetNoteId);
    },
    [projectId, queryClient],
  );

  const invalidateWorldEntryQueries = useCallback(
    (targetWorldInfoId?: string, targetEntryId?: string, operation?: string) => {
      if (targetWorldInfoId) {
        queryClient.invalidateQueries({ queryKey: ["world-info-entries", targetWorldInfoId] });
      } else {
        queryClient.invalidateQueries({ queryKey: ["world-info-entries"] });
      }
      if (!targetEntryId) return;

      if (operation === "delete") {
        void queryClient.cancelQueries({
          queryKey: ["world-info-entry-detail", targetEntryId],
          exact: true,
        });
        return;
      }

      const detailQuery = queryClient.getQueryCache().find({
        queryKey: ["world-info-entry-detail", targetEntryId],
        exact: true,
      });
      if (detailQuery?.getObserversCount()) {
        queryClient.invalidateQueries({
          queryKey: ["world-info-entry-detail", targetEntryId],
          exact: true,
        });
      }
    },
    [queryClient],
  );

  const invalidateCharacterQueries = useCallback(
    (targetCharacterId?: string, operation?: string) => {
      queryClient.invalidateQueries({ queryKey: ["characters", projectId] });
      queryClient.invalidateQueries({ queryKey: ["character-graph", projectId] });
      if (!targetCharacterId) return;

      if (operation === "delete") {
        void queryClient.cancelQueries({
          queryKey: ["character", targetCharacterId],
        });
        return;
      }

      queryClient.invalidateQueries({
        queryKey: ["character", targetCharacterId],
      });
    },
    [projectId, queryClient],
  );

  const commitTranscriptState = useCallback(
    (nextState: AgentTranscriptState, errorDetail?: string) => {
      const wasTerminalError = isTerminalAgentError(
        transcriptStateRef.current.status,
        nextState.status,
      );
      if (
        !isStoppingRef.current &&
        (nextState.isRunning || (nextState.status !== "idle" && nextState.status !== "error"))
      ) {
        clearCanContinue();
      }
      syncAgentTranscriptLiveState(transcriptStateRef.current, nextState);
      setMessages(nextState.messages);
      setStatus(nextState.status);
      setIsRunning(nextState.isRunning);
      setCurrentStage(nextState.currentStage);
      if (wasTerminalError) void refreshCanContinue();
      const notificationSettings = wasTerminalError
        ? queryClient.getQueryData<Settings>(["settings"])
        : undefined;
      const lastMessage = wasTerminalError ? nextState.messages.at(-1) : undefined;
      if (
        shouldShowAgentNotification(
          notificationSettings?.notificationsEnabled ?? false,
          notificationSettings?.notifyOnlyWhenUnfocused ?? true,
          document.hasFocus(),
        ) &&
        notificationSettings?.notifyOnError &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        try {
          showSystemNotification(
            getLatestUserPrompt(nextState.messages) || i18n.t("settings.notification.error"),
            i18n.t("settings.notification.errorBody", {
              error:
                errorDetail ||
                (lastMessage?.type === "error" ? lastMessage.content?.trim() : undefined) ||
                i18n.t("assistant.agentRunFailed"),
            }),
          );
        } catch {
          // The OS may revoke notification access while the session is running.
        }
      }
    },
    [clearCanContinue, queryClient, refreshCanContinue],
  );

  const updateTranscriptState = useCallback(
    (updater: (current: AgentTranscriptState) => AgentTranscriptState, errorDetail?: string) => {
      const nextState = updater(transcriptStateRef.current);
      commitTranscriptState(nextState, errorDetail);
    },
    [commitTranscriptState],
  );

  const fetchEarlierPage = useCallback(async (taskId: string, cursor: number) => {
    const task = await fetchTask(taskId, cursor);
    return {
      ...task,
      messages: buildAgentMessagesFromTaskMessages(task.messages, task, task.createdAt),
    };
  }, []);
  const prependEarlierPage = useCallback(
    (older: AgentMessage[]) => {
      updateTranscriptState((current) => ({
        ...current,
        messages: prependAgentMessages(current.messages, older),
      }));
    },
    [updateTranscriptState],
  );
  const { resetPagination, invalidatePagination, getPaginationGeneration, ...messagePagination } =
    useAgentMessagePagination(fetchEarlierPage, prependEarlierPage);
  const historyTaskIdRef = useRef<string | null>(null);

  const syncPendingMessageState = useCallback((nextPendingMessage: AgentPendingMessage | null) => {
    pendingMessageRef.current = nextPendingMessage;
    setPendingMessage(nextPendingMessage);
  }, []);

  const syncCompactingState = useCallback((nextIsCompacting: boolean) => {
    isCompactingRef.current = nextIsCompacting;
    setIsCompacting(nextIsCompacting);
  }, []);

  const refreshChanges = useCallback(
    async (
      targetSessionId = sessionIdRef.current ?? sessionId,
    ): Promise<AgentSessionChanges | null> => {
      if (!targetSessionId) {
        setChanges(null);
        setChangeDetails(null);
        setChangeDetailsRevisionId(null);
        return null;
      }
      try {
        const nextChanges = await fetchAgentSessionChangeSummary(targetSessionId);
        if (sessionIdRef.current === targetSessionId) {
          setChanges(nextChanges);
          setChangeDetails(null);
          setChangeDetailsRevisionId(null);
        }
        return nextChanges;
      } catch (error) {
        console.error("Failed to load agent session changes:", error);
        return null;
      }
    },
    [sessionId],
  );

  const loadChangeDetails = useCallback(
    async (targetRevisionId?: string): Promise<AgentSessionChanges | null> => {
      const targetSessionId = sessionIdRef.current ?? sessionId;
      if (!targetSessionId) return null;
      try {
        const nextDetails = await fetchAgentSessionChanges(targetSessionId, targetRevisionId);
        if (sessionIdRef.current === targetSessionId) {
          setChangeDetails(nextDetails);
          setChangeDetailsRevisionId(targetRevisionId ?? null);
        }
        return nextDetails;
      } catch (error) {
        console.error("Failed to load agent session change details:", error);
        return null;
      }
    },
    [sessionId],
  );

  const applyTranscriptEvent = useCallback(
    (event: AgentEvent) => {
      const result = applyAgentTranscriptEventToLiveState(transcriptStateRef.current, event, {
        approvalPreviewFactory: createApprovalPreviewToolMessage,
        defaultRunningStage: agentKey || AGENT_STAGE_TEXT.build,
        fallbackAgent: agentKey || "build",
        getStageTextForAgent: getStageTextForAgentKey,
        getStageTextForStage: getStageTextForStageKey,
        keepRunningOnCompleted: hasRunningAsyncSubagent,
      });
      commitTranscriptState(result.state);
      return result;
    },
    [agentKey, commitTranscriptState],
  );

  const applyTranscriptEventRef = useRef(applyTranscriptEvent);
  applyTranscriptEventRef.current = applyTranscriptEvent;

  const deltaCoalescerRef = useRef<ReturnType<typeof createStreamingDeltaCoalescer> | null>(null);
  if (deltaCoalescerRef.current === null) {
    deltaCoalescerRef.current = createStreamingDeltaCoalescer((events) => {
      for (const event of events) {
        applyTranscriptEventRef.current(event);
      }
    });
  }

  const handleEvent = useCallback(
    (event: AgentEvent) => {
      if (suppressSocketEventsAfterAbortRef.current && shouldSuppressAgentEventAfterAbort(event))
        return;
      transportRetryAttemptRef.current = 0;
      const payload = event.payload ?? {};
      const roundId = getString(payload.round_id);
      if (event.type === "error" && !roundId) isStartingRoundRef.current = false;
      if (event.type === "error" && roundId) {
        if (retiredRoundIdsRef.current.has(roundId)) return;
        if (
          currentRoundIdRef.current &&
          currentRoundIdRef.current !== roundId &&
          !isStartingRoundRef.current
        )
          return;
        if (currentRoundIdRef.current && currentRoundIdRef.current !== roundId) {
          retiredRoundIdsRef.current.add(currentRoundIdRef.current);
          updateTranscriptState((current) => ({
            ...current,
            messages: current.messages.filter((item) => item.payload?.run_error !== true),
          }));
        }
        currentRoundIdRef.current = roundId;
        isStartingRoundRef.current = false;
      }
      const progressRoundId = event.revision_id || getString(payload.revision_id);
      if (
        progressRoundId &&
        (event.type === "node_start" || event.type === "user_request" || event.role === "user")
      ) {
        if (retiredRoundIdsRef.current.has(progressRoundId)) return;
        if (progressRoundId !== currentRoundIdRef.current) {
          if (currentRoundIdRef.current) retiredRoundIdsRef.current.add(currentRoundIdRef.current);
          currentRoundIdRef.current = progressRoundId;
          isStartingRoundRef.current = false;
          suppressNextErrorAfterCompactionErrorRef.current = false;
          updateTranscriptState((current) => ({
            ...current,
            messages: current.messages.filter((item) => item.payload?.run_error !== true),
          }));
        }
      }
      const approvalId = typeof payload.approval_id === "string" ? payload.approval_id : "";
      if (
        event.type === "approval" &&
        approvalId &&
        ignoredApprovalIdsRef.current.has(approvalId)
      ) {
        return;
      }

      if (isStreamingDeltaEvent(event)) {
        deltaCoalescerRef.current?.push(event);
        return;
      }
      deltaCoalescerRef.current?.flush();

      if (event.type === "pending_message") {
        const action = typeof payload.action === "string" ? payload.action : "";
        const messageId = typeof payload.message_id === "string" ? payload.message_id : "";
        const content = typeof payload.content === "string" ? payload.content : undefined;
        const createdAt = typeof payload.created_at === "string" ? payload.created_at : undefined;
        syncPendingMessageState(
          applyPendingUserMessageEvent(pendingMessageRef.current, {
            action: action as "queued" | "cancelled" | "consumed",
            messageId,
            content,
            createdAt,
          }),
        );
        return;
      }

      if (event.type === "compaction_error") {
        const message =
          event.content ||
          (typeof payload.message === "string" ? payload.message : "") ||
          i18n.t("assistant.compactionFailed");
        const trigger = typeof payload.trigger === "string" ? payload.trigger : "";
        const shouldToast = trigger !== "manual" || isCompactingRef.current;
        const shouldSuppressNextError = trigger !== "manual";
        suppressNextErrorAfterCompactionErrorRef.current = shouldSuppressNextError;
        syncCompactingState(false);
        if (shouldToast) {
          toast.error(`${i18n.t("assistant.compactionFailed")}：${message}`);
        }
        if (trigger === "manual") {
          const previousState = manualCompactionPreviousStateRef.current;
          manualCompactionPreviousStateRef.current = null;
          updateTranscriptState((current) =>
            restoreManualCompactionTranscriptState(
              current,
              previousState,
              typeof payload.session_id === "string"
                ? payload.session_id
                : (sessionIdRef.current ?? undefined),
            ),
          );
          return;
        }
        if (trigger !== "manual" || transcriptStateRef.current.isRunning) {
          updateTranscriptState(
            (current) =>
              failCompactionTranscriptState(
                current,
                typeof payload.session_id === "string"
                  ? payload.session_id
                  : (sessionIdRef.current ?? undefined),
              ),
            message,
          );
          void refreshCanContinue();
        }
        return;
      }

      if (
        shouldSuppressAgentErrorAfterCompactionError(
          event,
          suppressNextErrorAfterCompactionErrorRef.current,
        )
      ) {
        suppressNextErrorAfterCompactionErrorRef.current = false;
        ignoredApprovalIdsRef.current.clear();
        updateTranscriptState((current) => ({
          ...current,
          status: "error",
          isRunning: false,
          currentStage: "",
        }));
        void refreshCanContinue();
        return;
      }

      if (event.type === "attachment_processing") {
        const clientId = getString(payload.client_attachment_id);
        if (clientId) {
          if (payload.status === "started") {
            if (!completedAttachmentProcessingIdsRef.current.has(clientId)) {
              attachmentProcessingIdsRef.current.add(clientId);
            }
          } else {
            completedAttachmentProcessingIdsRef.current.add(clientId);
            attachmentProcessingIdsRef.current.delete(clientId);
          }
          setIsAttachmentProcessing(attachmentProcessingIdsRef.current.size > 0);
        }
        return;
      }

      if (event.type === "attachment_status") {
        const clientId = getString(payload.client_attachment_id);
        if (clientId && (payload.status === "completed" || payload.status === "error")) {
          completedAttachmentProcessingIdsRef.current.add(clientId);
          attachmentProcessingIdsRef.current.delete(clientId);
          setIsAttachmentProcessing(attachmentProcessingIdsRef.current.size > 0);
        }
        updateTranscriptState((current) => ({
          ...current,
          messages: updateAttachmentStatusInMessages(current.messages, payload),
        }));
        return;
      }

      if (event.type === "task_completed" || event.type === "error") {
        attachmentProcessingIdsRef.current.clear();
        completedAttachmentProcessingIdsRef.current.clear();
        setIsAttachmentProcessing(false);
      }

      const previousStatus = transcriptStateRef.current.status;
      const previousMessages = transcriptStateRef.current.messages;
      const result = applyTranscriptEvent(event);
      const message = result.message;
      const notificationType = getAgentNotificationType(
        event.type,
        previousStatus,
        result.state.status,
        previousMessages,
        message,
      );
      const notificationSettings = notificationType
        ? queryClient.getQueryData<Settings>(["settings"])
        : undefined;
      if (
        notificationType &&
        shouldShowAgentNotification(
          notificationSettings?.notificationsEnabled ?? false,
          notificationSettings?.notifyOnlyWhenUnfocused ?? true,
          document.hasFocus(),
        ) &&
        (notificationType === "completed"
          ? notificationSettings?.notifyOnCompletion
          : notificationType === "approval"
            ? notificationSettings?.notifyOnApproval
            : notificationSettings?.notifyOnQuestion) &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        try {
          showSystemNotification(
            notificationType === "completed"
              ? getLatestUserPrompt(result.state.messages) ||
                  i18n.t("settings.notification.completed")
              : i18n.t(`settings.notification.${notificationType}`),
            notificationType === "completed"
              ? getLastAssistantOutput(result.state.messages) ||
                  i18n.t("settings.notification.completed")
              : notificationType === "approval"
                ? i18n.t("settings.notification.approvalBody", {
                    toolName: message?.toolApproval?.tool_name || event.tool_name || "",
                  })
                : getQuestionNotificationBody(message?.questions ?? []) ||
                  i18n.t("settings.notification.question"),
          );
        } catch {
          // OS-level notification availability may change while the application is running.
        }
      }
      if (event.type === "task_completed" || event.type === "error") void refreshChanges();
      if (event.type === "error") void refreshCanContinue();

      if (message?.interruptBatchId && typeof message.interruptBatchTotal === "number") {
        const batchId = message.interruptBatchId;
        const batchMessages = transcriptStateRef.current.messages
          .filter((item) => item.interruptBatchId === batchId)
          .sort(
            (left, right) => (left.interruptBatchIndex ?? 0) - (right.interruptBatchIndex ?? 0),
          );
        interruptBatchRef.current = {
          batchId,
          panels: batchMessages,
          decisions:
            interruptBatchRef.current?.batchId === batchId
              ? interruptBatchRef.current.decisions
              : {},
        };
      }

      if (event.type === "compaction") {
        syncCompactingState(event.status === "running");
        if (event.status !== "running" && event.payload?.trigger === "manual") {
          manualCompactionPreviousStateRef.current = null;
        }
      }

      if (event.display === "hidden") {
        if (event.type === "task_title_updated") {
          const taskId = typeof payload.task_id === "string" ? payload.task_id : "";
          const title = typeof payload.title === "string" ? payload.title : "";
          const updatedAt = typeof payload.updated_at === "string" ? payload.updated_at : undefined;
          if (taskId && title) onTaskTitleUpdated?.(taskId, title, updatedAt);
          return;
        }
        if (event.type === "token_usage") {
          const eventSessionId =
            typeof payload.session_id === "string" && payload.session_id
              ? payload.session_id
              : sessionIdRef.current;
          if (!eventSessionId) return;
          onTokenUsage?.(eventSessionId, {
            tokenInput: Number(payload.token_input ?? 0),
            tokenOutput: Number(payload.token_output ?? 0),
            tokenCache: Number(payload.token_cache ?? 0),
            contextInputTokens: Number(payload.context_input_tokens ?? 0),
            contextLength: Number(payload.context_length ?? 128000),
          });
          return;
        }
        if (event.type === "task_usage_snapshot") {
          const eventSessionId = typeof payload.session_id === "string" ? payload.session_id : "";
          const taskId = typeof payload.task_id === "string" ? payload.task_id : "";
          if (!eventSessionId || !taskId) return;
          onTaskUsageSnapshot?.({
            sessionId: eventSessionId,
            taskId,
            tokenInput: Number(payload.token_input ?? 0),
            tokenOutput: Number(payload.token_output ?? 0),
            tokenCache: Number(payload.token_cache ?? 0),
            cost: Number(payload.cost ?? 0),
          });
          return;
        }
        if (event.type === "task_usage_delta") {
          const eventSessionId = typeof payload.session_id === "string" ? payload.session_id : "";
          const taskId = typeof payload.task_id === "string" ? payload.task_id : "";
          if (!eventSessionId || !taskId) return;
          onTaskUsageDelta?.({
            sessionId: eventSessionId,
            taskId,
            tokenInput: Number(payload.token_input ?? 0),
            tokenOutput: Number(payload.token_output ?? 0),
            tokenCache: Number(payload.token_cache ?? 0),
            cost: Number(payload.cost ?? 0),
          });
          return;
        }
      }

      if (message?.type === "chapter_refresh") {
        const targetChapterId =
          typeof message.payload?.chapter_id === "string" ? message.payload.chapter_id : undefined;
        const operation =
          typeof message.payload?.operation === "string" ? message.payload.operation : undefined;
        if (operation === "delete" && targetChapterId) {
          useTabsStore.getState().removeTabsByReference("chapter", targetChapterId);
        }
        invalidateChapterQueries(targetChapterId, operation);
        return;
      }

      if (message?.type === "note_refresh") {
        const targetNoteId =
          typeof message.payload?.note_id === "string" ? message.payload.note_id : undefined;
        const operation =
          typeof message.payload?.operation === "string" ? message.payload.operation : undefined;
        if (operation === "delete" && targetNoteId) {
          useTabsStore.getState().removeTabsByReference("note", targetNoteId);
        }
        invalidateNoteQueries(targetNoteId, operation);
        return;
      }

      if (message?.type === "skill_refresh") {
        void queryClient.invalidateQueries({ queryKey: ["skills"] });
        void queryClient.invalidateQueries({ queryKey: ["skill-reference-docs"] });
        return;
      }

      if (message?.type === "error") {
        ignoredApprovalIdsRef.current.clear();
        toast.error(message.content || i18n.t("assistant.agentRunFailed"));
        return;
      }

      if (message?.type === "world_entry_refresh") {
        const targetWorldInfoId =
          typeof message.payload?.world_info_id === "string"
            ? message.payload.world_info_id
            : undefined;
        const targetEntryId =
          typeof message.payload?.entry_id === "string" ? message.payload.entry_id : undefined;
        const operation =
          typeof message.payload?.operation === "string" ? message.payload.operation : undefined;
        if (
          operation === "delete" &&
          targetEntryId &&
          useWorldInfoStore.getState().currentEntryId === targetEntryId
        ) {
          if (targetWorldInfoId) {
            queryClient.setQueryData(
              ["world-info-entries", targetWorldInfoId],
              (data: WorldInfoEntryBriefListResponse | undefined) =>
                removeListItemFromCache(data, targetEntryId),
            );
          }
          useWorldInfoStore.getState().setCurrentEntry(null);
        }
        invalidateWorldEntryQueries(targetWorldInfoId, targetEntryId, operation);
        return;
      }

      if (message?.type === "character_refresh") {
        const targetCharacterId =
          typeof message.payload?.character_id === "string"
            ? message.payload.character_id
            : undefined;
        const operation =
          typeof message.payload?.operation === "string" ? message.payload.operation : undefined;
        if (
          operation === "delete" &&
          targetCharacterId &&
          useCharactersStore.getState().currentCharacterId === targetCharacterId
        ) {
          queryClient.setQueryData(
            ["characters", projectId],
            (data: CharacterListResponse | undefined) =>
              removeListItemFromCache(data, targetCharacterId),
          );
          useCharactersStore.getState().setCurrentCharacter(null);
        }
        invalidateCharacterQueries(targetCharacterId, operation);
        return;
      }

      if (message?.type === "completed" && result.state.status !== "running") {
        ignoredApprovalIdsRef.current.clear();
        invalidateChapterQueries();
        invalidateNoteQueries();
        invalidateWorldEntryQueries();
        invalidateCharacterQueries();
        return;
      }

      if (
        !result.message &&
        event.display !== "hidden" &&
        !["stage_start", "stage_transfer", "iteration_start"].includes(event.type)
      ) {
        console.warn("Unknown agent event type:", event.type);
      }
    },
    [
      applyTranscriptEvent,
      invalidateChapterQueries,
      invalidateCharacterQueries,
      invalidateNoteQueries,
      invalidateWorldEntryQueries,
      onTaskTitleUpdated,
      onTokenUsage,
      onTaskUsageDelta,
      onTaskUsageSnapshot,
      projectId,
      queryClient,
      refreshChanges,
      refreshCanContinue,
      syncCompactingState,
      syncPendingMessageState,
      updateTranscriptState,
    ],
  );

  const attachAgentSocket = useCallback(
    (targetSessionId: string) => {
      socketUnsubscribeRef.current?.();
      socketUnsubscribeRef.current = subscribeAgentSessionEvents(
        targetSessionId,
        handleEvent,
        (error) => {
          if (
            transcriptStateRef.current.status === "idle" ||
            transcriptStateRef.current.status === "completed" ||
            transcriptStateRef.current.status === "error"
          ) {
            return;
          }
          transportRetryAttemptRef.current += 1;
          const next = applyTransportReconnectState({
            messages: transcriptStateRef.current.messages,
            error,
            attempt: transportRetryAttemptRef.current,
            currentStage: transcriptStateRef.current.currentStage,
            fallbackStage: getBestEffortContinueStage(
              transcriptStateRef.current.messages,
              agentKey,
            ),
            preservedStatus: transcriptStateRef.current.status,
          });
          commitTranscriptState(next);
          if (transportRetryAttemptRef.current === 1) {
            toast.error(i18n.t("assistant.agentConnectionFailed", { error: error.message }));
          }
        },
      );
    },
    [agentKey, commitTranscriptState, handleEvent],
  );

  const disconnectTransport = useCallback(() => {
    socketUnsubscribeRef.current?.();
    socketUnsubscribeRef.current = null;
  }, []);

  const reconnectTransport = useCallback(async () => {
    const activeSessionId = sessionIdRef.current ?? sessionId;
    if (!activeSessionId || socketUnsubscribeRef.current) return;

    const loadedState = getLoadedAgentSessionState({
      messages: transcriptStateRef.current.messages,
      isRemoteRunning:
        transcriptStateRef.current.status === "running" ||
        transcriptStateRef.current.status === "waiting_answer" ||
        transcriptStateRef.current.status === "waiting_approval",
      primaryAgentKey: agentKey,
    });
    if (!shouldJoinLoadedAgentSession(loadedState)) return;

    try {
      attachAgentSocket(activeSessionId);
      await joinAgentSession(activeSessionId);
    } catch (error) {
      transportRetryAttemptRef.current += 1;
      const normalizedError = error instanceof Error ? error : new Error(i18n.t("common.error"));
      const next = applyTransportReconnectState({
        messages: transcriptStateRef.current.messages,
        error: normalizedError,
        attempt: transportRetryAttemptRef.current,
        currentStage: transcriptStateRef.current.currentStage,
        fallbackStage: getBestEffortContinueStage(transcriptStateRef.current.messages, agentKey),
        preservedStatus: loadedState.status,
      });
      commitTranscriptState(next);
      if (transportRetryAttemptRef.current === 1) {
        toast.error(i18n.t("assistant.agentConnectionFailed", { error: normalizedError.message }));
      }
    }
  }, [agentKey, attachAgentSocket, commitTranscriptState, sessionId]);

  const startSession = useCallback(
    async (userRequest: string, attachments?: AgentAttachmentInput[]): Promise<AgentSendResult> => {
      if (isStoppingRef.current) return { sent: false, failedAttachmentIds: [] };
      if (!modelId) {
        toast.error(i18n.t("writing.aiSidebar.noModelSelected"));
        return { sent: false, failedAttachmentIds: [] };
      }

      sessionGenerationRef.current += 1;
      clearCanContinue();
      const processingAttachmentIds = getAttachmentProcessingIds(attachments ?? []);
      processingAttachmentIds.forEach((clientId) => {
        completedAttachmentProcessingIdsRef.current.delete(clientId);
        attachmentProcessingIdsRef.current.add(clientId);
      });
      if (processingAttachmentIds.length > 0) setIsAttachmentProcessing(true);

      let failedAttachmentIds: string[] = [];
      try {
        suppressSocketEventsAfterAbortRef.current = false;
        transportRetryAttemptRef.current = 0;
        setChanges(null);
        setChangeDetails(null);
        setChangeDetailsRevisionId(null);
        commitTranscriptState({
          messages: [createOptimisticUserMessage(userRequest, attachments)],
          status: "running",
          isRunning: true,
          currentStage: agentKey || AGENT_STAGE_TEXT.build,
        });

        const createResponse = await createAgentSession({
          project_id: projectId,
          model_id: modelId,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          max_iterations: maxIterations,
          ...(agentKey ? { agent_key: agentKey } : {}),
        });

        if (projectIdRef.current !== projectId) {
          return { sent: false, failedAttachmentIds };
        }
        onSessionCreated?.(createResponse);
        sessionIdRef.current = createResponse.session_id;
        activeModelIdRef.current = modelId;
        setSessionId(createResponse.session_id);
        queryClient.invalidateQueries({ queryKey: ["tasks", projectId], exact: false });
        attachAgentSocket(createResponse.session_id);
        await joinAgentSession(createResponse.session_id);
        if (projectIdRef.current !== projectId) {
          return { sent: false, failedAttachmentIds };
        }
        const uploadResult = await uploadPendingAgentAttachments(
          createResponse.session_id,
          attachments ?? [],
        );
        failedAttachmentIds = uploadResult.failedAttachmentIds;
        if (uploadResult.failedAttachments.length > 0) {
          updateTranscriptState((current) => ({
            ...current,
            messages: updateAttachmentErrorsInMessages(
              current.messages,
              uploadResult.failedAttachments,
            ),
          }));
        }
        await sendAgentMessage(
          createResponse.session_id,
          userRequest,
          undefined,
          undefined,
          undefined,
          uploadResult.attachments.length > 0 ? uploadResult.attachments : undefined,
          uploadResult.failedAttachments,
        );
        return { sent: true, failedAttachmentIds };
      } catch (error) {
        if (projectIdRef.current !== projectId) {
          return { sent: false, failedAttachmentIds };
        }
        console.error("Failed to start agent session:", error);
        updateTranscriptState((current) => ({
          ...current,
          status: "error",
          isRunning: false,
          currentStage: "",
        }));
        toast.error(i18n.t("assistant.startFailed"));
        return { sent: false, failedAttachmentIds };
      }
    },
    [
      agentKey,
      attachAgentSocket,
      commitTranscriptState,
      clearCanContinue,
      maxIterations,
      modelId,
      onSessionCreated,
      projectId,
      queryClient,
      reasoningEffort,
      updateTranscriptState,
    ],
  );

  const sendMessage = useCallback(
    async (message: string, attachments?: AgentAttachmentInput[]): Promise<AgentSendResult> => {
      if (isStoppingRef.current) return { sent: false, failedAttachmentIds: [] };
      const activeSessionId = sessionIdRef.current ?? sessionId;
      if (!activeSessionId) {
        toast.error(i18n.t("assistant.sessionNotFound"));
        return { sent: false, failedAttachmentIds: [] };
      }
      if (pendingMessageRef.current) {
        toast.error(i18n.t("writing.aiSidebar.cannotSendPendingMessage"));
        return { sent: false, failedAttachmentIds: [] };
      }

      clearCanContinue();

      const sessionWasRunning = transcriptStateRef.current.isRunning;
      const generation = sessionGenerationRef.current;
      const oldErrors = new Set(
        transcriptStateRef.current.messages
          .filter((item) => item.payload?.run_error === true)
          .map((item) => item.id),
      );
      const previousRoundId = currentRoundIdRef.current;
      isStartingRoundRef.current = !sessionWasRunning;
      const previousCompactionSuppression = suppressNextErrorAfterCompactionErrorRef.current;
      suppressNextErrorAfterCompactionErrorRef.current = false;
      const optimisticMessage = sessionWasRunning
        ? null
        : createOptimisticUserMessage(message, attachments);
      const processingAttachmentIds = getAttachmentProcessingIds(attachments ?? []);
      processingAttachmentIds.forEach((clientId) => {
        completedAttachmentProcessingIdsRef.current.delete(clientId);
        attachmentProcessingIdsRef.current.add(clientId);
      });
      if (processingAttachmentIds.length > 0) setIsAttachmentProcessing(true);
      let failedAttachmentIds: string[] = [];

      try {
        suppressSocketEventsAfterAbortRef.current = false;
        transportRetryAttemptRef.current = 0;
        updateTranscriptState((current) => ({
          ...current,
          messages: optimisticMessage ? [...current.messages, optimisticMessage] : current.messages,
          status: "running",
          isRunning: true,
          currentStage: getBestEffortContinueStage(current.messages, agentKey),
        }));

        if (!socketUnsubscribeRef.current) {
          attachAgentSocket(activeSessionId);
        }
        await joinAgentSession(activeSessionId);
        const uploadResult = await uploadPendingAgentAttachments(
          activeSessionId,
          attachments ?? [],
        );
        failedAttachmentIds = uploadResult.failedAttachmentIds;
        if (uploadResult.failedAttachments.length > 0) {
          updateTranscriptState((current) => ({
            ...current,
            messages: updateAttachmentErrorsInMessages(
              current.messages,
              uploadResult.failedAttachments,
            ),
          }));
        }
        const nextModelId = modelId === activeModelIdRef.current ? undefined : modelId;
        const response = await sendAgentMessage(
          activeSessionId,
          message,
          nextModelId,
          reasoningEffort,
          agentKey,
          uploadResult.attachments.length > 0 ? uploadResult.attachments : undefined,
          uploadResult.failedAttachments,
        );
        if (generation !== sessionGenerationRef.current)
          return { sent: false, failedAttachmentIds };
        if (!response.success) throw new Error(response.message);
        if (!response.queued) {
          if (previousRoundId && currentRoundIdRef.current === previousRoundId) {
            retiredRoundIdsRef.current.add(previousRoundId);
            currentRoundIdRef.current = null;
          }
          updateTranscriptState((current) => ({
            ...current,
            messages: current.messages.filter((item) => !oldErrors.has(item.id)),
          }));
        }
        isStartingRoundRef.current = false;
        if (response.model_updated && nextModelId) activeModelIdRef.current = nextModelId;
        if (response.queued && response.pending_message) {
          syncPendingMessageState(createPendingUserMessage(response.pending_message));
        }
        return { sent: true, failedAttachmentIds };
      } catch (error) {
        if (generation !== sessionGenerationRef.current)
          return { sent: false, failedAttachmentIds };
        isStartingRoundRef.current = false;
        if (currentRoundIdRef.current === previousRoundId)
          suppressNextErrorAfterCompactionErrorRef.current = previousCompactionSuppression;
        console.error("Failed to send message:", error);
        updateTranscriptState((current) => ({
          ...current,
          messages: optimisticMessage
            ? current.messages.filter((item) => !(item.isDraft && item.content === message))
            : current.messages,
          status: "error",
          isRunning: false,
          currentStage: "",
        }));
        toast.error(i18n.t("assistant.sendMessageFailed"));
        return { sent: false, failedAttachmentIds };
      }
    },
    [
      agentKey,
      attachAgentSocket,
      clearCanContinue,
      modelId,
      reasoningEffort,
      sessionId,
      syncPendingMessageState,
      updateTranscriptState,
    ],
  );

  const continueSession = useCallback(async (): Promise<boolean> => {
    const activeSessionId = sessionIdRef.current;
    const previous = { ...transcriptStateRef.current };
    if (
      !activeSessionId ||
      !canContinueRef.current ||
      isContinuingRef.current ||
      isStoppingRef.current ||
      isCompactingRef.current ||
      isRollbacking ||
      previous.isRunning ||
      (previous.status !== "idle" && previous.status !== "error")
    )
      return false;

    const generation = sessionGenerationRef.current;
    const oldErrors = new Set(
      previous.messages.filter((item) => item.payload?.run_error === true).map((item) => item.id),
    );
    const previousRoundId = currentRoundIdRef.current;
    isStartingRoundRef.current = true;
    const previousCompactionSuppression = suppressNextErrorAfterCompactionErrorRef.current;
    suppressNextErrorAfterCompactionErrorRef.current = false;
    const previousSuppression = suppressSocketEventsAfterAbortRef.current;
    isContinuingRef.current = true;
    setIsContinuing(true);
    clearCanContinue();
    suppressSocketEventsAfterAbortRef.current = false;
    transportRetryAttemptRef.current = 0;
    updateTranscriptState((current) => ({
      ...current,
      status: "running",
      isRunning: true,
      currentStage: getBestEffortContinueStage(current.messages, agentKey),
    }));
    try {
      if (!socketUnsubscribeRef.current) attachAgentSocket(activeSessionId);
      await joinAgentSession(activeSessionId);
      if (generation !== sessionGenerationRef.current) return false;
      const result = await continueAgentSession(activeSessionId);
      if (generation !== sessionGenerationRef.current) return false;
      if (!result.success) throw new Error(result.message || i18n.t("assistant.continueFailed"));
      if (previousRoundId && currentRoundIdRef.current === previousRoundId) {
        retiredRoundIdsRef.current.add(previousRoundId);
        currentRoundIdRef.current = null;
      }
      updateTranscriptState((current) => ({
        ...current,
        messages: current.messages.filter((item) => !oldErrors.has(item.id)),
      }));
      isStartingRoundRef.current = false;
      return true;
    } catch (error) {
      if (generation !== sessionGenerationRef.current) return false;
      isStartingRoundRef.current = false;
      if (currentRoundIdRef.current === previousRoundId)
        suppressNextErrorAfterCompactionErrorRef.current = previousCompactionSuppression;
      if (transcriptStateRef.current.status === "running") {
        suppressSocketEventsAfterAbortRef.current = previousSuppression;
        updateTranscriptState((current) => ({
          ...current,
          status: previous.status,
          isRunning: previous.isRunning,
          currentStage: previous.currentStage,
        }));
      }
      toast.error(getAgentApiErrorMessage(error, i18n.t("assistant.continueFailed")));
      await refreshCanContinue();
      return false;
    } finally {
      if (generation === sessionGenerationRef.current) {
        isContinuingRef.current = false;
        setIsContinuing(false);
      }
    }
  }, [
    agentKey,
    attachAgentSocket,
    clearCanContinue,
    isRollbacking,
    refreshCanContinue,
    updateTranscriptState,
  ]);

  const compactSession = useCallback(async () => {
    if (isStoppingRef.current) return false;
    const activeSessionId = sessionIdRef.current ?? sessionId;
    if (!activeSessionId) {
      toast.error(i18n.t("assistant.sessionNotFound"));
      return false;
    }
    if (isCompactingRef.current) {
      toast.error(i18n.t("assistant.compactionRunning"));
      return false;
    }
    if (
      transcriptStateRef.current.status === "running" ||
      transcriptStateRef.current.status === "waiting_answer" ||
      transcriptStateRef.current.status === "waiting_approval"
    ) {
      toast.error(i18n.t("assistant.compactionRunningToast"));
      return false;
    }

    try {
      manualCompactionPreviousStateRef.current = {
        status: transcriptStateRef.current.status,
        isRunning: transcriptStateRef.current.isRunning,
        currentStage: transcriptStateRef.current.currentStage,
      };
      syncCompactingState(true);
      suppressSocketEventsAfterAbortRef.current = false;
      transportRetryAttemptRef.current = 0;
      if (!socketUnsubscribeRef.current) {
        attachAgentSocket(activeSessionId);
        await joinAgentSession(activeSessionId);
      }
      handleEvent({
        id: `compaction:manual:${activeSessionId}:pending`,
        correlation_id: `compaction:manual:${activeSessionId}:pending`,
        type: "compaction",
        role: "system",
        status: "running",
        display: "list",
        content: i18n.t("assistant.compactionRunning"),
        payload: {
          session_id: activeSessionId,
          trigger: "manual",
        },
      });
      const result = await compactAgentSession(activeSessionId);
      if (!result.success) {
        throw new Error(i18n.t("assistant.compactionFailed"));
      }
      handleEvent({
        id: `compaction:${result.compaction_id}`,
        correlation_id: `compaction:${result.compaction_id}`,
        type: "compaction",
        role: "system",
        status: "completed",
        display: "list",
        content: i18n.t("assistant.compactionDone"),
        payload: {
          session_id: result.session_id,
          compaction_id: result.compaction_id,
          trigger: "manual",
          start_seq: result.start_seq,
          end_seq: result.end_seq,
          source_input_tokens: result.source_input_tokens,
          summary_tokens: result.summary_tokens,
        },
      });
      return true;
    } catch (error) {
      console.error("Compaction failed:", error);
      const shouldToast = isCompactingRef.current;
      const previousState = manualCompactionPreviousStateRef.current;
      manualCompactionPreviousStateRef.current = null;
      syncCompactingState(false);
      updateTranscriptState((current) =>
        restoreManualCompactionTranscriptState(current, previousState, activeSessionId),
      );
      if (shouldToast) {
        toast.error(
          `${i18n.t("assistant.compactionFailed")}：${getAgentApiErrorMessage(error, i18n.t("assistant.compactionFailed"))}`,
        );
      }
      return false;
    }
  }, [attachAgentSocket, handleEvent, sessionId, syncCompactingState, updateTranscriptState]);

  const handleToolApproval = useCallback(
    async (approvalId: string, approved: boolean) => {
      if (!sessionId) {
        toast.error(i18n.t("assistant.sessionNotFound"));
        return;
      }
      try {
        console.debug("[agent:approval] click", { sessionId, approvalId, approved });
        suppressSocketEventsAfterAbortRef.current = false;
        ignoredApprovalIdsRef.current.add(approvalId);
        const nextMessages = removeApprovalMessageById(
          transcriptStateRef.current.messages,
          approvalId,
        );
        const hasPendingApproval = hasApprovalMessage(nextMessages);
        updateTranscriptState((current) => ({
          ...current,
          messages: nextMessages,
          status: hasPendingApproval ? "waiting_approval" : "running",
          isRunning: !hasPendingApproval,
          currentStage: hasPendingApproval ? "" : i18n.t("assistant.applyingChanges"),
        }));
        if (!socketUnsubscribeRef.current) {
          attachAgentSocket(sessionId);
          await joinAgentSession(sessionId);
        }
        await submitAgentToolApproval(sessionId, approvalId, approved);
      } catch (error) {
        console.error("Tool approval failed:", error);
        ignoredApprovalIdsRef.current.delete(approvalId);
        updateTranscriptState((current) => ({
          ...current,
          status: "error",
          isRunning: false,
          currentStage: "",
        }));
        toast.error(i18n.t("assistant.toolApprovalFailed"));
      }
    },
    [attachAgentSocket, sessionId, updateTranscriptState],
  );

  const submitQuestionAnswer = useCallback(
    async (actionId: string, answer: ClarificationAnswerItem[], skipped = false) => {
      if (!sessionId) {
        toast.error(i18n.t("assistant.sessionNotFound"));
        return;
      }
      if (!actionId) {
        toast.error(i18n.t("assistant.clarificationNotFound"));
        return;
      }

      try {
        suppressSocketEventsAfterAbortRef.current = false;
        updateTranscriptState((current) => ({
          ...current,
          messages: current.messages.filter(
            (item) =>
              item.type !== "question" && item.type !== "clarification" && item.type !== "error",
          ),
          status: "running",
          isRunning: true,
          currentStage: getBestEffortContinueStage(current.messages, agentKey),
        }));
        if (!socketUnsubscribeRef.current) {
          attachAgentSocket(sessionId);
          await joinAgentSession(sessionId);
        }
        await submitAgentQuestionAnswer(sessionId, actionId, answer, skipped);
      } catch (error) {
        console.error("Question answer failed:", error);
        updateTranscriptState((current) => ({
          ...current,
          status: "error",
          isRunning: false,
          currentStage: "",
        }));
        toast.error(i18n.t("assistant.submitAnswerFailed"));
      }
    },
    [agentKey, attachAgentSocket, sessionId, updateTranscriptState],
  );

  const handleBatchDecision = useCallback(
    async (
      panel: AgentMessage,
      decision: { approved?: boolean; answer?: ClarificationAnswerItem[]; skipped?: boolean },
    ) => {
      const batchId = panel.interruptBatchId;
      if (!batchId || panel.interruptBatchTotal === undefined) return;
      const current = interruptBatchRef.current;
      if (!current || current.batchId !== batchId) return;
      const interruptId = panel.correlationId || panel.id;
      current.decisions[interruptId] = {
        interrupt_id: interruptId,
        action_type: panel.type === "approval" ? "tool_approval" : "clarification",
        ...(panel.type === "approval"
          ? { approval_id: interruptId, approved: decision.approved }
          : { action_id: interruptId, answer: decision.answer, skipped: decision.skipped }),
      };
      const decisionCount = Object.keys(current.decisions).length;
      const batchTotal = panel.interruptBatchTotal ?? current.panels.length;
      updateTranscriptState((state) => ({
        ...state,
        messages: state.messages.map((item) =>
          item.id === panel.id ? { ...item, status: "completed" } : item,
        ),
        status: decisionCount < batchTotal ? state.status : "running",
        isRunning: decisionCount >= batchTotal,
      }));
      if (current.panels.length < batchTotal || decisionCount < batchTotal) return;
      try {
        await submitAgentInterruptBatch(
          sessionId || "",
          batchId,
          Object.values(current.decisions).map((item) => ({
            interrupt_id: String(item.interrupt_id),
            action_type: item.action_type as "tool_approval" | "clarification",
            approval_id: typeof item.approval_id === "string" ? item.approval_id : undefined,
            approved: typeof item.approved === "boolean" ? item.approved : undefined,
            action_id: typeof item.action_id === "string" ? item.action_id : undefined,
            answer: Array.isArray(item.answer) ? item.answer : undefined,
            skipped: item.skipped === true,
          })),
        );
        interruptBatchRef.current = null;
      } catch (error) {
        console.error("Interrupt batch resume failed:", error);
        updateTranscriptState((state) => ({
          ...state,
          messages: state.messages.map((item) =>
            item.interruptBatchId === batchId ? { ...item, status: "pending" } : item,
          ),
          status: current.panels.some((item) => item.type === "approval")
            ? "waiting_approval"
            : "waiting_answer",
          isRunning: false,
        }));
        toast.error(i18n.t("assistant.toolApprovalFailed"));
      }
    },
    [sessionId, updateTranscriptState],
  );

  const resetSession = useCallback(() => {
    isStartingRoundRef.current = false;
    currentRoundIdRef.current = null;
    retiredRoundIdsRef.current.clear();
    sessionGenerationRef.current += 1;
    isStoppingRef.current = false;
    setIsStopping(false);
    clearCanContinue();
    isContinuingRef.current = false;
    setIsContinuing(false);
    historyTaskIdRef.current = null;
    resetPagination(null);
    sessionIdRef.current = null;
    activeModelIdRef.current = null;
    suppressSocketEventsAfterAbortRef.current = false;
    transportRetryAttemptRef.current = 0;
    suppressNextErrorAfterCompactionErrorRef.current = false;
    ignoredApprovalIdsRef.current.clear();
    interruptBatchRef.current = null;
    manualCompactionPreviousStateRef.current = null;
    attachmentProcessingIdsRef.current.clear();
    completedAttachmentProcessingIdsRef.current.clear();
    setIsAttachmentProcessing(false);
    setChanges(null);
    setChangeDetails(null);
    setChangeDetailsRevisionId(null);
    syncPendingMessageState(null);
    syncCompactingState(false);
    setIsRollbacking(false);
    setSessionId(null);
    commitTranscriptState(createAgentTranscriptLiveState());
    socketUnsubscribeRef.current?.();
    socketUnsubscribeRef.current = null;
  }, [
    clearCanContinue,
    commitTranscriptState,
    resetPagination,
    syncCompactingState,
    syncPendingMessageState,
  ]);

  useEffect(() => {
    resetSession();
  }, [projectId, resetSession]);

  const abortSession = useCallback(async () => {
    if (isStoppingRef.current) return;
    sessionGenerationRef.current += 1;
    const generation = sessionGenerationRef.current;
    const previousCanContinue = canContinueRef.current;
    continueRefreshRef.current += 1;
    isStoppingRef.current = true;
    setIsStopping(true);
    isContinuingRef.current = false;
    setIsContinuing(false);
    const activeSessionId = sessionIdRef.current;
    const previousTranscriptState = {
      ...transcriptStateRef.current,
      messages: [...transcriptStateRef.current.messages],
    };
    const previousInterruptBatch = interruptBatchRef.current;
    const previousPendingMessage = pendingMessageRef.current;
    const previousIsCompacting = isCompactingRef.current;
    const previousSuppression = suppressSocketEventsAfterAbortRef.current;
    const optimisticCanContinue = Boolean(
      activeSessionId &&
      !previousIsCompacting &&
      previousTranscriptState.isRunning &&
      previousTranscriptState.status === "running",
    );
    canContinueRef.current = optimisticCanContinue || previousCanContinue;
    setCanContinue(canContinueRef.current);
    const previousManualCompactionState = manualCompactionPreviousStateRef.current;
    suppressSocketEventsAfterAbortRef.current = true;
    transportRetryAttemptRef.current = 0;
    suppressNextErrorAfterCompactionErrorRef.current = false;
    interruptBatchRef.current = null;
    manualCompactionPreviousStateRef.current = null;
    attachmentProcessingIdsRef.current.clear();
    completedAttachmentProcessingIdsRef.current.clear();
    setIsAttachmentProcessing(false);
    socketUnsubscribeRef.current?.();
    socketUnsubscribeRef.current = null;
    syncPendingMessageState(null);
    syncCompactingState(false);
    updateTranscriptState((current) =>
      abortCompactionTranscriptState(
        {
          ...current,
          messages: clearPendingInterruptMessages(
            clearRetryMessages(cancelStreamingAgentMessages(current.messages)),
          ),
        },
        activeSessionId ?? undefined,
      ),
    );

    try {
      if (activeSessionId) {
        const result = await cancelAgentSession(activeSessionId);
        if (generation !== sessionGenerationRef.current) return;
        if (!result.success) throw new Error(i18n.t("assistant.cancelSessionFailed"));
        await refreshCanContinue(activeSessionId, true);
      }
    } catch (error) {
      if (generation !== sessionGenerationRef.current) return;
      console.error("Failed to cancel agent session:", error);
      interruptBatchRef.current = previousInterruptBatch;
      manualCompactionPreviousStateRef.current = previousManualCompactionState;
      suppressSocketEventsAfterAbortRef.current = previousSuppression;
      syncPendingMessageState(previousPendingMessage);
      syncCompactingState(previousIsCompacting);
      commitTranscriptState(previousTranscriptState);
      continueRefreshRef.current += 1;
      canContinueRef.current = previousCanContinue;
      setCanContinue(previousCanContinue);
      toast.error(getAgentApiErrorMessage(error, i18n.t("assistant.cancelSessionFailed")));
      if (activeSessionId) {
        attachAgentSocket(activeSessionId);
        await joinAgentSession(activeSessionId).catch((joinError) => {
          console.error("Failed to restore agent session connection:", joinError);
        });
      }
    } finally {
      if (generation === sessionGenerationRef.current) {
        isStoppingRef.current = false;
        setIsStopping(false);
      }
    }
  }, [
    attachAgentSocket,
    commitTranscriptState,
    refreshCanContinue,
    syncCompactingState,
    syncPendingMessageState,
    updateTranscriptState,
  ]);

  const loadSession = useCallback(
    (
      existingSessionId: string,
      existingMessages: AgentMessage[],
      options: {
        reconnect?: boolean;
        isRemoteRunning?: boolean;
        primaryAgentKey?: string;
        pendingInterrupts?: Record<string, unknown>[];
        currentError?: AgentRunError | null;
        currentRoundId?: string | null;
        initialChanges?: AgentSessionChanges | null;
        taskId: string;
        messagesCursor: number | null;
        messagesHasMore: boolean;
      },
    ) => {
      const loadedRoundId =
        options.currentRoundId !== undefined
          ? options.currentRoundId
          : (options.currentError?.roundId ??
            existingMessages.findLast((message) => message.revisionId)?.revisionId ??
            null);
      const isSameSession = sessionIdRef.current === existingSessionId;
      if (isSameSession && loadedRoundId && retiredRoundIdsRef.current.has(loadedRoundId)) return;
      const currentError =
        options.currentError?.roundId === loadedRoundId && !options.isRemoteRunning
          ? options.currentError
          : null;
      const unscopedErrors =
        isSameSession && !options.isRemoteRunning && loadedRoundId === currentRoundIdRef.current
          ? transcriptStateRef.current.messages.filter(
              (message) => message.payload?.run_error === true && !message.payload.round_id,
            )
          : [];
      sessionGenerationRef.current += 1;
      const generation = sessionGenerationRef.current;
      if (!isSameSession) retiredRoundIdsRef.current.clear();
      else if (currentRoundIdRef.current && currentRoundIdRef.current !== loadedRoundId)
        retiredRoundIdsRef.current.add(currentRoundIdRef.current);
      isStartingRoundRef.current = false;
      currentRoundIdRef.current = loadedRoundId;
      for (const message of existingMessages) {
        if (message.revisionId && message.revisionId !== currentRoundIdRef.current)
          retiredRoundIdsRef.current.add(message.revisionId);
      }
      isStoppingRef.current = false;
      setIsStopping(false);
      clearCanContinue();
      isContinuingRef.current = false;
      setIsContinuing(false);
      setIsRollbacking(false);
      historyTaskIdRef.current = options.taskId;
      setSessionLoadVersion((version) => version + 1);
      resetPagination(options.taskId, options);
      sessionIdRef.current = existingSessionId;
      activeModelIdRef.current = null;
      suppressSocketEventsAfterAbortRef.current = false;
      transportRetryAttemptRef.current = 0;
      suppressNextErrorAfterCompactionErrorRef.current = false;
      syncPendingMessageState(null);
      syncCompactingState(false);
      setSessionId(existingSessionId);
      setChanges(options.initialChanges ?? null);
      setChangeDetails(null);
      setChangeDetailsRevisionId(null);
      socketUnsubscribeRef.current?.();
      socketUnsubscribeRef.current = null;

      const pendingInterruptMessages = buildPendingInterruptMessages(
        options.pendingInterrupts ?? [],
      );
      const loadedMessages = [
        ...existingMessages.filter((message) => message.payload?.run_error !== true),
        ...unscopedErrors,
        ...(currentError
          ? [
              {
                id: `run-error:${currentError.roundId}`,
                type: "error" as const,
                role: "system" as const,
                status: "error" as const,
                display: "list" as const,
                timestamp: Date.now(),
                content: currentError.reason,
                payload: {
                  run_error: true,
                  round_id: currentError.roundId,
                  type: currentError.type,
                },
              },
            ]
          : []),
        ...pendingInterruptMessages.filter(
          (interrupt) => !existingMessages.some((message) => message.id === interrupt.id),
        ),
      ];
      const pendingBatch = pendingInterruptMessages.find(
        (message) => message.interruptBatchId && message.interruptBatchTotal,
      );
      if (pendingBatch?.interruptBatchId && pendingBatch.interruptBatchTotal) {
        interruptBatchRef.current = {
          batchId: pendingBatch.interruptBatchId,
          panels: pendingInterruptMessages
            .filter((message) => message.interruptBatchId === pendingBatch.interruptBatchId)
            .sort(
              (left, right) => (left.interruptBatchIndex ?? 0) - (right.interruptBatchIndex ?? 0),
            ),
          decisions: {},
        };
      } else {
        interruptBatchRef.current = null;
      }
      const loadedState = getLoadedAgentSessionState({
        messages: loadedMessages,
        isRemoteRunning: options.isRemoteRunning,
        primaryAgentKey: options.primaryAgentKey ?? agentKey,
      });
      commitTranscriptState({
        messages: loadedMessages,
        status: loadedState.status,
        isRunning: loadedState.isRunning,
        currentStage: loadedState.currentStage,
      });
      void refreshCanContinue();

      if (options.reconnect && shouldJoinLoadedAgentSession(loadedState)) {
        attachAgentSocket(existingSessionId);
        void joinAgentSession(existingSessionId).catch((error) => {
          if (generation !== sessionGenerationRef.current) return;
          transportRetryAttemptRef.current += 1;
          const normalizedError =
            error instanceof Error ? error : new Error(i18n.t("common.error"));
          const next = applyTransportReconnectState({
            messages: transcriptStateRef.current.messages,
            error: normalizedError,
            attempt: transportRetryAttemptRef.current,
            currentStage: transcriptStateRef.current.currentStage,
            fallbackStage: getBestEffortContinueStage(
              transcriptStateRef.current.messages,
              options.primaryAgentKey ?? agentKey,
            ),
            preservedStatus: loadedState.status,
          });
          commitTranscriptState(next);
          if (transportRetryAttemptRef.current === 1) {
            toast.error(
              i18n.t("assistant.agentConnectionFailed", { error: normalizedError.message }),
            );
          }
        });
      }
    },
    [
      agentKey,
      attachAgentSocket,
      clearCanContinue,
      commitTranscriptState,
      refreshCanContinue,
      resetPagination,
      syncCompactingState,
      syncPendingMessageState,
    ],
  );

  const cancelPendingMessage = useCallback(async (): Promise<string | null> => {
    const activeSessionId = sessionIdRef.current ?? sessionId;
    const activePendingMessage = pendingMessageRef.current;
    if (!activeSessionId || !activePendingMessage) return null;

    try {
      const result = await cancelPendingAgentMessage(
        activeSessionId,
        activePendingMessage.messageId,
      );
      syncPendingMessageState(null);
      return result.restored_message_content;
    } catch (error) {
      console.error("Failed to cancel pending agent message:", error);
      if (pendingMessageRef.current?.messageId !== activePendingMessage.messageId) {
        return null;
      }
      toast.error(i18n.t("assistant.cancelPendingFailed"));
      return null;
    }
  }, [sessionId, syncPendingMessageState]);

  const previewRollbackToRevision = useCallback(
    async (messageId: string): Promise<boolean> => {
      if (!sessionId || isRollbacking || isRunning || isCompactingRef.current) {
        return false;
      }

      const targetMessage = messages.find((m) => m.id === messageId);
      if (!isUserTextMessage(targetMessage) || !targetMessage.revisionId) {
        return false;
      }

      const result = await previewAgentRollback(sessionId, targetMessage.revisionId);
      return result.has_interleaved_edits;
    },
    [sessionId, isRollbacking, isRunning, messages],
  );

  const rollbackToRevision = useCallback(
    async (
      messageId: string,
      mode: "separate" | "full" = "separate",
    ): Promise<RollbackInputRestore | null> => {
      if (!sessionId || isRollbacking || isRunning || isCompactingRef.current) {
        toast.error(i18n.t("assistant.rollbackImpossible"));
        return null;
      }

      const targetMessage = messages.find((m) => m.id === messageId);
      if (!isUserTextMessage(targetMessage)) {
        toast.error(i18n.t("assistant.rollbackOnlyUserMessage"));
        return null;
      }

      if (!targetMessage.revisionId) {
        toast.error(i18n.t("assistant.rollbackNoRevision"));
        return null;
      }

      setIsRollbacking(true);
      clearCanContinue();
      invalidatePagination();
      const generation = sessionGenerationRef.current;
      const taskId = historyTaskIdRef.current;

      try {
        const result = await rollbackAgentRevision(sessionId, targetMessage.revisionId, mode);
        if (generation !== sessionGenerationRef.current) return null;

        if (result.success) {
          const previousRoundId = currentRoundIdRef.current;
          currentRoundIdRef.current = null;
          retiredRoundIdsRef.current.clear();
          if (previousRoundId) retiredRoundIdsRef.current.add(previousRoundId);
          isStartingRoundRef.current = false;
          const currentMessages = transcriptStateRef.current.messages;
          const targetIndex = currentMessages.findIndex((m) => m.id === messageId);
          commitTranscriptState({
            messages: currentMessages.slice(0, targetIndex),
            status: "idle",
            isRunning: false,
            currentStage: "",
          });

          if (taskId) {
            try {
              const task = await fetchTask(taskId);
              if (generation !== sessionGenerationRef.current) return null;
              currentRoundIdRef.current = task.currentRevisionId ?? null;
              if (currentRoundIdRef.current)
                retiredRoundIdsRef.current.delete(currentRoundIdRef.current);
              resetPagination(taskId, task);
              setSessionLoadVersion((version) => version + 1);
              commitTranscriptState({
                messages: buildAgentMessagesFromTaskMessages(task.messages, task, task.createdAt),
                status: "idle",
                isRunning: false,
                currentStage: "",
              });
            } catch {
              if (generation !== sessionGenerationRef.current) return null;
              toast.error(i18n.t("writing.aiSidebar.taskLoadFailed"));
            }
          }

          invalidateChapterQueries();
          invalidateNoteQueries();
          invalidateWorldEntryQueries();
          invalidateCharacterQueries();
          void refreshChanges(sessionId);

          toast.success(i18n.t("assistant.rollbackSuccess"));

          return {
            content: result.restored_message_content,
            attachments: result.restored_attachments,
          };
        } else {
          toast.error(i18n.t("assistant.rollbackFailed"));
          return null;
        }
      } catch (error) {
        if (generation !== sessionGenerationRef.current) return null;
        console.error("Rollback failed:", error);
        const serverDetail = isAxiosError<{ detail?: unknown }>(error)
          ? error.response?.data?.detail
          : undefined;
        const message =
          typeof serverDetail === "string" && serverDetail.trim()
            ? serverDetail.trim()
            : i18n.t(
                mode === "separate"
                  ? "assistant.rollbackSeparateFailed"
                  : "assistant.rollbackFailed",
              );
        toast.error(message);
        return null;
      } finally {
        if (generation === sessionGenerationRef.current) setIsRollbacking(false);
      }
    },
    [
      clearCanContinue,
      commitTranscriptState,
      invalidatePagination,
      resetPagination,
      sessionId,
      isRollbacking,
      isRunning,
      messages,
      invalidateChapterQueries,
      invalidateCharacterQueries,
      invalidateNoteQueries,
      invalidateWorldEntryQueries,
      refreshChanges,
    ],
  );

  const forkFromRevision = useCallback(
    async (sourceRevisionId: string, title?: string): Promise<AgentForkResponse | null> => {
      const activeSessionId = sessionIdRef.current ?? sessionId;
      if (!activeSessionId || isRollbacking || isRunning || isCompactingRef.current) {
        toast.error(i18n.t("assistant.forkImpossible"));
        return null;
      }
      if (!sourceRevisionId) {
        toast.error(i18n.t("assistant.forkNoRevision"));
        return null;
      }
      if (!modelId) {
        toast.error(i18n.t("writing.aiSidebar.noModelSelected"));
        return null;
      }

      const generation = getPaginationGeneration();
      try {
        const result = await forkAgentSession(
          activeSessionId,
          sourceRevisionId,
          modelId,
          reasoningEffort,
          title,
        );
        if (generation !== getPaginationGeneration()) return null;
        queryClient.invalidateQueries({ queryKey: ["tasks", projectId], exact: false });
        toast.success(i18n.t("assistant.forkSuccess"));
        return result;
      } catch (error) {
        if (generation !== getPaginationGeneration()) return null;
        console.error("Fork failed:", error);
        toast.error(i18n.t("assistant.forkFailed"));
        return null;
      }
    },
    [
      getPaginationGeneration,
      isRollbacking,
      isRunning,
      modelId,
      projectId,
      queryClient,
      reasoningEffort,
      sessionId,
    ],
  );

  return {
    sessionId,
    ...messagePagination,
    sessionLoadVersion,
    invalidatePagination,
    messages,
    pendingMessage,
    status,
    isRunning,
    canContinue,
    isContinuing,
    isStopping,
    continueSession,
    refreshCanContinue,
    isCompacting,
    isRollbacking,
    isAttachmentProcessing,
    currentStage,
    startSession,
    sendMessage,
    resetSession,
    loadSession,
    changes,
    changeDetails,
    changeDetailsRevisionId,
    refreshChanges,
    loadChangeDetails,
    disconnectTransport,
    reconnectTransport,
    compactSession,
    cancelPendingMessage,
    previewRollbackToRevision,
    rollbackToRevision,
    forkFromRevision,
    handleToolApproval,
    submitQuestionAnswer,
    handleBatchDecision,
    abortSession,
  };
}
