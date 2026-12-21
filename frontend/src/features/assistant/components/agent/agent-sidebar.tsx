import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type React from "react";
import { useTranslation } from "react-i18next";

import { toast } from "@/components";
import { pluginsQueryOptions } from "@/features/plugins/api";
import i18n from "@/i18n";
import type {
  AgentAttachment,
  AgentForkResponse,
  AgentChangeSummary,
  AgentSessionCreateResponse,
  ReasoningEffort,
  TokenUsageState,
} from "@/lib/agent.types";

import { useAgentSession } from "../../hooks/use-agent-session";
import type { PendingAgentAttachment } from "../../lib/agent-file-attachments";
import { getMentionPluginQuote, parseAssistantMarkup } from "../../lib/mention-text";
import { AgentMessages } from "./agent-messages";
import { AgentSpecialPanels } from "./agent-special-panels";
import { getAgentSpecialPanels, type AgentSpecialPanel } from "./agent-special-panels-state";

interface AgentSidebarProps {
  projectId: string;
  scrollToBottomKey?: string | null;
  modelId: string;
  reasoningEffort?: ReasoningEffort;
  agentKey?: string;
  getInputValue: () => string;
  attachments: PendingAgentAttachment[];
  onClearInput: () => void;
  onClearAttachments: () => void;
  onRestoreAttachments?: (attachments: AgentAttachment[]) => void;
  onSetInputValue?: (value: string) => void;
  onOpenMentionChapter?: (chapterId: string, chapterTitle: string) => void;
  onOpenChanges?: (summary: AgentChangeSummary, revisionId?: string) => void;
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
  currentTaskTitle?: string;
  onForkCreated?: (response: AgentForkResponse) => void | Promise<void>;
  onSessionCreated?: (response: AgentSessionCreateResponse) => void;
  projectedSpecialPanels?: AgentSpecialPanel[];
  onAtBottomChange?: (isAtBottom: boolean) => void;
  onLoadingChange?: (isLoading: boolean) => void;
  historyStatusHost?: HTMLElement | null;
  scrollToBottomFnRef?: React.MutableRefObject<(() => void) | null>;
}

export function useAgentSidebar({
  projectId,
  scrollToBottomKey,
  modelId,
  reasoningEffort,
  agentKey,
  getInputValue,
  attachments,
  onClearInput,
  onClearAttachments,
  onRestoreAttachments,
  onSetInputValue,
  onOpenMentionChapter,
  onOpenChanges,
  onTokenUsage,
  onTaskUsageSnapshot,
  onTaskUsageDelta,
  onTaskTitleUpdated,
  currentTaskTitle,
  onForkCreated,
  onSessionCreated,
  projectedSpecialPanels = [],
  onAtBottomChange,
  onLoadingChange,
  historyStatusHost,
  scrollToBottomFnRef,
}: AgentSidebarProps) {
  const { i18n: i18nInstance } = useTranslation();
  const { data: plugins, isError: isPluginQueryError } = useQuery(pluginsQueryOptions);
  const {
    messages: agentMessages,
    changes: agentChanges,
    pendingMessage,
    status: agentStatus,
    isRunning: isAgentRunning,
    canContinue,
    isContinuing,
    isStopping,
    continueSession,
    refreshCanContinue,
    isCompacting: isAgentCompacting,
    isRollbacking: isAgentRollbacking,
    isAttachmentProcessing: isAgentAttachmentProcessing,
    currentStage: agentCurrentStage,
    sessionId: agentSessionId,
    startSession: startAgentSession,
    sendMessage: sendAgentMessage,
    resetSession: resetAgentSession,
    loadSession: loadAgentSession,
    disconnectTransport: disconnectAgentTransport,
    reconnectTransport: reconnectAgentTransport,
    compactSession: compactAgentSession,
    cancelPendingMessage,
    previewRollbackToRevision,
    rollbackToRevision: rollbackAgentRevision,
    forkFromRevision: forkAgentFromRevision,
    handleToolApproval: handleAgentToolApproval,
    submitQuestionAnswer: submitAgentQuestionAnswer,
    handleBatchDecision,
    abortSession: abortAgentSession,
    refreshChanges: refreshAgentChanges,
    changeDetails: agentChangeDetails,
    changeDetailsRevisionId: agentChangeDetailsRevisionId,
    loadChangeDetails: loadAgentChangeDetails,
    loadEarlier,
    isLoadingEarlier,
    messagesHasMore,
    hasEarlierError,
    generation,
    sessionLoadVersion,
    invalidatePagination,
  } = useAgentSession({
    projectId,
    modelId,
    reasoningEffort,
    agentKey,
    maxIterations: 5,
    onTokenUsage,
    onTaskUsageSnapshot,
    onTaskUsageDelta,
    onTaskTitleUpdated,
    onSessionCreated,
  });

  const handleSend = useCallback(
    async (messageOverride?: string) => {
      if (isStopping) return;
      if (agentStatus === "waiting_answer" || agentStatus === "waiting_approval") {
        toast.error(
          agentStatus === "waiting_answer"
            ? i18n.t("writing.aiSidebar.cannotSendWaitingAnswer")
            : i18n.t("writing.aiSidebar.cannotSendWaitingApproval"),
        );
        return;
      }
      if (pendingMessage) {
        toast.error(i18n.t("writing.aiSidebar.cannotSendPendingMessage"));
        return;
      }
      const messageToSend = messageOverride ?? getInputValue();
      if (!messageToSend.trim() && attachments.length === 0) return;
      if (!modelId) {
        toast.error(i18n.t("writing.aiSidebar.noModelSelected"));
        return;
      }

      const quotes = parseAssistantMarkup(messageToSend).flatMap((segment) => {
        if (typeof segment === "string" || segment.markup !== "mention") return [];
        const quote = getMentionPluginQuote(segment);
        return quote ? [quote] : [];
      });
      if (quotes.length) {
        const target = document.querySelector<HTMLElement>('[data-plugin-agent-active="true"]');
        if (
          quotes.some(
            (quote) =>
              quote.target.projectId !== projectId ||
              quote.target.tabId !== target?.dataset.pluginAgentTab ||
              quote.target.taskId !== (target?.dataset.pluginAgentTask || null),
          )
        ) {
          toast.error(i18n.t("writing.aiSidebar.quoteConversationChanged"));
          return;
        }
        if (!plugins || isPluginQueryError) {
          toast.error(i18n.t("writing.aiSidebar.quotePluginCheckFailed"));
          return;
        }
        if (
          quotes.some(
            (quote) =>
              !plugins.some(
                (plugin) => plugin.id === quote.pluginId && plugin.status === "enabled",
              ),
          )
        ) {
          toast.error(i18n.t("writing.aiSidebar.quotePluginUnavailable"));
          return;
        }
      }

      const attachmentsToSend = attachments;

      scrollToBottomFnRef?.current?.();
      const sendPromise = agentSessionId
        ? sendAgentMessage(messageToSend, attachmentsToSend)
        : startAgentSession(messageToSend, attachmentsToSend);
      onClearInput();
      onClearAttachments();
      await sendPromise;
    },
    [
      isStopping,
      projectId,
      getInputValue,
      agentStatus,
      modelId,
      onClearInput,
      agentSessionId,
      sendAgentMessage,
      startAgentSession,
      pendingMessage,
      attachments,
      plugins,
      isPluginQueryError,
      onClearAttachments,
      scrollToBottomFnRef,
    ],
  );

  const handleCancelPendingMessage = useCallback(async (): Promise<void> => {
    const restored = await cancelPendingMessage();
    if (restored && onSetInputValue) {
      onSetInputValue(restored);
    }
  }, [cancelPendingMessage, onSetInputValue]);

  const handleRollback = useCallback(
    async (messageId: string, mode: "separate" | "full" = "separate"): Promise<string | null> => {
      const result = await rollbackAgentRevision(messageId, mode);
      if (result) {
        onSetInputValue?.(result.content);
        onRestoreAttachments?.(result.attachments);
      }
      return result?.content ?? null;
    },
    [rollbackAgentRevision, onRestoreAttachments, onSetInputValue],
  );

  const handleFork = useCallback(
    async (sourceRevisionId: string, title?: string): Promise<boolean> => {
      const result = await forkAgentFromRevision(sourceRevisionId, title);
      if (!result) return false;
      await onForkCreated?.(result);
      return true;
    },
    [forkAgentFromRevision, onForkCreated],
  );
  const specialPanels = useMemo(
    () => [...getAgentSpecialPanels(agentMessages), ...projectedSpecialPanels],
    // getAgentSpecialPanels translates summaries via i18n.t at projection time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentMessages, i18nInstance.language, projectedSpecialPanels],
  );
  const hasProjectedApprovalPanels = projectedSpecialPanels.some(
    (panel) => panel.kind === "approval",
  );

  return {
    messages: agentMessages,
    changes: agentChanges,
    changeDetails: agentChangeDetails,
    changeDetailsRevisionId: agentChangeDetailsRevisionId,
    pendingMessage,
    status: agentStatus,
    isRunning: isAgentRunning,
    canContinue,
    isContinuing,
    isStopping,
    onContinue: continueSession,
    refreshCanContinue,
    isCompacting: isAgentCompacting,
    isRollbacking: isAgentRollbacking,
    currentStage: agentCurrentStage,
    sessionId: agentSessionId,
    onSend: handleSend,
    onAbort: abortAgentSession,
    onCancelPendingMessage: handleCancelPendingMessage,
    resetSession: resetAgentSession,
    loadSession: loadAgentSession,
    invalidatePagination,
    refreshChanges: refreshAgentChanges,
    loadChangeDetails: loadAgentChangeDetails,
    disconnectTransport: disconnectAgentTransport,
    reconnectTransport: reconnectAgentTransport,
    compactSession: compactAgentSession,
    rollbackToRevision: handleRollback,
    MessagesComponent: (
      <AgentMessages
        messages={agentMessages}
        onLoadEarlier={loadEarlier}
        isLoadingEarlier={isLoadingEarlier}
        messagesHasMore={messagesHasMore}
        hasEarlierError={hasEarlierError}
        historyGeneration={generation}
        isRunning={isAgentRunning}
        isRollbacking={isAgentRollbacking}
        status={agentStatus}
        isAttachmentProcessing={isAgentAttachmentProcessing}
        currentStage={agentCurrentStage}
        scrollToBottomKey={
          scrollToBottomKey ? `${scrollToBottomKey}:${sessionLoadVersion}` : undefined
        }
        onPreviewRollback={previewRollbackToRevision}
        onRollback={handleRollback}
        onFork={handleFork}
        currentTaskTitle={currentTaskTitle}
        onOpenMentionChapter={onOpenMentionChapter}
        onOpenChanges={onOpenChanges}
        onAbortRetry={abortAgentSession}
        changes={agentChanges}
        onAtBottomChange={onAtBottomChange}
        onLoadingChange={onLoadingChange}
        historyStatusHost={historyStatusHost}
        scrollToBottomFnRef={scrollToBottomFnRef}
      />
    ),
    SpecialPanelsComponent: (
      <AgentSpecialPanels
        panels={specialPanels}
        embedded
        onApproveTool={
          agentStatus === "waiting_approval" || hasProjectedApprovalPanels
            ? handleAgentToolApproval
            : undefined
        }
        onSubmitQuestionAnswer={submitAgentQuestionAnswer}
        onSkipQuestion={(actionId) => void submitAgentQuestionAnswer(actionId, [], true)}
        onBatchDecision={(panel, decision) => {
          const message = agentMessages.find((item) => item.id === panel.id);
          if (message) void handleBatchDecision(message, decision);
        }}
      />
    ),
  };
}
