import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePanelRef } from "react-resizable-panels";

export function useEditorSidebarControls() {
  const panelRef = usePanelRef();
  const expandedWidthRef = useRef(300);
  const isLeftTransitioningRef = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const transitionCleanupRef = useRef<(() => void) | null>(null);
  const [isLeftOpen, setIsLeftOpen] = useState(true);
  const frameRef = useRef<number | null>(null);
  const timeoutRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
      transitionCleanupRef.current?.();
      const panelElement = contentRef.current?.closest<HTMLElement>("[data-panel]");
      if (panelElement) delete panelElement.dataset.sidebarTransitioning;
      contentRef.current?.style.removeProperty("width");
    },
    [],
  );

  const onLeftResize = useCallback((size: { inPixels: number }) => {
    if (isLeftTransitioningRef.current) return;
    if (size.inPixels > 1) expandedWidthRef.current = size.inPixels;
    setIsLeftOpen(size.inPixels > 1);
  }, []);

  const toggleLeft = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    transitionCleanupRef.current?.();
    isLeftTransitioningRef.current = true;
    const contentElement = contentRef.current;
    const panelElement = contentElement?.closest<HTMLElement>("[data-panel]");
    if (panelElement) panelElement.dataset.sidebarTransitioning = "true";
    if (contentElement) contentElement.style.width = `${expandedWidthRef.current}px`;
    const finishTransition = () => {
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
      transitionCleanupRef.current?.();
      transitionCleanupRef.current = null;
      const isOpen = !panel.isCollapsed();
      const width = panel.getSize().inPixels;
      if (isOpen && width > 1) expandedWidthRef.current = width;
      isLeftTransitioningRef.current = false;
      if (panelElement) delete panelElement.dataset.sidebarTransitioning;
      contentElement?.style.removeProperty("width");
      setIsLeftOpen(isOpen);
    };
    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target === panelElement && event.propertyName === "flex-grow") finishTransition();
    };
    panelElement?.addEventListener("transitionend", handleTransitionEnd);
    transitionCleanupRef.current = () =>
      panelElement?.removeEventListener("transitionend", handleTransitionEnd);
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      if (panel.isCollapsed()) panel.expand();
      else panel.collapse();
      setIsLeftOpen(!panel.isCollapsed());
      timeoutRef.current = window.setTimeout(
        finishTransition,
        window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 50 : 1500,
      );
    });
  }, [panelRef]);

  return useMemo(
    () => ({
      panelRef,
      contentRef,
      isLeftOpen,
      onLeftResize,
      toggleLeft,
    }),
    [isLeftOpen, onLeftResize, panelRef, toggleLeft],
  );
}

export const EditorSidebarControlsContext = createContext<ReturnType<
  typeof useEditorSidebarControls
> | null>(null);

export function useEditorSidebarControlsContext() {
  return useContext(EditorSidebarControlsContext);
}
