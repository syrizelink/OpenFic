import { ChevronDown } from "lucide-react";
import { motion } from "motion/react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PhotoProvider, PhotoView } from "react-photo-view";

import "react-photo-view/dist/react-photo-view.css";

import { isImageAttachment } from "@/features/assistant/lib/agent-file-attachments";
import type { AgentMessage } from "@/lib/agent.types";

import { AgentAttachmentStrip } from "../../../agent-attachment-strip";
import { AgentFileAttachmentCard } from "../../../agent-file-attachment-card";
import { InlineMentionText } from "../../../inline-mention-text";
import { MessageCardShell, UserMessageShell } from "../../shared/message-shell";
import { joinClassNames } from "../../shared/message-shell-utils";

interface UserRequestMessageProps {
  message: AgentMessage;
  onOpenMentionChapter?: (chapterId: string, chapterTitle: string) => void;
}

const USER_MESSAGE_LAYOUT_TRANSITION = {
  duration: 0.22,
  ease: [0.22, 1, 0.36, 1] as const,
};

const USER_MESSAGE_AFFORDANCE_TRANSITION = {
  duration: 0.16,
  ease: [0.22, 1, 0.36, 1] as const,
};

interface UserMessageMeasurements {
  contentHeight: number;
  previewHeight: number;
}

export const UserRequestMessage = memo(function UserRequestMessage({
  message,
  onOpenMentionChapter,
}: UserRequestMessageProps) {
  const { t } = useTranslation();
  const [isExpanded, setIsExpanded] = useState(false);
  const [isPointerInside, setIsPointerInside] = useState(false);
  const [suppressCollapsedOverlay, setSuppressCollapsedOverlay] = useState(false);
  const [measurements, setMeasurements] = useState<UserMessageMeasurements | null>(null);
  const [shouldAnimateHeight, setShouldAnimateHeight] = useState(false);
  const textRef = useRef<HTMLSpanElement>(null);

  const updateMeasurements = useCallback(() => {
    const text = textRef.current;
    if (!text || text.offsetWidth === 0) return;

    const lineHeight = Number.parseFloat(window.getComputedStyle(text).lineHeight);
    const contentHeight = text.scrollHeight;
    const previewHeight = Math.min(contentHeight, Math.ceil(lineHeight * 4));
    const nextClamped = contentHeight > previewHeight;

    setMeasurements((current) => {
      if (!nextClamped && current === null) return null;
      if (current?.contentHeight === contentHeight && current.previewHeight === previewHeight) {
        return current;
      }
      return nextClamped ? { contentHeight, previewHeight } : null;
    });
  }, []);

  useEffect(() => {
    const text = textRef.current;
    if (!text) return;

    const frameId = window.requestAnimationFrame(updateMeasurements);
    const resizeObserver = new ResizeObserver(updateMeasurements);
    resizeObserver.observe(text);
    return () => {
      window.cancelAnimationFrame(frameId);
      resizeObserver.disconnect();
    };
  }, [message.content, updateMeasurements]);

  const isClamped =
    measurements !== null && measurements.contentHeight > measurements.previewHeight;
  const canToggle = isClamped || isExpanded;
  const showCollapsedMask = isClamped && !isExpanded;
  const showExpandArrow = showCollapsedMask && isPointerInside && !suppressCollapsedOverlay;
  const targetHeight = measurements
    ? isExpanded
      ? measurements.contentHeight
      : measurements.previewHeight
    : "auto";

  const handleToggle = useCallback(() => {
    if (!canToggle) return;

    setShouldAnimateHeight(true);
    if (isExpanded) {
      setIsExpanded(false);
      setSuppressCollapsedOverlay(true);
      return;
    }

    setSuppressCollapsedOverlay(false);
    setIsExpanded(true);
  }, [canToggle, isExpanded]);

  const handleHeightAnimationComplete = useCallback(() => {
    setShouldAnimateHeight(false);
  }, []);

  const handlePointerEnter = useCallback(() => {
    setIsPointerInside(true);
    setSuppressCollapsedOverlay(false);
  }, []);

  const handlePointerLeave = useCallback(() => {
    setIsPointerInside(false);
  }, []);

  return (
    <UserMessageShell>
      <MessageCardShell
        className={joinClassNames(
          "ai-sidebar-user-message",
          "agent-user-message-preview",
          isExpanded && "agent-user-message-preview--expanded",
          isClamped && "agent-user-message-preview--clamped",
        )}
        onClick={handleToggle}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        role={canToggle ? "button" : undefined}
        tabIndex={canToggle ? 0 : undefined}
        aria-expanded={isClamped ? isExpanded : undefined}
      >
        {message.attachments?.length ? (
          <PhotoProvider>
            <AgentAttachmentStrip
              className="agent-user-message-attachments"
              previousLabel={t("writing.aiSidebar.previousAttachment")}
              nextLabel={t("writing.aiSidebar.nextAttachment")}
            >
              {message.attachments.map((attachment) =>
                attachment.error ? (
                  <AgentFileAttachmentCard
                    key={attachment.id}
                    fileName={attachment.fileName || t("writing.aiSidebar.attachmentFallbackName")}
                    mimeType={attachment.mimeType}
                    sizeBytes={attachment.sizeBytes}
                    error={attachment.error}
                  />
                ) : isImageAttachment(attachment) ? (
                  <div
                    key={attachment.id}
                    className="agent-image-attachment-item"
                  >
                    <PhotoView src={attachment.url}>
                      <button
                        type="button"
                        className="agent-image-preview-trigger"
                        aria-label={t("writing.aiSidebar.viewImage", {
                          fileName: attachment.fileName,
                        })}
                        onClick={(event) => event.stopPropagation()}
                      >
                        <img
                          src={attachment.url}
                          alt={attachment.fileName || t("writing.aiSidebar.userUploadedImage")}
                        />
                      </button>
                    </PhotoView>
                    {attachment.status === "uploading" ? (
                      <span
                        className="agent-image-attachment-loading"
                        aria-label={t("writing.aiSidebar.extractingAttachment")}
                      >
                        <span className="agent-file-attachment-spinner-dot" />
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <AgentFileAttachmentCard
                    key={attachment.id}
                    fileName={attachment.fileName || t("writing.aiSidebar.attachmentFallbackName")}
                    mimeType={attachment.mimeType}
                    sizeBytes={attachment.sizeBytes}
                    isProcessing={attachment.status === "uploading"}
                    extractingLabel={t("writing.aiSidebar.extractingAttachment")}
                  />
                ),
              )}
            </AgentAttachmentStrip>
          </PhotoProvider>
        ) : null}
        {canToggle ? (
          <motion.div
            className="agent-user-message-content-viewport"
            initial={false}
            animate={{ height: targetHeight }}
            transition={shouldAnimateHeight ? USER_MESSAGE_LAYOUT_TRANSITION : { duration: 0 }}
            onAnimationComplete={handleHeightAnimationComplete}
          >
            <InlineMentionText
              ref={textRef}
              text={message.content ?? ""}
              className="agent-user-message-preview-text"
              onOpenMentionChapter={onOpenMentionChapter}
            />
          </motion.div>
        ) : (
          <div
            className="agent-user-message-content-viewport"
            data-unmeasured-clamped={!isExpanded ? "true" : undefined}
          >
            <InlineMentionText
              ref={textRef}
              text={message.content ?? ""}
              className="agent-user-message-preview-text"
              onOpenMentionChapter={onOpenMentionChapter}
            />
          </div>
        )}
        {canToggle ? (
          <>
            <motion.div
              className="agent-user-message-expand-overlay"
              initial={false}
              animate={{ opacity: showCollapsedMask ? 1 : 0 }}
              transition={USER_MESSAGE_AFFORDANCE_TRANSITION}
              aria-hidden={!showCollapsedMask}
            >
              <motion.span
                className="agent-user-message-chevron-motion"
                animate={{ opacity: showExpandArrow ? 1 : 0, y: showExpandArrow ? 0 : 6 }}
                transition={USER_MESSAGE_AFFORDANCE_TRANSITION}
              >
                <ChevronDown
                  size={14}
                  className="agent-user-message-expand-icon"
                />
              </motion.span>
            </motion.div>
            <motion.div
              className="agent-user-message-collapse-indicator"
              initial={false}
              animate={{
                height: isExpanded ? "auto" : 0,
                marginTop: isExpanded ? 6 : 0,
                opacity: isExpanded ? 1 : 0,
                y: isExpanded ? 0 : -4,
              }}
              transition={USER_MESSAGE_AFFORDANCE_TRANSITION}
              aria-hidden={!isExpanded}
            >
              <motion.span
                className="agent-user-message-chevron-motion"
                animate={{ rotate: isExpanded ? 180 : 0 }}
                transition={USER_MESSAGE_LAYOUT_TRANSITION}
              >
                <ChevronDown size={14} />
              </motion.span>
            </motion.div>
          </>
        ) : null}
      </MessageCardShell>
    </UserMessageShell>
  );
});
