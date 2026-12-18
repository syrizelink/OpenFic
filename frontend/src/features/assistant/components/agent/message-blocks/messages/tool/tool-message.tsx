import { Box, Flex, Text } from "@radix-ui/themes";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CircleAlert, Puzzle } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { memo, useMemo, useState } from "react";

import { InfoTooltip } from "@/components";
import {
  formatChapterDisplayName,
  getChapterDiffBodySection,
  getChapterDiffPreview,
  summarizeChapterDiffSection,
  type ChapterDiffSection,
  type ChapterDiffSectionType,
} from "@/features/assistant/lib/chapter-tool-preview";
import { getToolJumpTarget } from "@/features/assistant/lib/tool-jump-target";
import { PluginIcon } from "@/features/plugins/plugin-icon";
import { fetchAgentTools } from "@/features/settings/lib/settings-api";
import i18n from "@/i18n";
import type { AgentMessage } from "@/lib/agent.types";
import { getApiBaseUrl } from "@/lib/api-client";

import { useMessageDisclosure } from "../../shared/message-disclosure";
import {
  MessageBlockContent,
  MessageBlockHeader,
  MessageBlockHeaderMain,
  MessageBlockMeta,
  MessageBlockShell,
  MessageExpandButton,
} from "../../shared/message-shell";
import { joinClassNames } from "../../shared/message-shell-utils";
import { ToolJumpPill } from "../../tools/shared/tool-jump-pill";
import { getToolDescriptor } from "../../tools/shared/tool-message-registry";
import { UnregisteredToolMessage } from "../../tools/shared/tool-message-status";
import {
  getChapterPayload,
  getNotePayload,
  getSkillDiffCards,
  getToolErrorMessage,
  getWorldEntryPayload,
  resolveToolMessageVisibilityState,
} from "../../tools/shared/tool-message-utils";

interface ToolMessageProps {
  message: AgentMessage;
}

interface ToolErrorIndicatorProps {
  errorMessage: string;
}

export function ToolErrorIndicator({ errorMessage }: ToolErrorIndicatorProps) {
  return (
    <InfoTooltip content={<Box className="agent-tool-error-tooltip">{errorMessage}</Box>}>
      <Box
        className="agent-tool-error-indicator"
        role="img"
        aria-label={errorMessage}
        tabIndex={0}
      >
        <CircleAlert size={14} />
      </Box>
    </InfoTooltip>
  );
}

function isChapterDiffTool(message: AgentMessage): boolean {
  return (
    message.toolName === "write_chapter" ||
    message.toolName === "edit_chapter" ||
    message.toolName === "delete_chapter"
  );
}

function isNoteDiffTool(message: AgentMessage): boolean {
  return (
    message.toolName === "write_note" ||
    message.toolName === "edit_note" ||
    message.toolName === "delete_note" ||
    message.toolName === "move_note"
  );
}

function isWorldEntryDiffTool(message: AgentMessage): boolean {
  return (
    message.toolName === "create_world_entry" ||
    message.toolName === "edit_world_entry" ||
    message.toolName === "delete_world_entry"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function normalizeSectionType(value: unknown): ChapterDiffSectionType | null {
  if (value === "content" || value === "title") return value;
  return null;
}

function getToolResultDataRecord(message: AgentMessage): Record<string, unknown> | null {
  const resultData = message.toolResult?.data;
  if (isRecord(resultData)) return resultData;
  return isRecord(message.toolResult) ? message.toolResult : null;
}

function getNoteDiffPreview(message: AgentMessage): {
  note_title?: string;
  note_id?: string;
  sections: ChapterDiffSection[];
} | null {
  const data = getToolResultDataRecord(message);
  if (!data) return null;
  const metadata = data.metadata;
  if (!isRecord(metadata)) return null;
  const rawPreview = metadata.note_diff;
  if (!isRecord(rawPreview) || !Array.isArray(rawPreview.sections)) return null;
  return {
    note_title: asString(rawPreview.note_title),
    note_id: asString(rawPreview.note_id),
    sections: rawPreview.sections
      .filter(isRecord)
      .map((section) => {
        const sectionType = normalizeSectionType(section.type);
        if (!sectionType) return null;
        return {
          type: sectionType,
          lines: Array.isArray(section.lines)
            ? section.lines.filter(isRecord).map((line) => ({
                type: (line.type === "added" || line.type === "removed"
                  ? line.type
                  : "context") as ChapterDiffSection["lines"][0]["type"],
                before_line_number:
                  typeof line.before_line_number === "number" ? line.before_line_number : null,
                after_line_number:
                  typeof line.after_line_number === "number" ? line.after_line_number : null,
                text: typeof line.text === "string" ? line.text : "",
              }))
            : [],
        };
      })
      .filter((section): section is ChapterDiffSection => section !== null),
  };
}

function getWorldEntryDiffPreview(message: AgentMessage): {
  entry_title?: string;
  entry_id?: string;
  sections: ChapterDiffSection[];
} | null {
  const data = getToolResultDataRecord(message);
  if (!data) return null;
  const metadata = data.metadata;
  if (!isRecord(metadata)) return null;
  const rawPreview = metadata.world_entry_diff;
  if (!isRecord(rawPreview) || !Array.isArray(rawPreview.sections)) return null;
  return {
    entry_title: asString(rawPreview.entry_title),
    entry_id: asString(rawPreview.entry_id),
    sections: rawPreview.sections
      .filter(isRecord)
      .map((section) => {
        const sectionType = normalizeSectionType(section.type);
        if (!sectionType) return null;
        return {
          type: sectionType,
          lines: Array.isArray(section.lines)
            ? section.lines.filter(isRecord).map((line) => ({
                type: (line.type === "added" || line.type === "removed"
                  ? line.type
                  : "context") as ChapterDiffSection["lines"][0]["type"],
                before_line_number:
                  typeof line.before_line_number === "number" ? line.before_line_number : null,
                after_line_number:
                  typeof line.after_line_number === "number" ? line.after_line_number : null,
                text: typeof line.text === "string" ? line.text : "",
              }))
            : [],
        };
      })
      .filter((section): section is ChapterDiffSection => section !== null),
  };
}

export const ToolMessage = memo(
  function ToolMessage({ message }: ToolMessageProps) {
    const descriptor = getToolDescriptor(message.toolName);
    const snapshot = isRecord(message.payload?.plugin_tool_display)
      ? message.payload.plugin_tool_display
      : undefined;
    const { data: tools = [] } = useQuery({
      queryKey: ["agent-tools"],
      queryFn: fetchAgentTools,
      enabled: Boolean(message.toolName?.startsWith("plugin_") && !snapshot),
      staleTime: Infinity,
    });
    const pluginTool = tools.find((tool) => tool.key === message.toolName && tool.pluginId);
    const pluginId = asString(snapshot?.plugin_id) ?? pluginTool?.pluginId;
    const pluginTitle = asString(snapshot?.title) ?? pluginTool?.title ?? pluginTool?.displayName;
    const pluginIcon = asString(snapshot?.icon) ?? pluginTool?.icon;
    const pluginDetail = asString(snapshot?.detail) ?? pluginTool?.detail;
    const isPluginTool = Boolean(
      message.toolName?.startsWith("plugin_") && pluginId && pluginTitle,
    );
    const isPluginAsset = Boolean(pluginIcon?.match(/\.(png|jpe?g|webp|svg)$/i));
    const errorMessage = getToolErrorMessage(message);
    const isIncompleteAskUser =
      message.toolName === "ask_user" &&
      message.status !== "completed" &&
      message.status !== "error";
    const isRunning = Boolean(
      message.isStreaming || message.status === "running" || isIncompleteAskUser,
    );
    const chapterDiffPreview = useMemo(
      () => (isChapterDiffTool(message) ? getChapterDiffPreview(message) : null),
      [message],
    );
    const noteDiffPreview = useMemo(
      () => (isNoteDiffTool(message) ? getNoteDiffPreview(message) : null),
      [message],
    );
    const worldEntryDiffPreview = useMemo(
      () => (isWorldEntryDiffTool(message) ? getWorldEntryDiffPreview(message) : null),
      [message],
    );
    const skillDiffCards = useMemo(
      () => (descriptor?.group === "skill" ? getSkillDiffCards(message) : null),
      [descriptor?.group, message],
    );
    const usesDiffHeader = Boolean(
      chapterDiffPreview || noteDiffPreview || worldEntryDiffPreview || skillDiffCards,
    );
    const contentMode = usesDiffHeader ? "expandable" : (descriptor?.contentMode ?? "static");
    const { isExpanded, toggleExpanded } = useMessageDisclosure(message.id);
    const [hasOpenedBody, setHasOpenedBody] = useState(false);
    const hasBodyContent = Boolean(
      (!descriptor && !isPluginTool) || (contentMode !== "hidden" && descriptor?.render),
    );
    const Icon = descriptor?.icon ?? (isPluginTool ? Puzzle : AlertTriangle);
    const iconUrl =
      descriptor?.getIconUrl?.(message) ??
      (isPluginTool && isPluginAsset && pluginIcon && pluginId
        ? `${getApiBaseUrl()}/plugins/${encodeURIComponent(pluginId)}/status-icon?${new URLSearchParams({ path: pluginIcon })}`
        : undefined);
    const [loadedIconUrl, setLoadedIconUrl] = useState<string>();
    const [failedIconUrl, setFailedIconUrl] = useState<string>();
    const isIconLoaded =
      iconUrl !== undefined && loadedIconUrl === iconUrl && failedIconUrl !== iconUrl;
    const title =
      descriptor?.getTitle(message) ??
      (isPluginTool ? pluginTitle : undefined) ??
      i18n.t("assistant.tools.unregisteredTool");
    const detail = descriptor
      ? descriptor.getDetail?.(message)
      : isPluginTool
        ? pluginDetail
        : (message.toolName ?? i18n.t("assistant.tools.unknown"));
    const diffChangeSummary = useMemo(() => {
      const chapterDiffBodySection = getChapterDiffBodySection(chapterDiffPreview);
      const noteDiffBodySection =
        noteDiffPreview?.sections.find((s) => s.type === "content") ?? null;
      const worldEntryDiffBodySection =
        worldEntryDiffPreview?.sections.find((s) => s.type === "content") ?? null;
      const diffBodySection =
        chapterDiffBodySection ?? noteDiffBodySection ?? worldEntryDiffBodySection;
      return skillDiffCards
        ? skillDiffCards.reduce(
            (summary, card) => {
              const counts = summarizeChapterDiffSection(card.section);
              return {
                added: summary.added + counts.added,
                removed: summary.removed + counts.removed,
              };
            },
            { added: 0, removed: 0 },
          )
        : summarizeChapterDiffSection(diffBodySection);
    }, [chapterDiffPreview, noteDiffPreview, skillDiffCards, worldEntryDiffPreview]);
    const chapter = getChapterPayload(message);
    const note = isNoteDiffTool(message) ? getNotePayload(message) : null;
    const worldEntry = isWorldEntryDiffTool(message) ? getWorldEntryPayload(message) : null;
    const showCollapsedDiffMeta = usesDiffHeader && !isExpanded;
    const jumpTarget = useMemo(() => getToolJumpTarget(message), [message]);
    const diffDetail = chapterDiffPreview
      ? formatChapterDisplayName({
          order: chapterDiffPreview.order,
          title: chapterDiffPreview.chapter_title ?? chapter.title,
          chapterId: chapterDiffPreview.chapter_id ?? chapter.chapter_id,
        })
      : noteDiffPreview
        ? (noteDiffPreview.note_title ?? note?.title)
        : worldEntryDiffPreview
          ? (worldEntryDiffPreview.entry_title ?? worldEntry?.title)
          : skillDiffCards
            ? detail
            : undefined;
    const visibilityState = resolveToolMessageVisibilityState({
      message,
      contentMode,
      hasContent: hasBodyContent,
      hasDetail: Boolean(detail),
      errorMessage,
      showDetailOnError: descriptor?.group === "orchestration",
    });
    if (visibilityState.canExpand && isExpanded && !hasOpenedBody) {
      setHasOpenedBody(true);
    }
    const shouldBuildBody =
      visibilityState.showStaticContent ||
      (visibilityState.canExpand && (isExpanded || hasOpenedBody));
    const content = !shouldBuildBody ? null : !descriptor && !isPluginTool ? (
      <UnregisteredToolMessage
        toolName={message.toolName}
        errorMessage={errorMessage}
      />
    ) : contentMode === "hidden" || !descriptor?.render ? null : (
      descriptor.render(message)
    );
    const titleClassName = joinClassNames(
      "agent-tool-title",
      "agent-message-shell-title",
      isRunning && "text-shimmer",
      visibilityState.showErrorIndicator && "agent-message-shell-title--error",
    );
    const iconClassName = joinClassNames(
      "agent-message-icon",
      "agent-message-shell-icon",
      visibilityState.showErrorIndicator && "agent-message-shell-icon--error",
    );
    const renderedIcon =
      descriptor?.renderIcon?.(message, iconClassName) ??
      (isPluginTool && pluginIcon && !isPluginAsset ? (
        <PluginIcon
          name={pluginIcon}
          size={16}
          className={iconClassName}
        />
      ) : undefined);
    const showMeta =
      visibilityState.showErrorIndicator ||
      usesDiffHeader ||
      visibilityState.showDetail ||
      visibilityState.showExpandButton;

    const handleToggleExpanded = () => {
      if (!visibilityState.canExpand) return;
      toggleExpanded();
    };

    return (
      <MessageBlockShell
        expandable={visibilityState.canExpand}
        isStreaming={message.isStreaming}
        status={message.status ?? "completed"}
        flush
        data-tool-name={message.toolName ?? "tool"}
        data-tool-group={descriptor?.group ?? (isPluginTool ? "plugin" : "unknown")}
        data-tool-tag={descriptor?.tag ?? (isPluginTool ? "plugin" : "unknown")}
        data-tool-explore={descriptor?.isExplore ? "true" : "false"}
        data-tool-registered={descriptor || isPluginTool ? "true" : "false"}
      >
        <MessageBlockHeader
          expandable={visibilityState.canExpand}
          expanded={isExpanded}
          onToggle={handleToggleExpanded}
        >
          <MessageBlockHeaderMain>
            <span
              className="agent-message-icon-wrap"
              aria-hidden="true"
            >
              {renderedIcon ??
                (!isIconLoaded ? (
                  <Icon
                    size={16}
                    className={iconClassName}
                  />
                ) : null)}
              {iconUrl && failedIconUrl !== iconUrl ? (
                <img
                  src={iconUrl}
                  alt=""
                  className={joinClassNames(
                    "agent-message-icon-image",
                    loadedIconUrl === iconUrl && "agent-message-icon-image--loaded",
                  )}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onLoad={() => setLoadedIconUrl(iconUrl)}
                  onError={() => setFailedIconUrl(iconUrl)}
                />
              ) : null}
            </span>
            <Text
              size="1"
              weight="medium"
              className={titleClassName}
              data-text={title}
            >
              {title}
            </Text>
            {!usesDiffHeader && visibilityState.showDetail && detail ? (
              jumpTarget ? (
                <ToolJumpPill
                  target={jumpTarget}
                  label={detail}
                  className={joinClassNames(
                    "agent-tool-detail",
                    "agent-message-shell-detail",
                    visibilityState.showErrorIndicator && "agent-message-shell-detail--error",
                  )}
                />
              ) : (
                <Text
                  size="1"
                  color="gray"
                  className={joinClassNames(
                    "agent-tool-detail",
                    "agent-message-shell-detail",
                    visibilityState.showErrorIndicator && "agent-message-shell-detail--error",
                  )}
                >
                  {detail}
                </Text>
              )
            ) : null}
            {showMeta ? (
              <MessageBlockMeta>
                {visibilityState.showErrorIndicator && errorMessage ? (
                  <ToolErrorIndicator errorMessage={errorMessage} />
                ) : null}
                {usesDiffHeader ? (
                  <AnimatePresence initial={false}>
                    {showCollapsedDiffMeta ? (
                      <motion.div
                        key="diff-meta"
                        className="agent-chapter-tool-meta-shell"
                        initial={{ width: 0, opacity: 0, x: -4, marginLeft: 0, paddingLeft: 0 }}
                        animate={{
                          width: "auto",
                          opacity: 1,
                          x: 0,
                          marginLeft: -6,
                          paddingLeft: 6,
                        }}
                        exit={{ width: 0, opacity: 0, x: -4, marginLeft: 0, paddingLeft: 0 }}
                        transition={{
                          width: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                          opacity: { duration: 0.14, ease: "easeOut" },
                          x: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                          marginLeft: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                          paddingLeft: { duration: 0.18, ease: [0.22, 1, 0.36, 1] },
                        }}
                      >
                        <Flex
                          align="center"
                          gap="2"
                          className="agent-chapter-tool-meta-content"
                        >
                          {diffDetail ? (
                            jumpTarget ? (
                              <ToolJumpPill
                                target={jumpTarget}
                                label={diffDetail}
                                className="agent-tool-detail agent-message-shell-detail"
                              />
                            ) : (
                              <Text
                                size="1"
                                color="gray"
                                className="agent-tool-detail agent-message-shell-detail"
                              >
                                {diffDetail}
                              </Text>
                            )
                          ) : null}
                          <Flex
                            align="center"
                            gap="1"
                            className="agent-chapter-tool-stats"
                          >
                            <Text
                              size="1"
                              className="agent-chapter-tool-change"
                              data-change="added"
                            >
                              +{diffChangeSummary.added}
                            </Text>
                            <Text
                              size="1"
                              className="agent-chapter-tool-change"
                              data-change="removed"
                            >
                              -{diffChangeSummary.removed}
                            </Text>
                          </Flex>
                        </Flex>
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                ) : null}
                {visibilityState.showExpandButton ? (
                  <MessageExpandButton
                    expanded={isExpanded}
                    label={
                      isExpanded
                        ? i18n.t("assistant.collapseToolMessage")
                        : i18n.t("assistant.expandToolMessage")
                    }
                  />
                ) : null}
              </MessageBlockMeta>
            ) : null}
          </MessageBlockHeaderMain>
        </MessageBlockHeader>
        {visibilityState.showStaticContent ? (
          <Box
            className="agent-tool-content-shell"
            data-static="true"
          >
            <Box className="agent-tool-content">{content}</Box>
          </Box>
        ) : null}
        <MessageBlockContent
          motionKey="tool-content"
          visible={visibilityState.canExpand && isExpanded}
        >
          {content}
        </MessageBlockContent>
      </MessageBlockShell>
    );
  },
  (prev, next) => prev.message === next.message,
);
