import { Box, Flex, IconButton } from "@radix-ui/themes";
import { ChevronDown } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComponentPropsWithoutRef, CSSProperties, ReactNode, TransitionEvent } from "react";

import { useAppShell } from "@/features/app-shell/components/app-shell-context";

import "./message-shell.css";
import { createDisclosureStore, MessageDisclosureContext } from "./message-disclosure";
import { joinClassNames } from "./message-shell-utils";

interface MessageDisclosureProviderProps {
  children: ReactNode;
  resetKey: boolean;
}

export function MessageDisclosureProvider({ children, resetKey }: MessageDisclosureProviderProps) {
  const [store] = useState(() => createDisclosureStore());
  const lastResetKeyRef = useRef(resetKey);

  useLayoutEffect(() => {
    if (lastResetKeyRef.current === resetKey) return;
    lastResetKeyRef.current = resetKey;
    store.reset();
  }, [resetKey, store]);

  return (
    <MessageDisclosureContext.Provider value={store}>{children}</MessageDisclosureContext.Provider>
  );
}

interface MessageCardShellProps extends ComponentPropsWithoutRef<"div"> {
  children: ReactNode;
  cardTone?: "default" | "tool";
  expandable?: boolean;
  isStreaming?: boolean;
  status?: string;
}

interface MessageBlockShellProps extends MessageCardShellProps {
  flush?: boolean;
}

interface MessageBlockHeaderProps {
  children: ReactNode;
  className?: string;
  expandable?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
}

interface MessageBlockContentProps {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  keepMounted?: boolean;
  marginTop?: number;
  motionKey: string;
  visible: boolean;
}

interface MessageExpandButtonProps {
  className?: string;
  expanded: boolean;
  label: string;
}

interface UserMessageShellProps {
  children: ReactNode;
  className?: string;
}

export function MessageCardShell({
  cardTone = "default",
  children,
  className,
  expandable,
  isStreaming,
  status,
  ...props
}: MessageCardShellProps) {
  return (
    <Box
      {...props}
      className={joinClassNames(
        "agent-message-card",
        "agent-message-card-shell",
        cardTone === "tool" && "agent-tool-card",
        className,
      )}
      data-expandable={expandable === undefined ? undefined : expandable ? "true" : "false"}
      data-status={status}
      data-streaming={isStreaming === undefined ? undefined : isStreaming ? "true" : "false"}
    >
      {children}
    </Box>
  );
}

export function MessageBlockShell({
  cardTone = "tool",
  children,
  className,
  flush = false,
  ...props
}: MessageBlockShellProps) {
  return (
    <MessageCardShell
      {...props}
      cardTone={cardTone}
      className={joinClassNames(
        "agent-message-block-shell",
        flush && "agent-message-block-shell--flush",
        className,
      )}
    >
      {children}
    </MessageCardShell>
  );
}

export function MessageBlockHeader({
  children,
  className,
  expandable = false,
  expanded,
  onToggle,
}: MessageBlockHeaderProps) {
  const isInteractive = expandable && typeof onToggle === "function";
  const handleToggle = () => {
    onToggle?.();
  };

  return (
    <Flex
      align="center"
      gap="2"
      justify="between"
      className={joinClassNames("agent-tool-header", "agent-message-shell-header", className)}
      data-expandable={expandable ? "true" : "false"}
      aria-expanded={expandable ? expanded : undefined}
      onClick={isInteractive ? handleToggle : undefined}
      onKeyDown={
        isInteractive
          ? (event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              handleToggle();
            }
          : undefined
      }
      role={isInteractive ? "button" : undefined}
      tabIndex={isInteractive ? 0 : undefined}
    >
      {children}
    </Flex>
  );
}

export function MessageBlockHeaderMain({
  children,
  className,
}: ComponentPropsWithoutRef<typeof Flex>) {
  return (
    <Flex
      align="center"
      gap="2"
      className={joinClassNames(
        "agent-tool-header-main",
        "agent-message-shell-header-main",
        className,
      )}
    >
      {children}
    </Flex>
  );
}

export function MessageBlockMeta({ children, className }: ComponentPropsWithoutRef<typeof Flex>) {
  return (
    <Flex
      align="center"
      gap="1"
      className={joinClassNames("agent-message-shell-meta", className)}
    >
      {children}
    </Flex>
  );
}

export function MessageExpandButton({ className, expanded, label }: MessageExpandButtonProps) {
  return (
    <IconButton
      size="1"
      variant="ghost"
      color="gray"
      highContrast
      className={joinClassNames(
        "agent-tool-expand-button",
        "agent-message-shell-expand-button",
        className,
      )}
      tabIndex={-1}
      aria-label={label}
      data-expanded={expanded}
    >
      <ChevronDown size={14} />
    </IconButton>
  );
}

const COLLAPSE_SETTLE_FALLBACK_MS = 220;

export function MessageBlockContent({
  children,
  className,
  contentClassName,
  keepMounted = false,
  marginTop = 8,
  visible,
}: MessageBlockContentProps) {
  const [hasOpened, setHasOpened] = useState(visible);
  if (visible && !hasOpened) setHasOpened(true);
  const isMounted = keepMounted || visible || hasOpened;

  const [hasRenderedContent, setHasRenderedContent] = useState(isMounted);
  const [visualVisible, setVisualVisible] = useState(visible);
  const [isSettledHidden, setIsSettledHidden] = useState(!visible);

  if (visible && isSettledHidden) setIsSettledHidden(false);
  if (isMounted && hasRenderedContent && visualVisible !== visible) {
    setVisualVisible(visible);
  }

  useEffect(() => {
    if (isMounted && !hasRenderedContent) {
      const frameId = window.requestAnimationFrame(() => {
        setHasRenderedContent(true);
        if (visible) setVisualVisible(true);
      });
      return () => window.cancelAnimationFrame(frameId);
    }
    if (!isMounted) return undefined;
    if (!visible && !isSettledHidden) {
      const timerId = window.setTimeout(
        () => setIsSettledHidden(true),
        COLLAPSE_SETTLE_FALLBACK_MS,
      );
      return () => window.clearTimeout(timerId);
    }
    return undefined;
  }, [hasRenderedContent, isMounted, isSettledHidden, visible]);

  if (!isMounted) return null;

  const contentShellClassName = joinClassNames("agent-tool-content-shell", className);
  const contentClassNames = joinClassNames("agent-tool-content", contentClassName);
  const shellStyle = { "--agent-content-margin-top": `${marginTop}px` } as CSSProperties;

  const handleTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.propertyName !== "grid-template-rows") return;
    if (!visible) setIsSettledHidden(true);
  };

  return (
    <div
      className={contentShellClassName}
      style={shellStyle}
      data-collapsible="true"
      data-visible={visualVisible ? "true" : "false"}
      data-settled-hidden={isSettledHidden ? "true" : undefined}
      aria-hidden={!visible}
      inert={!visible ? true : undefined}
      onTransitionEnd={handleTransitionEnd}
    >
      <Box className={contentClassNames}>{children}</Box>
    </div>
  );
}

export function UserMessageShell({ children, className }: UserMessageShellProps) {
  const { isMobile } = useAppShell();

  return (
    <Flex
      justify="end"
      className={joinClassNames("agent-message-user-shell-row", className)}
      data-width={isMobile ? "100%" : undefined}
    >
      <Box className="agent-user-message-shell">{children}</Box>
    </Flex>
  );
}
