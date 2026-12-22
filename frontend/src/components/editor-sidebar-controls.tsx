import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { usePanelRef } from "react-resizable-panels";

function createOpenStore(initialValue: boolean) {
  let value = initialValue;
  const listeners = new Set<() => void>();

  return {
    get: () => value,
    set: (next: boolean) => {
      if (value === next) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useEditorSidebarControls() {
  const panelRef = usePanelRef();
  const expandedWidthRef = useRef(300);
  const isLeftTransitioningRef = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const transitionCleanupRef = useRef<(() => void) | null>(null);
  const openStoreRef = useRef<ReturnType<typeof createOpenStore> | null>(null);
  if (openStoreRef.current === null) {
    openStoreRef.current = createOpenStore(true);
  }
  const openStore = openStoreRef.current;
  const frameRef = useRef<number | null>(null);
  const timeoutRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
      transitionCleanupRef.current?.();
      const panelElement = contentRef.current?.closest<HTMLElement>("[data-panel]");
      const groupElement = panelElement?.parentElement;
      if (groupElement) delete groupElement.dataset.leftTransitioning;
      contentRef.current?.style.removeProperty("width");
    },
    [],
  );

  const onLeftResize = useCallback(
    (size: { inPixels: number }) => {
      if (isLeftTransitioningRef.current) return;
      if (size.inPixels > 1) expandedWidthRef.current = size.inPixels;
      openStore.set(size.inPixels > 1);
    },
    [openStore],
  );

  const toggleLeft = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    transitionCleanupRef.current?.();
    isLeftTransitioningRef.current = true;
    const contentElement = contentRef.current;
    const panelElement = contentElement?.closest<HTMLElement>("[data-panel]");
    const groupElement = panelElement?.parentElement;
    if (groupElement) groupElement.dataset.leftTransitioning = "true";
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
      if (groupElement) delete groupElement.dataset.leftTransitioning;
      contentElement?.style.removeProperty("width");
      openStore.set(isOpen);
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
      openStore.set(!panel.isCollapsed());
      timeoutRef.current = window.setTimeout(
        finishTransition,
        window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 50 : 1500,
      );
    });
  }, [openStore, panelRef]);

  return useMemo(
    () => ({
      panelRef,
      contentRef,
      getIsLeftOpen: openStore.get,
      subscribeLeftOpen: openStore.subscribe,
      onLeftResize,
      toggleLeft,
    }),
    [onLeftResize, openStore, panelRef, toggleLeft],
  );
}

export type EditorSidebarControls = ReturnType<typeof useEditorSidebarControls>;

export function useLeftSidebarOpen(controls: EditorSidebarControls | null): boolean {
  const subscribe = useCallback(
    (listener: () => void) => (controls ? controls.subscribeLeftOpen(listener) : () => {}),
    [controls],
  );
  const getSnapshot = useCallback(() => (controls ? controls.getIsLeftOpen() : false), [controls]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export const EditorSidebarControlsContext = createContext<EditorSidebarControls | null>(null);

export function useEditorSidebarControlsContext() {
  return useContext(EditorSidebarControlsContext);
}
