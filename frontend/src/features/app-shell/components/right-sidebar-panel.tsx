import { useEffect, useRef, useState, type ReactNode } from "react";
import { Panel, Separator, usePanelRef } from "react-resizable-panels";

import { useAppShell, useAssistantSidebarOpen } from "./app-shell-context";

interface RightSidebarPanelProps {
  id: string;
  children: ReactNode;
}

const COLLAPSED_WIDTH = 0;

export function RightSidebarPanel({ id, children }: RightSidebarPanelProps) {
  const { closeAssistantSidebar } = useAppShell();
  const isAssistantSidebarOpen = useAssistantSidebarOpen();
  const panelRef = usePanelRef();
  const contentRef = useRef<HTMLDivElement>(null);
  const expandedWidthRef = useRef(500);
  const previousOpenRef = useRef(isAssistantSidebarOpen);
  const isAssistantSidebarOpenRef = useRef(isAssistantSidebarOpen);
  isAssistantSidebarOpenRef.current = isAssistantSidebarOpen;
  const isTransitioningRef = useRef(false);
  const closedByDragRef = useRef(false);
  const [isDragClosing, setIsDragClosing] = useState(false);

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
    const panelElement = contentRef.current?.closest<HTMLElement>("[data-panel]");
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
      if (panelElement) delete panelElement.dataset.sidebarTransitioning;
      panel.collapse();
      const frame = window.requestAnimationFrame(() => {
        if (!isAssistantSidebarOpenRef.current && !panel.isCollapsed()) panel.collapse();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }
    isTransitioningRef.current = true;
    if (panelElement) {
      panelElement.dataset.sidebarWidth = String(expandedWidthRef.current);
      panelElement.dataset.sidebarTransitioning = "true";
    }
    const frame = window.requestAnimationFrame(resizePanel);
    const timeout = window.setTimeout(() => {
      isTransitioningRef.current = false;
      if (panelElement) delete panelElement.dataset.sidebarTransitioning;
    }, 280);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
      isTransitioningRef.current = false;
      if (panelElement) delete panelElement.dataset.sidebarTransitioning;
    };
  }, [isAssistantSidebarOpen, panelRef]);

  const isDisabled = !isAssistantSidebarOpen && !isDragClosing;

  return (
    <>
      <Separator
        className="resize-handle right-sidebar-separator"
        disabled={isDisabled}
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
            setIsDragClosing(true);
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
