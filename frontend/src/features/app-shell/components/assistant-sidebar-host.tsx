import { useId, useLayoutEffect, useRef } from "react";

import { useAppShell } from "./app-shell-context";
import type { AssistantSidebarHostRegistration } from "./assistant-sidebar-host-state";

interface AssistantSidebarHostProps extends Omit<
  AssistantSidebarHostRegistration,
  "id" | "host" | "onClose"
> {
  className?: string;
}

export function AssistantSidebarHost({
  className,
  isMobileOverlay,
  onJumpToToolTarget,
  onOpenMentionChapter,
  onStateChange,
  projectId,
}: AssistantSidebarHostProps) {
  const id = useId();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const { clearAssistantSidebarHost, closeAssistantSidebar, registerAssistantSidebarHost } =
    useAppShell();
  const callbacksRef = useRef({ onJumpToToolTarget, onOpenMentionChapter, onStateChange });
  callbacksRef.current = { onJumpToToolTarget, onOpenMentionChapter, onStateChange };

  useLayoutEffect(() => {
    return () => clearAssistantSidebarHost(id);
  }, [clearAssistantSidebarHost, id]);

  useLayoutEffect(() => {
    registerAssistantSidebarHost({
      id,
      host: isMobileOverlay ? null : hostRef.current,
      projectId,
      isMobileOverlay,
      onStateChange: (state) => callbacksRef.current.onStateChange?.(state),
      onOpenMentionChapter: (chapterId, chapterTitle) =>
        callbacksRef.current.onOpenMentionChapter?.(chapterId, chapterTitle),
      onJumpToToolTarget: (target) => callbacksRef.current.onJumpToToolTarget?.(target) ?? false,
      onClose: closeAssistantSidebar,
    });
  }, [id, isMobileOverlay, projectId, closeAssistantSidebar, registerAssistantSidebarHost]);

  if (isMobileOverlay) return null;
  return (
    <div
      ref={hostRef}
      className={
        className
          ? `app-layout-assistant-sidebar-host ${className}`
          : "app-layout-assistant-sidebar-host"
      }
      data-slot="assistant-sidebar-host"
    />
  );
}
