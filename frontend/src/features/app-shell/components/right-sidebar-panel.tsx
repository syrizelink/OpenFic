import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Panel, Separator, usePanelRef } from "react-resizable-panels";

import { useAppShell, useAssistantSidebarOpen } from "./app-shell-context";
import { syncAssistantSidebarPosition } from "./assistant-sidebar-position";

interface RightSidebarPanelProps {
  id: string;
  children: ReactNode;
}

const COLLAPSED_WIDTH = 0;
const TRANSITION_DURATION_MS = 240;
const TRANSITION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function clearSidebarSyncStyle(sidebar: HTMLElement) {
  delete sidebar.dataset.animating;
  sidebar.style.removeProperty("transition");
}

export function RightSidebarPanel({ id, children }: RightSidebarPanelProps) {
  const { closeAssistantSidebar, getAssistantSidebarElement } = useAppShell();
  const isAssistantSidebarOpen = useAssistantSidebarOpen();
  const panelRef = usePanelRef();
  const contentRef = useRef<HTMLDivElement>(null);
  const expandedWidthRef = useRef(500);
  const previousOpenRef = useRef(isAssistantSidebarOpen);
  const isAssistantSidebarOpenRef = useRef(isAssistantSidebarOpen);
  isAssistantSidebarOpenRef.current = isAssistantSidebarOpen;
  const isTransitioningRef = useRef(false);
  const closedByDragRef = useRef(false);
  const isPointerDraggingRef = useRef(false);
  const pointerCleanupRef = useRef<(() => void) | null>(null);
  const [isDragClosing, setIsDragClosing] = useState(false);

  useEffect(
    () => () => {
      pointerCleanupRef.current?.();
      pointerCleanupRef.current = null;
    },
    [],
  );

  const handleSeparatorPointerDown = useCallback(() => {
    pointerCleanupRef.current?.();
    isPointerDraggingRef.current = true;
    const endPointerDrag = () => {
      isPointerDraggingRef.current = false;
      pointerCleanupRef.current?.();
      pointerCleanupRef.current = null;
    };
    window.addEventListener("pointerup", endPointerDrag, { once: true });
    window.addEventListener("pointercancel", endPointerDrag, { once: true });
    pointerCleanupRef.current = () => {
      window.removeEventListener("pointerup", endPointerDrag);
      window.removeEventListener("pointercancel", endPointerDrag);
    };
  }, []);

  useEffect(() => {
    if (!isDragClosing) return;
    const finishDragClose = () => {
      setIsDragClosing(false);
      const panel = panelRef.current;
      if (!isAssistantSidebarOpenRef.current && panel && !panel.isCollapsed()) {
        panel.collapse();
      }
    };
    window.addEventListener("pointerup", finishDragClose, { once: true });
    window.addEventListener("pointercancel", finishDragClose, { once: true });
    return () => {
      window.removeEventListener("pointerup", finishDragClose);
      window.removeEventListener("pointercancel", finishDragClose);
    };
  }, [isDragClosing, panelRef]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const sidebar = getAssistantSidebarElement();
    const host = contentRef.current?.querySelector<HTMLElement>(
      ".app-layout-assistant-sidebar-host",
    );
    const panelElement = contentRef.current?.closest<HTMLElement>("[data-panel]");
    const groupElement = panelElement?.parentElement;

    const syncHostPosition = () => {
      if (sidebar && host) syncAssistantSidebarPosition(sidebar, host);
    };

    const resizePanel = () => {
      if (isAssistantSidebarOpen) {
        if (panel.isCollapsed()) panel.resize(expandedWidthRef.current);
      } else panel.collapse();
    };

    if (previousOpenRef.current === isAssistantSidebarOpen) {
      resizePanel();
      return;
    }
    previousOpenRef.current = isAssistantSidebarOpen;

    if (!isAssistantSidebarOpen && closedByDragRef.current) {
      closedByDragRef.current = false;
      isTransitioningRef.current = false;
      if (groupElement) delete groupElement.dataset.rightTransitioning;
      if (sidebar) clearSidebarSyncStyle(sidebar);
      panel.collapse();
      syncHostPosition();
      const frame = window.requestAnimationFrame(() => {
        if (!isAssistantSidebarOpenRef.current && !panel.isCollapsed()) panel.collapse();
        syncHostPosition();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (prefersReducedMotion) {
      isTransitioningRef.current = false;
      if (groupElement) delete groupElement.dataset.rightTransitioning;
      if (sidebar) clearSidebarSyncStyle(sidebar);
      resizePanel();
      syncHostPosition();
      return;
    }

    isTransitioningRef.current = true;
    if (panelElement) {
      panelElement.dataset.sidebarWidth = String(expandedWidthRef.current);
    }
    if (groupElement) {
      groupElement.dataset.rightTransitioning = "true";
    }

    let canAnimateSidebar = false;
    let startLeft = 0;
    let startWidth = 0;
    let targetLeft = 0;
    let targetWidth = 0;
    if (sidebar && groupElement) {
      const groupBounds = groupElement.getBoundingClientRect();
      const sidebarBounds = sidebar.getBoundingClientRect();
      const rightEdge = groupBounds.right;
      const expandedWidth = expandedWidthRef.current;
      startLeft = sidebarBounds.width > 1 ? sidebarBounds.left : rightEdge;
      startWidth = sidebarBounds.width > 1 ? sidebarBounds.width : 0;
      targetLeft = isAssistantSidebarOpen ? rightEdge - expandedWidth : rightEdge;
      targetWidth = isAssistantSidebarOpen ? expandedWidth : 0;
      canAnimateSidebar = true;

      sidebar.dataset.animating = "true";
      sidebar.style.setProperty("--assistant-sidebar-content-width", `${expandedWidth}px`);
      sidebar.style.transition = "none";
      sidebar.style.left = `${startLeft}px`;
      sidebar.style.top = `${groupBounds.top}px`;
      sidebar.style.width = `${startWidth}px`;
      sidebar.style.height = `${groupBounds.height}px`;
    }

    let finished = false;
    let timeoutId: number | null = null;
    const finishTransition = () => {
      if (finished) return;
      finished = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      panelElement?.removeEventListener("transitionend", handleTransitionEnd);
      isTransitioningRef.current = false;
      if (groupElement) delete groupElement.dataset.rightTransitioning;
      if (sidebar) clearSidebarSyncStyle(sidebar);
      syncHostPosition();
    };
    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target === panelElement && event.propertyName === "flex-grow") {
        finishTransition();
      }
    };
    panelElement?.addEventListener("transitionend", handleTransitionEnd);

    const frame = window.requestAnimationFrame(() => {
      resizePanel();
      if (canAnimateSidebar && sidebar) {
        sidebar.style.transition = `left ${TRANSITION_DURATION_MS}ms ${TRANSITION_EASING}, width ${TRANSITION_DURATION_MS}ms ${TRANSITION_EASING}`;
        sidebar.style.left = `${targetLeft}px`;
        sidebar.style.width = `${targetWidth}px`;
      }
      timeoutId = window.setTimeout(finishTransition, TRANSITION_DURATION_MS + 60);
    });

    return () => {
      window.cancelAnimationFrame(frame);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      panelElement?.removeEventListener("transitionend", handleTransitionEnd);
      if (!finished) {
        isTransitioningRef.current = false;
        if (groupElement) delete groupElement.dataset.rightTransitioning;
        if (sidebar) clearSidebarSyncStyle(sidebar);
        syncHostPosition();
      }
    };
  }, [getAssistantSidebarElement, isAssistantSidebarOpen, panelRef]);

  const isDisabled = !isAssistantSidebarOpen && !isDragClosing;

  return (
    <>
      <Separator
        className="resize-handle right-sidebar-separator"
        disabled={isDisabled}
        onPointerDown={handleSeparatorPointerDown}
      />
      <Panel
        id={id}
        className="right-sidebar-resizable-panel"
        data-sidebar-open={isAssistantSidebarOpen}
        data-sidebar-width={expandedWidthRef.current}
        panelRef={panelRef}
        defaultSize={500}
        minSize={300}
        maxSize={600}
        groupResizeBehavior="preserve-pixel-size"
        disabled={isDisabled}
        collapsible
        collapsedSize={COLLAPSED_WIDTH}
        onResize={(size, _id, previous) => {
          if (!isAssistantSidebarOpen) {
            if (!isTransitioningRef.current && size.inPixels > COLLAPSED_WIDTH + 1) {
              panelRef.current?.collapse();
            }
            return;
          }
          if (size.inPixels > COLLAPSED_WIDTH + 1) expandedWidthRef.current = size.inPixels;
          else if (previous && previous.inPixels > COLLAPSED_WIDTH + 1) {
            closedByDragRef.current = true;
            if (isPointerDraggingRef.current) {
              setIsDragClosing(true);
            }
            closeAssistantSidebar();
          }
        }}
      >
        <div
          ref={contentRef}
          className="right-sidebar-panel"
          data-open={isAssistantSidebarOpen}
        >
          <div className="right-sidebar-panel-content">{children}</div>
        </div>
      </Panel>
    </>
  );
}
