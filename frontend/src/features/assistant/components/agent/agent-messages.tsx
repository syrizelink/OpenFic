/**
 * Agent Messages
 *
 * Agent 消息列表组件
 */

import {
  AlertDialog,
  Box,
  Button,
  Dialog,
  Flex,
  IconButton,
  Text,
  TextField,
  Tooltip,
} from "@radix-ui/themes";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, GitFork, Info, RotateCcw } from "lucide-react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";

import { ConfirmDialog, InfoTooltip, Spinner, toast } from "@/components";
import { fetchSettings } from "@/features/settings/lib/settings-api";
import type {
  AgentChangeSummary,
  AgentMessage as AgentMessageType,
  AgentSessionChanges,
} from "@/lib/agent.types";

import { AgentChangeSummaryCard } from "./agent-changes";
import { AgentMessageNavigation } from "./agent-message-navigation";
import {
  buildAgentMessageNavigationItems,
  getActiveMessageNavigationIndex,
  type AgentMessageNavigationItem,
} from "./agent-message-navigation-utils";
import { AgentMessageRenderer } from "./agent-message-renderer";
import {
  getStreamingFollowSignal,
  getPrependedBlockCount,
  shouldAutoScrollOnFrameChange,
  shouldFollowBottom,
} from "./agent-messages-scroll";
import { getAgentRunningStatus } from "./agent-running-status";
import { AgentStatusMessage } from "./agent-status-message";
import {
  buildAgentRoundChangeSummaries,
  buildAgentDisplayItemsByBlock,
  buildAgentMessageBlocks,
  buildAgentRoundProcesses,
  buildAgentRoundDisplayBlocks,
  getAgentRoundToolbarTargets,
  getVisibleAgentMessageBlocks,
  type AgentDisplayItemPlacement,
  type AgentRoundToolbarTarget,
} from "./display/agent-message-blocks";
import type { AgentMessageBlock, AgentRoundProcess } from "./display/agent-message-blocks";

import "./agent-message-blocks.css";

import { buildAgentDisplayItems } from "./display/agent-message-display-items";
import { getTurnProcessTitle } from "./display/agent-process-summary";
import { normalizeDisplayMessages } from "./display/display-message-normalization";
import type {
  AgentBlockDisplayMessage,
  BlockDisplayMessage,
} from "./display/display-message-types";
import {
  ProcessMessage,
  ProcessMessageHeader,
} from "./message-blocks/blocks/process/process-message";
import {
  createDisclosureStore,
  useDisclosureItem,
  type DisclosureStore,
} from "./message-blocks/shared/message-disclosure";
import {
  MessageBlockContent,
  MessageBlockShell,
  MessageDisclosureProvider,
} from "./message-blocks/shared/message-shell";

const COPY_FEEDBACK_MS = 1200;
const MAX_BOTTOM_RESTORE_ATTEMPTS = 120;
const INITIAL_FIRST_ITEM_INDEX = 1_000_000_000;
const OVERLAY_SCROLLBAR_HIT_AREA_PX = 16;
const FORK_TITLE_MAX_LENGTH = 200;
const FORK_TITLE_SUFFIX = "(Fork)";

function buildDefaultForkTitle(sourceTitle?: string): string {
  const base = sourceTitle?.trim() || "Agent Session";
  let maxBaseLength = FORK_TITLE_MAX_LENGTH - FORK_TITLE_SUFFIX.length;
  if (maxBaseLength < base.length && maxBaseLength > 0) {
    const prevCode = base.charCodeAt(maxBaseLength - 1);
    const nextCode = base.charCodeAt(maxBaseLength);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      maxBaseLength -= 1;
    }
  }
  return `${base.slice(0, maxBaseLength)}${FORK_TITLE_SUFFIX}`;
}

function shouldShowAgentMessagesLoading(isListHidden: boolean, hasMessages: boolean): boolean {
  return isListHidden && hasMessages;
}

function estimateAgentBlockHeight(
  block: AgentMessageBlock,
  hasChangeSummary = false,
  isRoundExpanded = false,
): number {
  const changeSummaryHeight = hasChangeSummary ? 150 : 0;
  if (block.roundContent) {
    const processHeight = isRoundExpanded
      ? block.roundContent.blocks.reduce(
          (height, member) => height + estimateAgentBlockHeight(member),
          0,
        )
      : 0;
    return 32 + processHeight + (block.roundContent.finalMessage ? 210 : 0) + changeSummaryHeight;
  }
  if (block.type === "node") return 120 + changeSummaryHeight;
  if (block.type === "user") return 100;
  return 120 + block.messages.length * 90 + changeSummaryHeight;
}

const RESOLVED_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const timestampFormatterCache = new Map<string, Intl.DateTimeFormat>();
const formattedTimestampCache = new Map<string, string>();

function getTimestampFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = timestampFormatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      hourCycle: "h23",
    });
    timestampFormatterCache.set(timeZone, formatter);
  }
  return formatter;
}

function getTimestampParts(
  timestamp: number,
  timeZone = RESOLVED_TIME_ZONE,
): Record<string, string> {
  const formatter = getTimestampFormatter(timeZone);
  return formatter
    .formatToParts(new Date(timestamp))
    .reduce<Record<string, string>>((result, part) => {
      if (part.type !== "literal") result[part.type] = part.value;
      return result;
    }, {});
}

function formatAgentToolbarTimestamp(timestamp?: number, now = Date.now()): string {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return "";
  const timeZone = RESOLVED_TIME_ZONE;
  const currentDayBucket = Math.floor(now / 60_000);
  const minuteBucket = Math.floor(timestamp / 60_000);
  const cacheKey = `${timeZone}:${currentDayBucket}:${minuteBucket}`;
  const cached = formattedTimestampCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const value = getTimestampParts(timestamp, timeZone);
  const current = getTimestampParts(now, timeZone);
  const hourMinute = `${value.hour}:${value.minute}`;
  let formatted = `${value.year}-${value.month}-${value.day} ${hourMinute}`;
  if (value.year === current.year && value.month === current.month && value.day === current.day) {
    formatted = hourMinute;
  } else if (value.year === current.year) {
    formatted = `${value.month}-${value.day} ${hourMinute}`;
  }

  if (formattedTimestampCache.size > 500) formattedTimestampCache.clear();
  formattedTimestampCache.set(cacheKey, formatted);
  return formatted;
}

interface AgentMessagesProps {
  messages: AgentMessageType[];
  isRunning: boolean;
  isRollbacking: boolean;
  status: "idle" | "running" | "waiting_answer" | "waiting_approval" | "completed" | "error";
  isAttachmentProcessing?: boolean;
  currentStage: string;
  scrollToBottomKey?: string | null;
  onPreviewRollback?: (messageId: string) => Promise<boolean>;
  onRollback: (messageId: string, mode?: "separate" | "full") => Promise<string | null>;
  onFork?: (sourceRevisionId: string, title?: string) => Promise<boolean | void>;
  currentTaskTitle?: string;
  onOpenMentionChapter?: (chapterId: string, chapterTitle: string) => void;
  onAbortRetry?: () => void;
  changes?: AgentSessionChanges | null;
  onOpenChanges?: (summary: AgentChangeSummary, revisionId?: string) => void;
  onAtBottomChange?: (isAtBottom: boolean) => void;
  onLoadingChange?: (isLoading: boolean) => void;
  historyStatusHost?: HTMLElement | null;
  scrollToBottomFnRef?: React.MutableRefObject<(() => void) | null>;
  messagesHasMore?: boolean;
  isLoadingEarlier?: boolean;
  hasEarlierError?: boolean;
  historyGeneration?: number;
  onLoadEarlier?: (retry?: boolean) => Promise<void>;
}

function isRollbackableUserMessage(message: AgentMessageType): boolean {
  return (
    (message.type === "user_request" || (message.type === "text" && message.role === "user")) &&
    Boolean(message.revisionId)
  );
}

function getCurrentRoundStartedAt(messages: AgentMessageType[]): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      (message.type === "user_request" || (message.type === "text" && message.role === "user")) &&
      Number.isFinite(message.timestamp)
    ) {
      return message.timestamp;
    }
  }
  return undefined;
}

function isAgentBlockDisplayMessage(
  message: BlockDisplayMessage,
): message is AgentBlockDisplayMessage {
  return (
    message.type !== "user_request" && message.type !== "node_start" && message.type !== "node_end"
  );
}

function areBlockMessageListsEqual(previous: BlockDisplayMessage[], next: BlockDisplayMessage[]) {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

interface AgentBlockContentProps {
  messages: BlockDisplayMessage[];
  displayItemPlacements?: AgentDisplayItemPlacement[];
  excludedMessageId?: string;
  isProcessCollapsed: boolean;
  isProcessDetailed: boolean;
  isProcessActive: boolean;
  onOpenMentionChapter?: (chapterId: string, chapterTitle: string) => void;
  onAbortRetry?: () => void;
}

const AgentBlockContent = memo(
  function AgentBlockContent({
    messages,
    displayItemPlacements,
    excludedMessageId,
    isProcessCollapsed,
    isProcessDetailed,
    isProcessActive,
    onOpenMentionChapter,
    onAbortRetry,
  }: AgentBlockContentProps) {
    const agentMessages = useMemo(() => messages.filter(isAgentBlockDisplayMessage), [messages]);
    const [displayState, setDisplayState] = useState(() => ({
      messages: agentMessages,
      items: buildAgentDisplayItems(agentMessages),
    }));
    let displayItems = displayState.items;
    if (displayState.messages !== agentMessages) {
      displayItems = buildAgentDisplayItems(agentMessages, displayState.items);
      setDisplayState({ messages: agentMessages, items: displayItems });
    }
    const fallbackPlacements = displayItems.map((item, index, items) => ({
      item,
      isClosed: item.type === "process" && (index < items.length - 1 || !isProcessActive),
    }));
    const renderedPlacements = (displayItemPlacements ?? fallbackPlacements).filter(
      ({ item }) =>
        !excludedMessageId ||
        (item.type === "process"
          ? !item.messages.some((message) => message.id === excludedMessageId)
          : item.message.id !== excludedMessageId),
    );

    return (
      <MessageDisclosureProvider resetKey={isProcessCollapsed}>
        <Flex
          direction="column"
          gap="2"
          className="agent-message-block-content"
        >
          {renderedPlacements.map(({ item, isClosed }) => (
            <Box
              key={item.id}
              data-scroll-message-ids={JSON.stringify(
                item.type === "process"
                  ? item.messages.map((message) => message.id)
                  : [item.message.id],
              )}
            >
              {item.type === "process" ? (
                <ProcessMessage
                  messages={item.messages}
                  detailed={isProcessDetailed}
                  isParentCollapsed={isProcessCollapsed}
                  isClosed={isClosed}
                  onAbortRetry={onAbortRetry}
                />
              ) : (
                <AgentMessageRenderer
                  message={item.message}
                  onOpenMentionChapter={onOpenMentionChapter}
                  onAbortRetry={onAbortRetry}
                />
              )}
            </Box>
          ))}
        </Flex>
      </MessageDisclosureProvider>
    );
  },
  (prev, next) =>
    areBlockMessageListsEqual(prev.messages, next.messages) &&
    prev.displayItemPlacements === next.displayItemPlacements &&
    prev.excludedMessageId === next.excludedMessageId &&
    prev.isProcessCollapsed === next.isProcessCollapsed &&
    prev.isProcessDetailed === next.isProcessDetailed &&
    prev.isProcessActive === next.isProcessActive &&
    prev.onOpenMentionChapter === next.onOpenMentionChapter &&
    prev.onAbortRetry === next.onAbortRetry,
);

interface AgentTurnProcessCardProps {
  process: AgentRoundProcess;
  processDisclosureStore: DisclosureStore;
  roundBlocks: AgentMessageBlock[];
  blockIndex: number;
  finalMessageId?: string;
  renderRoundMember: (
    member: AgentMessageBlock,
    blockIndex: number,
    isProcessCollapsed: boolean,
    excludedMessageId?: string,
  ) => ReactNode;
}

const AgentTurnProcessCard = memo(function AgentTurnProcessCard({
  process,
  processDisclosureStore,
  roundBlocks,
  blockIndex,
  finalMessageId,
  renderRoundMember,
}: AgentTurnProcessCardProps) {
  const { t } = useTranslation();
  const { isExpanded, toggleExpanded } = useDisclosureItem(processDisclosureStore, process.id);
  const isProcessCollapsed = Boolean(process.canCollapse && !isExpanded);

  return (
    <MessageBlockShell
      className="agent-process-card agent-turn-process-card"
      expandable={process.canCollapse}
      flush
    >
      {process.canCollapse ? (
        <ProcessMessageHeader
          key="turn-process-header"
          title={getTurnProcessTitle(process.elapsedMs, t)}
          showIcon={false}
          expanded={!isProcessCollapsed}
          label={
            isProcessCollapsed
              ? t("assistant.expandTurnProcess")
              : t("assistant.collapseTurnProcess")
          }
          onToggle={toggleExpanded}
        />
      ) : null}
      <MessageBlockContent
        key="turn-process-content"
        marginTop={process.canCollapse ? 16 : 0}
        motionKey={`turn:${process.id}`}
        visible={!isProcessCollapsed}
      >
        <Flex
          direction="column"
          gap="2"
        >
          {roundBlocks.map((member) => (
            <Fragment key={member.id}>
              {renderRoundMember(member, blockIndex, isProcessCollapsed, finalMessageId)}
            </Fragment>
          ))}
        </Flex>
      </MessageBlockContent>
    </MessageBlockShell>
  );
});

interface ActiveNavigationStore {
  getIndex: () => number;
  setIndex: (nextIndex: number) => void;
  clamp: (itemCount: number) => void;
  subscribe: (listener: () => void) => () => void;
}

function createActiveNavigationStore(): ActiveNavigationStore {
  let index = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    getIndex: () => index,
    setIndex: (nextIndex) => {
      if (index === nextIndex) return;
      index = nextIndex;
      notify();
    },
    clamp: (itemCount) => {
      const nextIndex = itemCount === 0 ? 0 : Math.min(index, itemCount - 1);
      if (index === nextIndex) return;
      index = nextIndex;
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const AgentNavigationSection = memo(function AgentNavigationSection({
  items,
  store,
  onNavigate,
}: {
  items: readonly AgentMessageNavigationItem[];
  store: ActiveNavigationStore;
  onNavigate: (blockIndex: number) => void;
}) {
  const activeIndex = useSyncExternalStore(store.subscribe, store.getIndex, store.getIndex);
  return (
    <AgentMessageNavigation
      items={items}
      activeIndex={activeIndex}
      onNavigate={onNavigate}
    />
  );
});

const VIRTUOSO_INITIAL_TOP_MOST_ITEM_INDEX = { index: "LAST", align: "end" } as const;

const AgentVirtuosoRow = memo(function AgentVirtuosoRow({
  block,
  blockIndex,
  renderRow,
}: {
  block: AgentMessageBlock;
  blockIndex: number;
  renderRow: (block: AgentMessageBlock, blockIndex: number) => ReactNode;
}) {
  return renderRow(block, blockIndex);
});

function DeferredTooltip({
  active,
  content,
  children,
}: {
  active: boolean;
  content: string;
  children: ReactElement;
}) {
  if (!active) return children;
  return <Tooltip content={content}>{children}</Tooltip>;
}

function useDeferredToolbarTooltips() {
  const [tooltipsActive, setTooltipsActive] = useState(false);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const pendingRestoreFocusIndexRef = useRef<number | null>(null);

  // Only activate Radix Tooltip on pointer hover, and preserve focus if a button was already focused.
  const activateTooltips = useCallback(() => {
    const container = toolbarRef.current;
    if (
      container &&
      document.activeElement instanceof HTMLElement &&
      container.contains(document.activeElement)
    ) {
      const buttons = Array.from(container.querySelectorAll<HTMLElement>("button"));
      const activeIndex = buttons.indexOf(document.activeElement);
      pendingRestoreFocusIndexRef.current = activeIndex >= 0 ? activeIndex : null;
    } else {
      pendingRestoreFocusIndexRef.current = null;
    }
    setTooltipsActive(true);
  }, []);

  useLayoutEffect(() => {
    if (!tooltipsActive) return;
    const focusIndex = pendingRestoreFocusIndexRef.current;
    pendingRestoreFocusIndexRef.current = null;
    if (focusIndex === null) return;
    const buttons = toolbarRef.current?.querySelectorAll<HTMLElement>("button");
    buttons?.[focusIndex]?.focus({ preventScroll: true });
  }, [tooltipsActive]);

  return { toolbarRef, tooltipsActive, activateTooltips };
}

const AgentRoundToolbar = memo(function AgentRoundToolbar({
  target,
  isCopied,
  canFork,
  copyTooltip,
  copyAriaLabel,
  forkLabel,
  onCopy,
  onFork,
}: {
  target: AgentRoundToolbarTarget;
  isCopied: boolean;
  canFork: boolean;
  copyTooltip: string;
  copyAriaLabel: string;
  forkLabel: string;
  onCopy: () => void;
  onFork: () => void;
}) {
  const { toolbarRef, tooltipsActive, activateTooltips } = useDeferredToolbarTooltips();
  const timestampText = formatAgentToolbarTimestamp(target.timestamp);

  return (
    <div
      ref={toolbarRef}
      className="agent-message-round-toolbar agent-message-block-toolbar"
      data-align="left"
      onPointerEnter={tooltipsActive ? undefined : activateTooltips}
    >
      <DeferredTooltip
        active={tooltipsActive}
        content={copyTooltip}
      >
        <IconButton
          size="1"
          variant="ghost"
          color={isCopied ? "green" : "gray"}
          aria-label={copyAriaLabel}
          className="agent-message-block-toolbar-button"
          data-copied={isCopied ? "true" : undefined}
          disabled={!target.copyContent}
          onClick={onCopy}
        >
          {isCopied ? <Check size={13} /> : <Copy size={13} />}
        </IconButton>
      </DeferredTooltip>
      {canFork ? (
        <DeferredTooltip
          active={tooltipsActive}
          content={forkLabel}
        >
          <IconButton
            size="1"
            variant="ghost"
            color="gray"
            aria-label={forkLabel}
            className="agent-message-block-toolbar-button"
            onClick={onFork}
          >
            <GitFork size={13} />
          </IconButton>
        </DeferredTooltip>
      ) : null}
      {timestampText ? (
        <span className="agent-message-block-toolbar-timestamp">{timestampText}</span>
      ) : null}
    </div>
  );
});

const AgentUserToolbar = memo(function AgentUserToolbar({
  timestamp,
  isCopied,
  canShowRollback,
  isCheckingRollback,
  isCheckingThisRollback,
  copyTooltip,
  copyAriaLabel,
  rollbackLabel,
  onCopy,
  onRollback,
}: {
  timestamp?: number;
  isCopied: boolean;
  canShowRollback: boolean;
  isCheckingRollback: boolean;
  isCheckingThisRollback: boolean;
  copyTooltip: string;
  copyAriaLabel: string;
  rollbackLabel: string;
  onCopy: () => void;
  onRollback: () => void;
}) {
  const { toolbarRef, tooltipsActive, activateTooltips } = useDeferredToolbarTooltips();
  const timestampText = formatAgentToolbarTimestamp(timestamp);

  return (
    <div
      ref={toolbarRef}
      className="agent-message-block-toolbar"
      data-align="right"
      data-visible={isCheckingThisRollback ? "true" : undefined}
      onPointerEnter={tooltipsActive ? undefined : activateTooltips}
    >
      {timestampText ? (
        <span className="agent-message-block-toolbar-timestamp">{timestampText}</span>
      ) : null}
      <DeferredTooltip
        active={tooltipsActive}
        content={copyTooltip}
      >
        <IconButton
          size="1"
          variant="ghost"
          color={isCopied ? "green" : "gray"}
          aria-label={copyAriaLabel}
          className="agent-message-block-toolbar-button"
          data-copied={isCopied ? "true" : undefined}
          onClick={onCopy}
        >
          {isCopied ? <Check size={13} /> : <Copy size={13} />}
        </IconButton>
      </DeferredTooltip>
      {canShowRollback ? (
        <DeferredTooltip
          active={tooltipsActive}
          content={rollbackLabel}
        >
          <IconButton
            size="1"
            variant="ghost"
            color="gray"
            aria-label={rollbackLabel}
            aria-busy={isCheckingThisRollback || undefined}
            className="agent-message-block-toolbar-button"
            disabled={isCheckingRollback}
            onClick={onRollback}
          >
            {isCheckingThisRollback ? <Spinner size={12} /> : <RotateCcw size={13} />}
          </IconButton>
        </DeferredTooltip>
      ) : null}
    </div>
  );
});

interface AgentMessagesFooterContext {
  statusMessage: string;
  showStatus: boolean;
  hasMessages: boolean;
  roundStartedAt?: number;
  bottomRef: React.RefObject<HTMLDivElement | null>;
  scrollParent: HTMLElement | null;
  onLoadingChange?: (isLoading: boolean) => void;
  showHistoryLoading: boolean;
  hasEarlierError: boolean;
  isRollbacking: boolean;
  onLoadEarlier: (retry?: boolean) => void;
  prependOffsetRef: React.MutableRefObject<number>;
  onHistoryViewportShow: (top: number) => void;
  historyStatusHost: HTMLElement | null;
  onHistoryListLayout: () => void;
}

export function AgentMessagesLoading({
  scrollParent,
  onLoadingChange,
}: {
  scrollParent: HTMLElement | null;
  onLoadingChange?: (isLoading: boolean) => void;
}) {
  const { t } = useTranslation();
  useLayoutEffect(() => {
    onLoadingChange?.(true);
    return () => onLoadingChange?.(false);
  }, [onLoadingChange]);
  const host = scrollParent?.parentElement;
  if (!scrollParent || !host) return null;
  const bounds = scrollParent.getBoundingClientRect();
  const hostBounds = host.getBoundingClientRect();

  return createPortal(
    <Flex
      className="ai-sidebar-loading-state"
      align="center"
      justify="center"
      direction="column"
      gap="3"
      style={{ height: bounds.bottom - hostBounds.top }}
      role="status"
    >
      <Spinner size={18} />
      <Text
        size="2"
        color="gray"
      >
        {t("assistant.loadingTask")}
      </Text>
    </Flex>,
    host,
  );
}

function AgentMessagesList({
  context,
  ...props
}: ComponentPropsWithRef<"div"> & { context?: AgentMessagesFooterContext }) {
  const prependOffsetRef = context?.prependOffsetRef;
  const marginTop = props.style?.marginTop;
  const onHistoryListLayout = context?.onHistoryListLayout;
  const showLoading = shouldShowAgentMessagesLoading(
    props.style?.visibility === "hidden",
    context?.hasMessages ?? false,
  );
  useLayoutEffect(() => {
    if (prependOffsetRef) prependOffsetRef.current = typeof marginTop === "number" ? marginTop : 0;
    onHistoryListLayout?.();
  }, [
    prependOffsetRef,
    marginTop,
    onHistoryListLayout,
    props.children,
    props.style?.paddingTop,
    props.style?.paddingBottom,
  ]);
  return (
    <>
      <div
        {...props}
        className="agent-message-virtual-list"
      />
      {showLoading ? (
        <AgentMessagesLoading
          scrollParent={context?.scrollParent ?? null}
          onLoadingChange={context?.onLoadingChange}
        />
      ) : null}
    </>
  );
}

const AgentMessagesFooter = memo(function AgentMessagesFooter({
  context,
}: {
  context: AgentMessagesFooterContext;
}) {
  return (
    <>
      {context.showStatus ? (
        <AgentStatusMessage
          content={context.statusMessage}
          startedAt={context.roundStartedAt}
        />
      ) : null}
      <Box
        ref={context.bottomRef}
        className="agent-message-bottom-anchor"
      />
    </>
  );
});

function AgentMessagesHistoryStatus({ context }: { context: AgentMessagesFooterContext }) {
  const { t } = useTranslation();
  const {
    hasEarlierError,
    historyStatusHost,
    onHistoryViewportShow,
    scrollParent,
    showHistoryLoading,
  } = context;
  const headerRef = useRef<HTMLDivElement | null>(null);
  const isVisible = showHistoryLoading || hasEarlierError;
  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!isVisible || !historyStatusHost || !header || !scrollParent) return;
    let height = header.getBoundingClientRect().height;
    const syncViewport = () => {
      height = header.getBoundingClientRect().height;
      onHistoryViewportShow(scrollParent.getBoundingClientRect().top);
    };
    syncViewport();
    const observer = new ResizeObserver(syncViewport);
    observer.observe(header);
    return () => {
      observer.disconnect();
      scrollParent.scrollTop = Math.max(0, scrollParent.scrollTop - height);
    };
  }, [historyStatusHost, isVisible, onHistoryViewportShow, scrollParent]);
  if (!isVisible || !historyStatusHost) return null;
  return createPortal(
    <Flex
      ref={headerRef}
      className="agent-message-history-status"
      align="center"
      justify="center"
      gap="2"
      role="status"
      aria-live="polite"
    >
      {context.showHistoryLoading ? (
        <>
          <Spinner size={12} />
          <Text
            size="1"
            color="gray"
          >
            {t("assistant.loadingEarlierMessages")}
          </Text>
        </>
      ) : (
        <>
          <Text
            size="1"
            color="gray"
          >
            {t("assistant.loadEarlierMessagesFailed")}
          </Text>
          <Button
            size="1"
            variant="ghost"
            onClick={() => context.onLoadEarlier(true)}
            disabled={context.isRollbacking}
          >
            {t("assistant.retryEarlierMessages")}
          </Button>
        </>
      )}
    </Flex>,
    historyStatusHost,
  );
}

export const AgentMessages = memo(function AgentMessages({
  messages,
  isRunning,
  isRollbacking,
  status,
  isAttachmentProcessing = false,
  currentStage,
  scrollToBottomKey,
  onPreviewRollback,
  onRollback,
  onFork,
  currentTaskTitle,
  onOpenMentionChapter,
  onAbortRetry,
  changes,
  onOpenChanges,
  onAtBottomChange,
  onLoadingChange,
  historyStatusHost = null,
  scrollToBottomFnRef,
  messagesHasMore = false,
  isLoadingEarlier = false,
  hasEarlierError = false,
  historyGeneration = 0,
  onLoadEarlier,
}: AgentMessagesProps) {
  const { t } = useTranslation();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });
  const processDisplayMode = settings?.agentProcessDisplayMode ?? "standard";
  const [processDisclosureStore] = useState(() => createDisclosureStore());
  const contentRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const shouldFollowBottomRef = useRef(true);
  const isRestoringLoadedSessionBottomRef = useRef(false);
  const pendingLoadedSessionRestoreKeyRef = useRef<string | null | undefined>(null);
  const resizeFrameRef = useRef<{ scrollHeight: number; clientHeight: number } | null>(null);
  const lastLoadScrollKeyRef = useRef<string | null | undefined>(null);
  const copyFeedbackTimerRef = useRef<number | null>(null);
  const restoreScrollRafRef = useRef<number | null>(null);
  const streamingScrollRafRef = useRef<number | null>(null);
  const isAtBottomRef = useRef(true);
  const historyAnchorRef = useRef<{
    id: string;
    top: number;
    viewportTop: number;
    element: HTMLElement;
    fallbacks: { id: string; top: number; element: HTMLElement }[];
    messages: AgentMessageType[];
    blocks: AgentMessageBlock[];
    generation: number;
  } | null>(null);
  const visibleBlocksRef = useRef<AgentMessageBlock[]>([]);
  const prependOffsetRef = useRef(0);
  const historyRestoreRafRef = useRef<number | null>(null);
  const historyResizeObserverRef = useRef<ResizeObserver | null>(null);
  const historyLoadRafRef = useRef<number | null>(null);
  const isRestoringHistoryRef = useRef(false);
  const [isRestoringHistory, setIsRestoringHistory] = useState(false);
  const isHistoryCommittingRef = useRef(false);
  const historyPresentationShiftRef = useRef(0);
  const clearHistoryPresentation = useCallback(() => {
    contentRef.current
      ?.querySelector<HTMLElement>(".agent-message-virtual-list")
      ?.style.removeProperty("--agent-history-shift");
    historyPresentationShiftRef.current = 0;
  }, []);
  const syncHistoryPresentation = useCallback(() => {
    const anchor = historyAnchorRef.current;
    const list = contentRef.current?.querySelector<HTMLElement>(".agent-message-virtual-list");
    if (!isHistoryCommittingRef.current || !anchor?.element.isConnected || !list) return;
    // Retain the old viewport while sizes commit; restoration uses the unshifted coordinates.
    const logicalTop =
      anchor.element.getBoundingClientRect().top - historyPresentationShiftRef.current;
    const shift = anchor.viewportTop + anchor.top - logicalTop;
    if (Math.abs(shift - historyPresentationShiftRef.current) < 0.01) return;
    list.style.setProperty("--agent-history-shift", `${shift}px`);
    historyPresentationShiftRef.current = shift;
  }, []);
  const measuredHistoryBlocksRef = useRef(new Map<string, number>());
  const measureHistoryItem = useCallback(
    (element: HTMLElement, field: "offsetHeight" | "offsetWidth") => {
      const size = Math.round(
        element.getBoundingClientRect()[field === "offsetHeight" ? "height" : "width"],
      );
      if (field === "offsetHeight" && size > 0) {
        const firstChild = element.firstElementChild;
        const block =
          firstChild instanceof HTMLElement && firstChild.dataset.messageBlockId
            ? firstChild
            : element.querySelector<HTMLElement>("[data-message-block-id]");
        if (block?.dataset.messageBlockId) {
          measuredHistoryBlocksRef.current.set(
            block.dataset.messageBlockId,
            Number(block.dataset.messageBlockMessageCount),
          );
        }
      }
      if (isHistoryCommittingRef.current) syncHistoryPresentation();
      return size;
    },
    [syncHistoryPresentation],
  );
  const historyTopArmedRef = useRef(false);
  const handleHistoryViewportShow = useCallback((top: number) => {
    const anchor = historyAnchorRef.current;
    if (!anchor) return;
    anchor.viewportTop = top;
  }, []);
  const cancelHistoryRestore = useCallback(() => {
    clearHistoryPresentation();
    historyAnchorRef.current = null;
    isRestoringHistoryRef.current = false;
    setIsRestoringHistory(false);
    isHistoryCommittingRef.current = false;
    historyResizeObserverRef.current?.disconnect();
    historyResizeObserverRef.current = null;
    if (historyRestoreRafRef.current !== null)
      window.cancelAnimationFrame(historyRestoreRafRef.current);
    historyRestoreRafRef.current = null;
  }, [clearHistoryPresentation]);
  const cancelFollowBottom = useCallback(() => {
    // User intent must cancel pending writes before the browser emits a scroll event.
    shouldFollowBottomRef.current = false;
    isRestoringLoadedSessionBottomRef.current = false;
    pendingLoadedSessionRestoreKeyRef.current = null;
    if (streamingScrollRafRef.current !== null) {
      window.cancelAnimationFrame(streamingScrollRafRef.current);
      streamingScrollRafRef.current = null;
    }
    if (restoreScrollRafRef.current !== null) {
      window.cancelAnimationFrame(restoreScrollRafRef.current);
      restoreScrollRafRef.current = null;
    }
    if (isAtBottomRef.current) {
      isAtBottomRef.current = false;
      onAtBottomChange?.(false);
    }
  }, [onAtBottomChange]);
  const captureHistoryAnchor = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container || isRestoringHistoryRef.current) return;
    const top = container.getBoundingClientRect().top;
    const anchors = contentRef.current?.querySelectorAll<HTMLElement>("[data-scroll-message-ids]");
    const visibleAnchors = Array.from(anchors ?? []).filter((element) => {
      const rect = element.getBoundingClientRect();
      return (
        !element.closest('[aria-hidden="true"], [inert]') &&
        rect.height > 0 &&
        rect.bottom > top + 12
      );
    });
    const visibleAnchorSet = new Set(visibleAnchors);
    const candidates = visibleAnchors
      .filter(
        (element) =>
          !Array.from(element.querySelectorAll<HTMLElement>("[data-scroll-message-ids]")).some(
            (child) =>
              visibleAnchorSet.has(child) &&
              child.getBoundingClientRect().top < top + container.clientHeight,
          ),
      )
      .flatMap((element) => {
        const ids = JSON.parse(element.dataset.scrollMessageIds ?? "[]") as string[];
        return ids[0]
          ? [{ id: ids[0], top: element.getBoundingClientRect().top - top, element }]
          : [];
      });
    const anchor = candidates[0];
    if (!anchor || anchor.top >= container.clientHeight) return;
    historyAnchorRef.current = {
      ...anchor,
      viewportTop: container.getBoundingClientRect().top,
      fallbacks: candidates.slice(1),
      messages,
      blocks: visibleBlocksRef.current,
      generation: historyGeneration,
    };
  }, [historyGeneration, messages]);
  const handleLoadEarlier = useCallback(
    (retry = false) => {
      if (
        !onLoadEarlier ||
        isRollbacking ||
        isLoadingEarlier ||
        !messagesHasMore ||
        (hasEarlierError && !retry) ||
        isRestoringLoadedSessionBottomRef.current ||
        isRestoringHistoryRef.current ||
        historyLoadRafRef.current !== null
      )
        return;
      historyTopArmedRef.current = false;
      cancelFollowBottom();
      // Virtuoso updates its visible range after the scroll event.
      historyLoadRafRef.current = window.requestAnimationFrame(() => {
        historyLoadRafRef.current = null;
        captureHistoryAnchor();
        if (!historyAnchorRef.current) {
          historyTopArmedRef.current = true;
          return;
        }
        measuredHistoryBlocksRef.current.clear();
        void onLoadEarlier(retry);
      });
    },
    [
      cancelFollowBottom,
      captureHistoryAnchor,
      hasEarlierError,
      isLoadingEarlier,
      isRollbacking,
      messagesHasMore,
      onLoadEarlier,
    ],
  );
  const [copiedActionId, setCopiedActionId] = useState<string | null>(null);
  const [pendingRollback, setPendingRollback] = useState<{
    message: AgentMessageType;
    requiresCollaborationChoice: boolean;
  } | null>(null);
  const [rollingBackMode, setRollingBackMode] = useState<"separate" | "full" | null>(null);
  const [checkingRollbackMessageId, setCheckingRollbackMessageId] = useState<string | null>(null);
  const isCheckingRollback = checkingRollbackMessageId !== null;
  const rollbackPreviewRequestRef = useRef(0);
  const [pendingForkTarget, setPendingForkTarget] = useState<AgentRoundToolbarTarget | null>(null);
  const [forkTitle, setForkTitle] = useState("");
  const [isForking, setIsForking] = useState(false);
  const [collapsedNodeIds, setCollapsedNodeIds] = useState<Set<string>>(() => new Set());
  const [activeNavigationStore] = useState(() => createActiveNavigationStore());
  const [scrollParent, setScrollParent] = useState<HTMLElement | null>(null);
  const streamFollowSignal = getStreamingFollowSignal(messages);
  const runningStatus = useMemo(() => getAgentRunningStatus(messages), [messages]);
  const roundStartedAt = useMemo(() => getCurrentRoundStartedAt(messages), [messages]);
  const statusMessage = isAttachmentProcessing
    ? t("assistant.runningStatus.attachmentProcessing")
    : status === "running"
      ? t(`assistant.runningStatus.${runningStatus ?? "considering"}`)
      : currentStage;

  const getScrollContainer = useCallback(
    () => scrollContainerRef.current ?? bottomRef.current?.closest(".ai-sidebar-messages"),
    [],
  );

  const scrollContainerToBottom = useCallback((container: HTMLElement) => {
    container.scrollTop = container.scrollHeight;
  }, []);

  const scheduleFollowBottomScroll = useCallback(() => {
    const container = getScrollContainer();
    if (!(container instanceof HTMLElement)) return;
    if (!shouldFollowBottomRef.current) return;
    if (isRestoringHistoryRef.current) return;
    if (streamingScrollRafRef.current !== null) return;
    streamingScrollRafRef.current = window.requestAnimationFrame(() => {
      streamingScrollRafRef.current = null;
      const activeContainer = getScrollContainer();
      if (!(activeContainer instanceof HTMLElement)) return;
      if (!shouldFollowBottomRef.current) return;
      if (isRestoringHistoryRef.current) return;
      scrollContainerToBottom(activeContainer);
    });
  }, [getScrollContainer, scrollContainerToBottom]);

  const scheduleLoadedSessionBottomRestore = useCallback(() => {
    if (!isRestoringLoadedSessionBottomRef.current) return;
    const key = pendingLoadedSessionRestoreKeyRef.current;
    if (!key) return;
    const container = getScrollContainer();
    if (!(container instanceof HTMLElement)) return;
    if (restoreScrollRafRef.current !== null) return;
    restoreScrollRafRef.current = window.requestAnimationFrame(() => {
      restoreScrollRafRef.current = null;
      if (pendingLoadedSessionRestoreKeyRef.current !== key) return;
      const activeContainer = getScrollContainer();
      if (!(activeContainer instanceof HTMLElement)) return;
      scrollContainerToBottom(activeContainer);
      isRestoringLoadedSessionBottomRef.current = false;
      pendingLoadedSessionRestoreKeyRef.current = null;
      shouldFollowBottomRef.current = true;
      isAtBottomRef.current = true;
      onAtBottomChange?.(true);
    });
  }, [getScrollContainer, onAtBottomChange, scrollContainerToBottom]);

  useEffect(() => {
    const container =
      scrollContainerRef.current ?? contentRef.current?.closest(".ai-sidebar-messages");
    if (!(container instanceof HTMLElement)) return;

    let scrollAtBottomRafId: number | null = null;
    const handleScroll = () => {
      if (isHistoryCommittingRef.current) {
        syncHistoryPresentation();
        return;
      }
      if (isRestoringLoadedSessionBottomRef.current) return;
      if (isRestoringHistoryRef.current) return;
      if (isLoadingEarlier && historyLoadRafRef.current === null) {
        historyLoadRafRef.current = window.requestAnimationFrame(() => {
          historyLoadRafRef.current = null;
          captureHistoryAnchor();
        });
      }
      if (onLoadEarlier && messagesHasMore) {
        const currentScrollTop = container.scrollTop;
        if (currentScrollTop > 200) historyTopArmedRef.current = true;
        if (currentScrollTop <= 200 && historyTopArmedRef.current) handleLoadEarlier();
      }
      if (!shouldFollowBottomRef.current && !isAtBottomRef.current) return;
      if (scrollAtBottomRafId === null) {
        scrollAtBottomRafId = window.requestAnimationFrame(() => {
          scrollAtBottomRafId = null;
          if (!shouldFollowBottomRef.current && !isAtBottomRef.current) return;
          const nextViewport = {
            scrollHeight: container.scrollHeight,
            scrollTop: container.scrollTop,
            clientHeight: container.clientHeight,
          };
          const atBottom = shouldFollowBottomRef.current && shouldFollowBottom(nextViewport);
          if (isAtBottomRef.current !== atBottom) {
            isAtBottomRef.current = atBottom;
            onAtBottomChange?.(atBottom);
          }
        });
      }
    };

    const handleHistoryIntent = (event: WheelEvent | TouchEvent) => {
      if (isHistoryCommittingRef.current) {
        event.preventDefault();
        return;
      }
      cancelFollowBottom();
      historyTopArmedRef.current = true;
      if (container.scrollTop <= 200) handleLoadEarlier();
    };
    const handleScrollbarPointerDown = (event: PointerEvent) => {
      if (
        event.button !== 0 ||
        event.target !== container ||
        container.scrollHeight <= container.clientHeight
      )
        return;
      const rect = container.getBoundingClientRect();
      const contentLeft = rect.left + container.clientLeft;
      const contentRight = contentLeft + container.clientWidth;
      // Overlay scrollbars have no measurable gutter and occupy the viewport edge instead.
      const overlayWidth =
        container.offsetWidth === container.clientWidth ? OVERLAY_SCROLLBAR_HIT_AREA_PX : 0;
      const isRtl = window.getComputedStyle(container).direction === "rtl";
      if (
        event.clientX < contentLeft + (isRtl ? overlayWidth : 0) ||
        event.clientX >= contentRight - (isRtl ? 0 : overlayWidth)
      )
        cancelFollowBottom();
    };
    const handleScrollKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (
        event.defaultPrevented ||
        !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key) ||
        target?.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
        ) ||
        (event.key === " " && target?.closest('button, summary, [role="button"]'))
      )
        return;
      if (isHistoryCommittingRef.current) {
        event.preventDefault();
        return;
      }
      cancelFollowBottom();
    };

    const syncFrameMetrics = () => {
      if (isRestoringHistoryRef.current || isLoadingEarlier) return;
      const nextFrame = {
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
      };
      const previousFrame = resizeFrameRef.current;
      resizeFrameRef.current = nextFrame;
      if (isRestoringLoadedSessionBottomRef.current) {
        scheduleLoadedSessionBottomRestore();
        return;
      }
      const atBottom =
        shouldFollowBottomRef.current &&
        shouldFollowBottom({
          scrollHeight: container.scrollHeight,
          scrollTop: container.scrollTop,
          clientHeight: container.clientHeight,
        });
      if (isAtBottomRef.current !== atBottom) {
        isAtBottomRef.current = atBottom;
        onAtBottomChange?.(atBottom);
      }
      // A tool can keep expanding after the agent has stopped running.
      if (shouldAutoScrollOnFrameChange(previousFrame, nextFrame, shouldFollowBottomRef.current)) {
        scheduleFollowBottomScroll();
      }
    };

    // Initial load restores the bottom; only user scrolls trigger history loading.
    syncFrameMetrics();

    const resizeObserver = new ResizeObserver(() => {
      syncFrameMetrics();
    });
    resizeObserver.observe(container);
    if (contentRef.current) {
      resizeObserver.observe(contentRef.current);
    }

    container.addEventListener("scroll", handleScroll, { passive: true });
    container.addEventListener("wheel", handleHistoryIntent, { passive: false });
    container.addEventListener("touchmove", handleHistoryIntent, { passive: false });
    container.addEventListener("pointerdown", handleScrollbarPointerDown);
    container.addEventListener("keydown", handleScrollKeyDown);
    return () => {
      if (scrollAtBottomRafId !== null) {
        window.cancelAnimationFrame(scrollAtBottomRafId);
        scrollAtBottomRafId = null;
      }
      if (restoreScrollRafRef.current !== null) {
        window.cancelAnimationFrame(restoreScrollRafRef.current);
        restoreScrollRafRef.current = null;
      }
      resizeObserver.disconnect();
      container.removeEventListener("scroll", handleScroll);
      container.removeEventListener("wheel", handleHistoryIntent);
      container.removeEventListener("touchmove", handleHistoryIntent);
      container.removeEventListener("pointerdown", handleScrollbarPointerDown);
      container.removeEventListener("keydown", handleScrollKeyDown);
    };
  }, [
    isRunning,
    onAtBottomChange,
    scheduleLoadedSessionBottomRestore,
    syncHistoryPresentation,
    scheduleFollowBottomScroll,
    captureHistoryAnchor,
    handleLoadEarlier,
    isLoadingEarlier,
    messagesHasMore,
    onLoadEarlier,
    cancelFollowBottom,
  ]);

  useEffect(() => {
    if (!isRunning) return;
    scheduleFollowBottomScroll();
  }, [currentStage, isRunning, scheduleFollowBottomScroll, streamFollowSignal]);

  useEffect(() => {
    onAtBottomChange?.(isAtBottomRef.current);
  }, [onAtBottomChange]);

  useEffect(() => {
    if (!scrollToBottomFnRef) return;
    scrollToBottomFnRef.current = () => {
      if (isHistoryCommittingRef.current) return;
      const container = getScrollContainer();
      if (!(container instanceof HTMLElement)) return;
      cancelHistoryRestore();
      shouldFollowBottomRef.current = true;
      scrollContainerToBottom(container);
      if (!isAtBottomRef.current) {
        isAtBottomRef.current = true;
        onAtBottomChange?.(true);
      }
    };
    return () => {
      scrollToBottomFnRef.current = null;
    };
  }, [
    scrollToBottomFnRef,
    getScrollContainer,
    scrollContainerToBottom,
    onAtBottomChange,
    cancelHistoryRestore,
  ]);

  useEffect(
    () => () => {
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
      if (restoreScrollRafRef.current !== null) {
        window.cancelAnimationFrame(restoreScrollRafRef.current);
      }
      if (streamingScrollRafRef.current !== null) {
        window.cancelAnimationFrame(streamingScrollRafRef.current);
      }
      if (historyRestoreRafRef.current !== null)
        window.cancelAnimationFrame(historyRestoreRafRef.current);
      if (historyLoadRafRef.current !== null)
        window.cancelAnimationFrame(historyLoadRafRef.current);
      isRestoringLoadedSessionBottomRef.current = false;
    },
    [],
  );

  const displayMessages = useMemo(() => normalizeDisplayMessages(messages), [messages]);
  const closeOpenNodeAt = useMemo(() => {
    if (isRunning) return undefined;
    return displayMessages.reduce<number | undefined>(
      (latest, message) =>
        typeof latest === "number" ? Math.max(latest, message.timestamp) : message.timestamp,
      undefined,
    );
  }, [displayMessages, isRunning]);
  const [blockState, setBlockState] = useState(() => ({
    messages: displayMessages,
    closeOpenNodeAt,
    blocks: buildAgentMessageBlocks(displayMessages, { closeOpenNodeAt }),
  }));
  let messageBlocks = blockState.blocks;
  if (blockState.messages !== displayMessages || blockState.closeOpenNodeAt !== closeOpenNodeAt) {
    messageBlocks = buildAgentMessageBlocks(displayMessages, {
      closeOpenNodeAt,
      previousBlocks: blockState.blocks,
    });
    setBlockState({ messages: displayMessages, closeOpenNodeAt, blocks: messageBlocks });
  }
  const nodeVisibleMessageBlocks = useMemo(
    () => getVisibleAgentMessageBlocks(messageBlocks, collapsedNodeIds),
    [collapsedNodeIds, messageBlocks],
  );
  const roundProcesses = useMemo(
    () =>
      buildAgentRoundProcesses(
        messageBlocks,
        nodeVisibleMessageBlocks,
        isRunning || status === "waiting_answer" || status === "waiting_approval",
        status,
      ),
    [messageBlocks, nodeVisibleMessageBlocks, isRunning, status],
  );
  const displayItemsByBlock = useMemo(
    () => buildAgentDisplayItemsByBlock(nodeVisibleMessageBlocks, roundProcesses),
    [nodeVisibleMessageBlocks, roundProcesses],
  );
  const visibleMessageBlocks = useMemo(
    () => buildAgentRoundDisplayBlocks(nodeVisibleMessageBlocks, roundProcesses),
    [nodeVisibleMessageBlocks, roundProcesses],
  );
  visibleBlocksRef.current = visibleMessageBlocks;
  const layoutKey = `${scrollToBottomKey ?? ""}:${visibleMessageBlocks.length > 0}`;
  useLayoutEffect(() => {
    if (lastLoadScrollKeyRef.current !== layoutKey) {
      lastLoadScrollKeyRef.current = layoutKey;
      pendingLoadedSessionRestoreKeyRef.current = layoutKey;
      isRestoringLoadedSessionBottomRef.current = true;
      shouldFollowBottomRef.current = true;
    }
    if (visibleMessageBlocks.length === 0) {
      isRestoringLoadedSessionBottomRef.current = false;
      pendingLoadedSessionRestoreKeyRef.current = null;
      return;
    }
    scheduleLoadedSessionBottomRestore();
  }, [layoutKey, scheduleLoadedSessionBottomRestore, visibleMessageBlocks]);
  const [historyPosition, setHistoryPosition] = useState({
    blocks: visibleMessageBlocks,
    messages,
    generation: historyGeneration,
    firstItemIndex: INITIAL_FIRST_ITEM_INDEX,
  });
  let firstItemIndex = historyPosition.firstItemIndex;
  if (
    historyPosition.blocks !== visibleMessageBlocks ||
    historyPosition.generation !== historyGeneration
  ) {
    const isPrepend =
      historyPosition.messages[0]?.id !== messages[0]?.id &&
      messages.some((message) => message.id === historyPosition.messages[0]?.id);
    firstItemIndex -=
      historyPosition.generation === historyGeneration && isPrepend
        ? getPrependedBlockCount(historyPosition.blocks, visibleMessageBlocks)
        : 0;
    setHistoryPosition({
      blocks: visibleMessageBlocks,
      messages,
      generation: historyGeneration,
      firstItemIndex,
    });
  }

  const hasPendingHistoryPrepend = Boolean(
    historyAnchorRef.current &&
    historyAnchorRef.current.generation === historyGeneration &&
    historyAnchorRef.current.messages[0]?.id !== messages[0]?.id &&
    !isRollbacking &&
    !hasEarlierError,
  );
  const showHistoryLoading = isLoadingEarlier || isRestoringHistory || hasPendingHistoryPrepend;
  const isHistoryCommitting = isRestoringHistory || hasPendingHistoryPrepend;
  useLayoutEffect(() => {
    isHistoryCommittingRef.current = isHistoryCommitting;
    if (scrollParent) {
      if (isHistoryCommitting) scrollParent.setAttribute("data-history-committing", "true");
      else scrollParent.removeAttribute("data-history-committing");
    }
    if (isHistoryCommitting) syncHistoryPresentation();
    else clearHistoryPresentation();
    return () => {
      if (scrollParent) scrollParent.removeAttribute("data-history-committing");
      clearHistoryPresentation();
      isHistoryCommittingRef.current = false;
    };
  }, [clearHistoryPresentation, isHistoryCommitting, scrollParent, syncHistoryPresentation]);

  useLayoutEffect(() => {
    const anchor = historyAnchorRef.current;
    if (!anchor) return;
    if (anchor.generation !== historyGeneration || isRollbacking || hasEarlierError) {
      historyAnchorRef.current = null;
      isRestoringHistoryRef.current = false;
      setIsRestoringHistory(false);
      if (historyRestoreRafRef.current !== null)
        window.cancelAnimationFrame(historyRestoreRafRef.current);
      historyRestoreRafRef.current = null;
      return;
    }
    if (isLoadingEarlier) {
      captureHistoryAnchor();
      return;
    }
    if (anchor.messages === messages) return;
    // Streaming append is not a history prepend.
    if (anchor.messages[0]?.id === messages[0]?.id) {
      historyAnchorRef.current = null;
      setIsRestoringHistory(false);
      return;
    }
    let blockIndex = visibleMessageBlocks.findIndex((block) =>
      block.messages.some((message) => message.id === anchor.id),
    );
    if (blockIndex < 0) {
      // A repeated node header can disappear when the boundary node is merged.
      const fallback = anchor.fallbacks.find((item) =>
        visibleMessageBlocks.some((block) =>
          block.messages.some((message) => message.id === item.id),
        ),
      );
      if (fallback) {
        anchor.id = fallback.id;
        anchor.top = fallback.top;
        anchor.element = fallback.element;
        blockIndex = visibleMessageBlocks.findIndex((block) =>
          block.messages.some((message) => message.id === anchor.id),
        );
      }
    }
    if (blockIndex < 0) {
      historyAnchorRef.current = null;
      setIsRestoringHistory(false);
      return;
    }
    const previousBlock = anchor.blocks.find((block) =>
      block.messages.some((message) => message.id === anchor.id),
    );
    const isBoundaryExpanded =
      previousBlock !== undefined &&
      previousBlock.messages[0]?.id !== visibleMessageBlocks[blockIndex].messages[0]?.id;
    const prependedBlockCount = getPrependedBlockCount(anchor.blocks, visibleMessageBlocks);
    const requiredBlocks = visibleMessageBlocks.filter(
      (_block, index) =>
        index < prependedBlockCount || (isBoundaryExpanded && index === blockIndex),
    );
    isRestoringHistoryRef.current = true;
    setIsRestoringHistory(true);
    shouldFollowBottomRef.current = false;
    let attempts = 0;
    let stableFrames = 0;
    let isAnchorMissing = false;
    let isAnchorScrollPending = false;
    let previousScrollHeight = -1;
    let isFinished = false;
    const restore = (isResizeNotification = false) => {
      if (isFinished) return;
      if (historyRestoreRafRef.current !== null)
        window.cancelAnimationFrame(historyRestoreRafRef.current);
      historyRestoreRafRef.current = null;
      const container = scrollContainerRef.current;
      if (!container || historyAnchorRef.current !== anchor) {
        isFinished = true;
        resizeObserver.disconnect();
        return;
      }
      if (!isResizeNotification) attempts += 1;
      const hasMeasuredNewBlocks = requiredBlocks.every(
        (block) => measuredHistoryBlocksRef.current.get(block.id) === block.messages.length,
      );
      const elements = contentRef.current?.querySelectorAll<HTMLElement>(
        "[data-scroll-message-ids]",
      );
      const element = Array.from(elements ?? []).findLast(
        (item) =>
          !item.closest('[aria-hidden="true"], [inert]') &&
          (JSON.parse(item.dataset.scrollMessageIds ?? "[]") as string[]).includes(anchor.id),
      );
      if (element) {
        anchor.element = element;
        syncHistoryPresentation();
      }
      if (!hasMeasuredNewBlocks || prependOffsetRef.current !== 0 || isAnchorScrollPending) {
        stableFrames = 0;
      } else if (
        element &&
        element.getBoundingClientRect().height > 0 &&
        window.getComputedStyle(element).visibility === "visible"
      ) {
        isAnchorMissing = false;
        const targetTop = anchor.viewportTop + anchor.top - container.getBoundingClientRect().top;
        const delta =
          element.getBoundingClientRect().top -
          historyPresentationShiftRef.current -
          container.getBoundingClientRect().top -
          targetTop;
        // The list's temporary prepend deviation has already been cleared at this point.
        if (Math.abs(delta) > 1) {
          const blockElement = element.closest<HTMLElement>("[data-message-block-index]");
          if (blockElement) {
            const offset =
              element.getBoundingClientRect().top -
              blockElement.getBoundingClientRect().top -
              targetTop;
            isAnchorScrollPending = true;
            virtuosoRef.current?.scrollIntoView({
              index: blockIndex,
              calculateViewLocation: () => ({ index: blockIndex, align: "start", offset }),
              done: () => {
                isAnchorScrollPending = false;
                if (isFinished || historyAnchorRef.current !== anchor || !element.isConnected)
                  return;
                container.scrollTop +=
                  element.getBoundingClientRect().top -
                  historyPresentationShiftRef.current -
                  anchor.viewportTop -
                  anchor.top;
                syncHistoryPresentation();
              },
            });
          }
          stableFrames = 0;
        } else if (container.scrollHeight === previousScrollHeight) {
          if (!isResizeNotification) stableFrames += 1;
        } else stableFrames = 0;
      } else {
        stableFrames = 0;
        if (isBoundaryExpanded && !element && !isAnchorMissing) {
          isAnchorMissing = true;
          virtuosoRef.current?.scrollToIndex({
            index: blockIndex,
            align: "start",
            offset: -(anchor.viewportTop + anchor.top - container.getBoundingClientRect().top),
          });
        }
      }
      previousScrollHeight = container.scrollHeight;
      if (stableFrames >= 6 || attempts >= MAX_BOTTOM_RESTORE_ATTEMPTS) {
        if (attempts >= MAX_BOTTOM_RESTORE_ATTEMPTS)
          toast.error(t("assistant.loadEarlierMessagesFailed"));
        isFinished = true;
        resizeObserver.disconnect();
        historyResizeObserverRef.current = null;
        clearHistoryPresentation();
        historyAnchorRef.current = null;
        isRestoringHistoryRef.current = false;
        setIsRestoringHistory(false);
        return;
      }
      historyRestoreRafRef.current = window.requestAnimationFrame(() => restore());
    };
    const resizeObserver = new ResizeObserver(() => restore(true));
    historyResizeObserverRef.current = resizeObserver;
    if (contentRef.current) resizeObserver.observe(contentRef.current);
    historyRestoreRafRef.current = window.requestAnimationFrame(() => restore());
    return () => {
      isFinished = true;
      resizeObserver.disconnect();
      historyResizeObserverRef.current = null;
      if (historyRestoreRafRef.current !== null)
        window.cancelAnimationFrame(historyRestoreRafRef.current);
      historyRestoreRafRef.current = null;
      isRestoringHistoryRef.current = false;
    };
  }, [
    captureHistoryAnchor,
    clearHistoryPresentation,
    firstItemIndex,
    hasEarlierError,
    historyGeneration,
    isLoadingEarlier,
    isRollbacking,
    messages,
    syncHistoryPresentation,
    t,
    visibleMessageBlocks,
  ]);

  useLayoutEffect(
    () => () => {
      if (historyLoadRafRef.current !== null)
        window.cancelAnimationFrame(historyLoadRafRef.current);
      historyLoadRafRef.current = null;
    },
    [historyGeneration, isRollbacking],
  );
  const navigationItems = useMemo(
    () => buildAgentMessageNavigationItems(messageBlocks, visibleMessageBlocks),
    [messageBlocks, visibleMessageBlocks],
  );
  const navigationBlockIndices = useMemo(
    () => navigationItems.map((item) => item.blockIndex),
    [navigationItems],
  );
  const changeSummaryByAnchorId = useMemo(
    () => buildAgentRoundChangeSummaries(messageBlocks, visibleMessageBlocks, changes, isRunning),
    [changes, isRunning, messageBlocks, visibleMessageBlocks],
  );
  const toolbarTargets = useMemo(
    () => getAgentRoundToolbarTargets(messageBlocks, visibleMessageBlocks, isRunning),
    [messageBlocks, visibleMessageBlocks, isRunning],
  );
  const toolbarTargetByAnchorId = useMemo(
    () => new Map(toolbarTargets.map((target) => [target.anchorBlockId, target])),
    [toolbarTargets],
  );

  useEffect(() => {
    activeNavigationStore.clamp(navigationItems.length);
  }, [activeNavigationStore, navigationItems.length]);

  const syncActiveNavigationItemRef = useRef<() => void>(() => {});
  const hasVisibleMessageBlocks = visibleMessageBlocks.length > 0;
  useEffect(() => {
    const container = getScrollContainer();
    const rootContent = contentRef.current;
    if (!(container instanceof HTMLElement) || !rootContent) return;
    if (!hasVisibleMessageBlocks || navigationBlockIndices.length === 0) return;

    const intersectingIndices = new Map<Element, number>();
    const syncActiveNavigationItem = () => {
      if (isHistoryCommittingRef.current || intersectingIndices.size === 0) return;
      let firstVisibleBlockIndex = Infinity;
      for (const blockIndex of intersectingIndices.values()) {
        if (blockIndex < firstVisibleBlockIndex) firstVisibleBlockIndex = blockIndex;
      }
      if (!Number.isFinite(firstVisibleBlockIndex)) return;
      activeNavigationStore.setIndex(
        getActiveMessageNavigationIndex(navigationBlockIndices, firstVisibleBlockIndex),
      );
    };
    syncActiveNavigationItemRef.current = syncActiveNavigationItem;

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const blockIndex = Number(target.dataset.messageBlockIndex);
          if (entry.isIntersecting && Number.isInteger(blockIndex)) {
            intersectingIndices.set(target, blockIndex);
          } else {
            intersectingIndices.delete(target);
          }
        }
        syncActiveNavigationItem();
      },
      {
        root: container,
        rootMargin: "-12px 0px 0px 0px",
        threshold: 0,
      },
    );

    const resolveBlockElement = (node: Node): HTMLElement | null => {
      if (!(node instanceof HTMLElement)) return null;
      if (node.dataset.messageBlockIndex !== undefined) return node;
      if (
        node.firstElementChild instanceof HTMLElement &&
        node.firstElementChild.dataset.messageBlockIndex !== undefined
      ) {
        return node.firstElementChild;
      }
      return node.querySelector<HTMLElement>("[data-message-block-index]");
    };

    const observedElements = new Set<HTMLElement>();
    const observeBlock = (node: Node) => {
      const target = resolveBlockElement(node);
      if (!target || observedElements.has(target)) return;
      observedElements.add(target);
      intersectionObserver.observe(target);
    };
    const unobserveBlock = (node: Node) => {
      const target = resolveBlockElement(node);
      if (!target) return;
      observedElements.delete(target);
      intersectingIndices.delete(target);
      intersectionObserver.unobserve(target);
    };

    const listElement = rootContent.querySelector<HTMLElement>(".agent-message-virtual-list");
    const observedListTarget = listElement ?? rootContent;
    if (listElement) {
      for (const child of listElement.children) observeBlock(child);
    } else {
      for (const el of rootContent.querySelectorAll<HTMLElement>("[data-message-block-index]")) {
        observeBlock(el);
      }
    }

    const mutationObserver = new MutationObserver((mutations) => {
      let removed = false;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) observeBlock(node);
        for (const node of mutation.removedNodes) {
          unobserveBlock(node);
          removed = true;
        }
      }
      if (removed) syncActiveNavigationItem();
    });
    mutationObserver.observe(observedListTarget, { childList: true });

    return () => {
      syncActiveNavigationItemRef.current = () => {};
      mutationObserver.disconnect();
      intersectionObserver.disconnect();
    };
  }, [
    activeNavigationStore,
    getScrollContainer,
    hasVisibleMessageBlocks,
    layoutKey,
    navigationBlockIndices,
    scrollParent,
  ]);

  useEffect(() => {
    if (!isHistoryCommitting) {
      syncActiveNavigationItemRef.current();
    }
  }, [isHistoryCommitting]);

  const toggleNodeCollapsed = useCallback((nodeId: string) => {
    setCollapsedNodeIds((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const navigateToMessage = useCallback(
    (blockIndex: number) => {
      if (isHistoryCommittingRef.current) return;
      cancelFollowBottom();
      cancelHistoryRestore();
      virtuosoRef.current?.scrollToIndex({
        index: blockIndex,
        align: "start",
        behavior: "smooth",
      });
    },
    [cancelFollowBottom, cancelHistoryRestore],
  );

  const copyText = useCallback(
    async (content: string, emptyMessage: string, actionId: string) => {
      const text = content.trim();
      if (!text) {
        toast.error(emptyMessage);
        return;
      }
      try {
        await navigator.clipboard.writeText(text);
        setCopiedActionId(actionId);
        if (copyFeedbackTimerRef.current !== null) {
          window.clearTimeout(copyFeedbackTimerRef.current);
        }
        copyFeedbackTimerRef.current = window.setTimeout(() => {
          setCopiedActionId(null);
          copyFeedbackTimerRef.current = null;
        }, COPY_FEEDBACK_MS);
        toast.success(t("common.copied"));
      } catch {
        toast.error(t("assistant.copyFailed"));
      }
    },
    [t],
  );

  useEffect(() => {
    rollbackPreviewRequestRef.current += 1;
    setPendingRollback(null);
    setCheckingRollbackMessageId(null);
  }, [historyGeneration]);

  const handleRequestRollback = useCallback(
    async (message: AgentMessageType) => {
      if (isCheckingRollback || isRollbacking || isRunning) return;
      if (!settings?.humanAiCollaboration || !onPreviewRollback) {
        setPendingRollback({ message, requiresCollaborationChoice: false });
        return;
      }
      const requestId = rollbackPreviewRequestRef.current + 1;
      rollbackPreviewRequestRef.current = requestId;
      setCheckingRollbackMessageId(message.id);
      try {
        const requiresChoice = await onPreviewRollback(message.id);
        if (rollbackPreviewRequestRef.current !== requestId) return;
        setPendingRollback({ message, requiresCollaborationChoice: requiresChoice });
      } catch {
        if (rollbackPreviewRequestRef.current !== requestId) return;
        setPendingRollback({ message, requiresCollaborationChoice: true });
      } finally {
        if (rollbackPreviewRequestRef.current === requestId) {
          setCheckingRollbackMessageId(null);
        }
      }
    },
    [
      isCheckingRollback,
      isRollbacking,
      isRunning,
      onPreviewRollback,
      settings?.humanAiCollaboration,
    ],
  );

  const confirmRollback = useCallback(async () => {
    const current = pendingRollback;
    setPendingRollback(null);
    if (!current) return;
    const mode = settings?.humanAiCollaboration ? "separate" : "full";
    const result = await onRollback(current.message.id, mode);
    if (result === null && settings?.humanAiCollaboration && onPreviewRollback) {
      const requestId = rollbackPreviewRequestRef.current + 1;
      rollbackPreviewRequestRef.current = requestId;
      try {
        const requiresChoice = await onPreviewRollback(current.message.id);
        if (rollbackPreviewRequestRef.current === requestId && requiresChoice) {
          setPendingRollback({
            message: current.message,
            requiresCollaborationChoice: true,
          });
        }
      } catch {
        // Ignore preview refresh errors after rollback failure.
      }
    }
  }, [onPreviewRollback, onRollback, pendingRollback, settings?.humanAiCollaboration]);

  const handleCollaborativeRollback = async (mode: "separate" | "full") => {
    if (!pendingRollback) return;
    setRollingBackMode(mode);
    try {
      const result = await onRollback(pendingRollback.message.id, mode);
      if (result !== null) setPendingRollback(null);
    } finally {
      setRollingBackMode(null);
    }
  };

  const handleOpenForkDialog = useCallback(
    (target: AgentRoundToolbarTarget) => {
      setForkTitle(buildDefaultForkTitle(currentTaskTitle));
      setPendingForkTarget(target);
    },
    [currentTaskTitle],
  );

  const confirmFork = useCallback(async () => {
    const sourceRevisionId = pendingForkTarget?.sourceRevisionId;
    const trimmedTitle = forkTitle.trim();
    if (!sourceRevisionId || !onFork || !trimmedTitle || isForking) return;
    setIsForking(true);
    try {
      const created = await onFork(sourceRevisionId, trimmedTitle);
      if (created !== false) {
        setPendingForkTarget(null);
      }
    } finally {
      setIsForking(false);
    }
  }, [forkTitle, isForking, onFork, pendingForkTarget]);

  const renderAgentRoundToolbar = (target: AgentRoundToolbarTarget) => {
    const actionId = `copy:${target.id}`;
    const isCopied = copiedActionId === actionId;
    const canFork = Boolean(
      target.sourceRevisionId && onFork && !isRollbacking && !isRunning && !isForking,
    );
    return (
      <AgentRoundToolbar
        key={target.id}
        target={target}
        isCopied={isCopied}
        canFork={canFork}
        copyTooltip={isCopied ? t("common.copied") : t("assistant.copyLatestReply")}
        copyAriaLabel={isCopied ? t("assistant.latestReplyCopied") : t("assistant.copyLatestReply")}
        forkLabel={t("assistant.forkTask")}
        onCopy={() => copyText(target.copyContent, t("assistant.noAssistantReplyToCopy"), actionId)}
        onFork={() => handleOpenForkDialog(target)}
      />
    );
  };

  const renderBlock = (
    block: AgentMessageBlock,
    blockIndex: number,
    isRoundMember = false,
    excludedMessageId?: string,
    isParentProcessCollapsed = false,
  ): ReactNode => {
    const toolbarTarget = isRoundMember ? undefined : toolbarTargetByAnchorId.get(block.id);
    const changeSummary = isRoundMember ? undefined : changeSummaryByAnchorId.get(block.id);
    const process = block.agentRoundId ? roundProcesses.get(block.agentRoundId) : undefined;
    const isProcessCollapsed = isRoundMember ? isParentProcessCollapsed : false;
    const displayItemPlacements = displayItemsByBlock.get(block.id);
    const hasRenderableDisplayItems =
      displayItemPlacements?.some(({ item }) => {
        if (!excludedMessageId) return true;
        return item.type === "process"
          ? !item.messages.some((message) => message.id === excludedMessageId)
          : item.message.id !== excludedMessageId;
      }) ?? !block.agentRoundId;
    if (
      block.type === "agent" &&
      !block.roundContent &&
      block.agentRoundId &&
      !hasRenderableDisplayItems &&
      !toolbarTarget &&
      !changeSummary
    )
      return null;
    if (block.type === "node") {
      const message = block.messages[0];
      if (!message || message.type !== "node_start") return null;
      const nodeId = block.nodeId ?? message.id;
      const isCollapsed = collapsedNodeIds.has(nodeId);
      return (
        <Box
          className="agent-message-block-stack"
          data-block-type="node"
          data-message-block-index={blockIndex}
          data-message-block-id={block.id}
          data-message-block-message-count={block.messages.length}
          data-scroll-message-ids={JSON.stringify([message.id])}
        >
          <Box
            className="agent-message-block"
            data-block-type="node"
          >
            <AgentMessageRenderer
              message={message}
              nodeStartedAt={block.nodeStartedAt}
              nodeEndedAt={block.nodeEndedAt}
              nodeElapsedBaseMs={block.nodeElapsedBaseMs}
              isNodeCollapsed={isCollapsed}
              onToggleNode={() => toggleNodeCollapsed(nodeId)}
              onOpenMentionChapter={onOpenMentionChapter}
            />
          </Box>
          {changeSummary ? (
            <AgentChangeSummaryCard
              summary={changeSummary}
              onOpenChanges={
                onOpenChanges
                  ? () =>
                      onOpenChanges(
                        changeSummary,
                        changeSummary.items.find((item) => item.revisionId)?.revisionId,
                      )
                  : undefined
              }
            />
          ) : null}
          {toolbarTarget ? renderAgentRoundToolbar(toolbarTarget) : null}
        </Box>
      );
    }

    if (block.type === "user") {
      const message = block.messages[0];
      if (!message || message.type !== "user_request") return null;
      const canShowRollback = isRollbackableUserMessage(message) && !isRollbacking && !isRunning;
      const isCheckingThisRollback = checkingRollbackMessageId === message.id;
      const copyActionId = `copy:${block.id}`;
      const isCopied = copiedActionId === copyActionId;
      return (
        <Box
          className="agent-message-block"
          data-block-type="user"
          data-message-block-index={blockIndex}
          data-message-block-id={block.id}
          data-message-block-message-count={block.messages.length}
          data-scroll-message-ids={JSON.stringify([message.id])}
        >
          <AgentMessageRenderer
            message={message}
            onOpenMentionChapter={onOpenMentionChapter}
          />
          <AgentUserToolbar
            timestamp={message.timestamp}
            isCopied={isCopied}
            canShowRollback={canShowRollback}
            isCheckingRollback={isCheckingRollback}
            isCheckingThisRollback={isCheckingThisRollback}
            copyTooltip={isCopied ? t("common.copied") : t("common.copy")}
            copyAriaLabel={
              isCopied ? t("assistant.userMessageCopied") : t("assistant.copyUserMessage")
            }
            rollbackLabel={t("assistant.rollbackToHere")}
            onCopy={() =>
              copyText(message.content ?? "", t("assistant.noUserMessageToCopy"), copyActionId)
            }
            onRollback={() => void handleRequestRollback(message)}
          />
        </Box>
      );
    }

    return (
      <Box
        className="agent-message-block-stack"
        data-block-type="agent"
        data-message-block-index={blockIndex}
        data-message-block-id={block.id}
        data-message-block-message-count={block.messages.length}
      >
        <Box
          className={
            block.roundContent
              ? "agent-message-block agent-turn-message-block"
              : "agent-message-block"
          }
          data-block-type="agent"
        >
          {block.roundContent && process ? (
            <>
              <AgentTurnProcessCard
                process={process}
                processDisclosureStore={processDisclosureStore}
                roundBlocks={block.roundContent.blocks}
                blockIndex={blockIndex}
                finalMessageId={block.roundContent.finalMessage?.id}
                renderRoundMember={(member, memberBlockIndex, memberCollapsed, excludedId) =>
                  renderBlock(member, memberBlockIndex, true, excludedId, memberCollapsed)
                }
              />
              {block.roundContent.finalMessage ? (
                <Box data-scroll-message-ids={JSON.stringify([block.roundContent.finalMessage.id])}>
                  <AgentMessageRenderer
                    message={block.roundContent.finalMessage}
                    onOpenMentionChapter={onOpenMentionChapter}
                  />
                </Box>
              ) : null}
            </>
          ) : (
            <AgentBlockContent
              messages={block.messages}
              displayItemPlacements={displayItemPlacements}
              excludedMessageId={excludedMessageId}
              isProcessCollapsed={isProcessCollapsed}
              isProcessDetailed={processDisplayMode === "detailed" && Boolean(process?.isActive)}
              isProcessActive={Boolean(process?.isActive)}
              onOpenMentionChapter={onOpenMentionChapter}
              onAbortRetry={onAbortRetry}
            />
          )}
        </Box>
        {changeSummary ? (
          <AgentChangeSummaryCard
            summary={changeSummary}
            onOpenChanges={
              onOpenChanges
                ? () =>
                    onOpenChanges(
                      changeSummary,
                      changeSummary.items.find((item) => item.revisionId)?.revisionId,
                    )
                : undefined
            }
          />
        ) : null}
        {toolbarTarget ? renderAgentRoundToolbar(toolbarTarget) : null}
      </Box>
    );
  };

  useLayoutEffect(() => {
    const container = contentRef.current?.closest(".ai-sidebar-messages");
    if (!(container instanceof HTMLElement)) return;
    scrollContainerRef.current = container;
    setScrollParent(container);
    if (isRestoringLoadedSessionBottomRef.current) {
      scheduleLoadedSessionBottomRestore();
    }
  }, [scheduleLoadedSessionBottomRestore]);

  const heightEstimates = useMemo(
    () =>
      visibleMessageBlocks.map((block) =>
        estimateAgentBlockHeight(
          block,
          changeSummaryByAnchorId.has(block.id),
          Boolean(
            block.agentRoundId &&
            processDisclosureStore.isExpanded(roundProcesses.get(block.agentRoundId)?.id ?? ""),
          ),
        ),
      ),
    [changeSummaryByAnchorId, visibleMessageBlocks, processDisclosureStore, roundProcesses],
  );
  const prependViewportBuffer =
    hasPendingHistoryPrepend && historyAnchorRef.current
      ? heightEstimates
          .slice(
            0,
            Math.max(
              0,
              getPrependedBlockCount(historyAnchorRef.current.blocks, visibleMessageBlocks),
            ),
          )
          .reduce((height, estimate) => height + estimate, 600)
      : 600;

  const footerContext = useMemo<AgentMessagesFooterContext>(
    () => ({
      statusMessage,
      showStatus:
        (status === "running" || status === "waiting_answer" || status === "waiting_approval") &&
        Boolean(statusMessage),
      hasMessages: visibleMessageBlocks.length > 0,
      roundStartedAt,
      bottomRef,
      scrollParent,
      onLoadingChange,
      showHistoryLoading,
      hasEarlierError,
      isRollbacking,
      onLoadEarlier: handleLoadEarlier,
      prependOffsetRef,
      onHistoryViewportShow: handleHistoryViewportShow,
      historyStatusHost,
      onHistoryListLayout: syncHistoryPresentation,
    }),
    [
      handleHistoryViewportShow,
      handleLoadEarlier,
      hasEarlierError,
      visibleMessageBlocks.length,
      isRollbacking,
      historyStatusHost,
      onLoadingChange,
      roundStartedAt,
      scrollParent,
      showHistoryLoading,
      syncHistoryPresentation,
      status,
      statusMessage,
    ],
  );

  const virtuosoIncreaseViewportBy = useMemo(
    () => ({
      top: isHistoryCommitting ? prependViewportBuffer : 600,
      bottom: prependViewportBuffer,
    }),
    [isHistoryCommitting, prependViewportBuffer],
  );
  const virtuosoComponents = useMemo(
    () => ({
      List: AgentMessagesList,
      Footer: AgentMessagesFooter,
    }),
    [],
  );

  const renderTopLevelBlock = useCallback(
    (block: AgentMessageBlock, blockIndex: number) => renderBlock(block, blockIndex),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recreated only when AgentMessages commits
    [
      changeSummaryByAnchorId,
      checkingRollbackMessageId,
      collapsedNodeIds,
      copiedActionId,
      copyText,
      displayItemsByBlock,
      handleOpenForkDialog,
      handleRequestRollback,
      isForking,
      isRollbacking,
      isRunning,
      onAbortRetry,
      onFork,
      onOpenChanges,
      onOpenMentionChapter,
      processDisplayMode,
      roundProcesses,
      t,
      toggleNodeCollapsed,
      toolbarTargetByAnchorId,
    ],
  );
  const virtuosoComputeItemKey = useCallback(
    (_index: number, block: AgentMessageBlock) => block.id,
    [],
  );
  const virtuosoItemContent = useCallback(
    (index: number, block: AgentMessageBlock) => (
      <AgentVirtuosoRow
        block={block}
        blockIndex={index - firstItemIndex}
        renderRow={renderTopLevelBlock}
      />
    ),
    [firstItemIndex, renderTopLevelBlock],
  );

  return (
    <Box
      className="agent-messages-root"
      data-rollbacking={isRollbacking ? "true" : undefined}
      data-history-committing={isHistoryCommitting ? "true" : undefined}
      aria-busy={isHistoryCommitting}
    >
      <AgentMessagesHistoryStatus context={footerContext} />
      <AgentNavigationSection
        items={navigationItems}
        store={activeNavigationStore}
        onNavigate={navigateToMessage}
      />
      <Box
        ref={contentRef}
        className="agent-message-scroll-content"
      >
        {scrollParent ? (
          <Virtuoso
            key={layoutKey}
            ref={virtuosoRef}
            customScrollParent={scrollParent}
            data={visibleMessageBlocks}
            firstItemIndex={firstItemIndex}
            heightEstimates={heightEstimates}
            itemSize={measureHistoryItem}
            initialTopMostItemIndex={VIRTUOSO_INITIAL_TOP_MOST_ITEM_INDEX}
            skipAnimationFrameInResizeObserver={isHistoryCommitting}
            computeItemKey={virtuosoComputeItemKey}
            itemContent={virtuosoItemContent}
            increaseViewportBy={virtuosoIncreaseViewportBy}
            context={footerContext}
            components={virtuosoComponents}
          />
        ) : null}
      </Box>
      <ConfirmDialog
        open={Boolean(pendingRollback) && !pendingRollback?.requiresCollaborationChoice}
        onOpenChange={(open) => {
          if (!open && !isRollbacking) setPendingRollback(null);
        }}
        onConfirm={confirmRollback}
        title={t("assistant.rollbackDialogTitle")}
        description={t("assistant.rollbackDialogDescription")}
        confirmText={t("assistant.rollbackDialogConfirm")}
        loading={isRollbacking}
      />
      <AlertDialog.Root
        open={Boolean(pendingRollback?.requiresCollaborationChoice)}
        onOpenChange={(open) => {
          if (!open && !isRollbacking) setPendingRollback(null);
        }}
      >
        <AlertDialog.Content maxWidth="440px">
          <AlertDialog.Title>{t("assistant.rollbackDialogTitle")}</AlertDialog.Title>
          <AlertDialog.Description size="2">
            <Text color="gray">{t("assistant.rollbackCollaborationDescription")}</Text>
          </AlertDialog.Description>
          <Flex
            gap="3"
            mt="4"
            justify="end"
            wrap="wrap"
          >
            <AlertDialog.Cancel>
              <Button
                variant="soft"
                color="gray"
                disabled={isRollbacking}
              >
                {t("common.cancel")}
              </Button>
            </AlertDialog.Cancel>
            <Button
              color="red"
              variant="soft"
              disabled={isRollbacking}
              loading={isRollbacking && rollingBackMode === "full"}
              onClick={() => void handleCollaborativeRollback("full")}
            >
              <span className="agent-rollback-mode-button-content">
                <span>{t("assistant.rollbackFull")}</span>
                <InfoTooltip content={t("assistant.rollbackFullTooltip")}>
                  <span
                    role="img"
                    aria-label={t("assistant.rollbackFullTooltipLabel")}
                    className="agent-rollback-mode-info"
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <Info size={14} />
                  </span>
                </InfoTooltip>
              </span>
            </Button>
            <Button
              variant="solid"
              disabled={isRollbacking}
              loading={isRollbacking && rollingBackMode === "separate"}
              onClick={() => void handleCollaborativeRollback("separate")}
            >
              <span className="agent-rollback-mode-button-content">
                <span>{t("assistant.rollbackSeparate")}</span>
                <InfoTooltip content={t("assistant.rollbackSeparateTooltip")}>
                  <span
                    role="img"
                    aria-label={t("assistant.rollbackSeparateTooltipLabel")}
                    className="agent-rollback-mode-info"
                    onClick={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <Info size={14} />
                  </span>
                </InfoTooltip>
              </span>
            </Button>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <Dialog.Root
        open={Boolean(pendingForkTarget)}
        onOpenChange={(open) => {
          if (!open && !isForking) setPendingForkTarget(null);
        }}
      >
        <Dialog.Content
          maxWidth="420px"
          onEscapeKeyDown={(event) => {
            if (isForking) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (isForking) event.preventDefault();
          }}
        >
          <Dialog.Title>{t("assistant.forkDialogTitle")}</Dialog.Title>
          <Dialog.Description
            size="2"
            color="gray"
          >
            {t("assistant.forkDialogDescription")}
          </Dialog.Description>
          <Flex
            direction="column"
            gap="2"
            mt="4"
          >
            <Text
              as="label"
              htmlFor="agent-fork-title-input"
              size="2"
              weight="medium"
            >
              {t("assistant.forkDialogTitleLabel")}
            </Text>
            <TextField.Root
              id="agent-fork-title-input"
              value={forkTitle}
              maxLength={FORK_TITLE_MAX_LENGTH}
              disabled={isForking}
              placeholder={t("assistant.forkDialogTitlePlaceholder")}
              onChange={(event) => setForkTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void confirmFork();
                }
              }}
              autoFocus
            />
          </Flex>
          <Flex
            gap="3"
            mt="5"
            justify="end"
          >
            <Dialog.Close>
              <Button
                variant="soft"
                color="gray"
                disabled={isForking}
              >
                {t("common.cancel")}
              </Button>
            </Dialog.Close>
            <Button
              variant="solid"
              color="blue"
              loading={isForking}
              disabled={isForking || !forkTitle.trim()}
              onClick={() => void confirmFork()}
            >
              {t("assistant.forkDialogConfirm")}
            </Button>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>
    </Box>
  );
});
