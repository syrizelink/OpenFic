import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { Box, Text } from "@radix-ui/themes";
import {
  AtSign,
  ArrowDownToLine,
  ArrowUpToLine,
  Check,
  Copy,
  Download,
  ExternalLink,
  ListChecks,
  ListEnd,
  ListX,
  MoveRight,
  Pencil,
  Trash2,
  X,
} from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
} from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { GroupedVirtuoso, type GroupedVirtuosoHandle, type ScrollerProps } from "react-virtuoso";
import { useShallow } from "zustand/react/shallow";

import "./grouped-volume-list.css";
import { ContextMenu, type ContextMenuItem } from "@/components";
import { buildChapterMentionTag } from "@/features/assistant/lib/mention-text";
import { usePluginMenuItems } from "@/features/plugins/menu-items";
import type { SummaryStatusItem } from "@/lib/api-client";
import type {
  ChapterListItem as ChapterListItemData,
  VolumeWithChapters,
} from "@/lib/chapter.types";

import {
  CHAPTER_LIST_ITEM_HEIGHT,
  getAutoScrollSpeed,
  getChapterDragGroupContentTop,
  getChapterDragOffset,
  getChapterDragTargetIndex,
} from "../lib/chapter-list-drag";
import { useWritingStore } from "../store/use-writing-store";
import { ChapterListItem, DraggableChapterListItem } from "./chapter-list-item";
import {
  resolveInitialCurrentChapterNavigation,
  resolveGroupedVolumeListScrollRequest,
  type GroupedVolumeListScrollRequest,
  type GroupedVolumeListScrollTarget,
} from "./grouped-volume-list-focus";
import {
  buildGroupedVolumeListModel,
  getCollapseScrollGroupIndex,
  getGroupedVolumeListStructureSignature,
  shouldAnchorCollapsedGroupScroll,
  type GroupedVolumeListItem,
} from "./grouped-volume-list-model";
import {
  type BottomAnchoredScrollAdjustment,
  getBottomAnchoredScrollAdjustmentForShrink,
  type GroupedVolumeListViewportMetrics,
} from "./grouped-volume-list-scroll";
import { VolumeHeader } from "./volume-header";

const SCROLLBAR_HIDE_DELAY = 5000;
const SCROLLBAR_HOT_ZONE_WIDTH = 20;
const SCROLLBAR_MIN_THUMB_HEIGHT = 28;
const SCROLLBAR_REFRESH_EVENT = "grouped-volume-list-scrollbar-refresh";
const EMPTY_DRAG_ORDER_MAP: Readonly<Record<string, number>> = Object.freeze({});
const VIRTUOSO_FALLBACK_MEASURE_HEIGHT = 1;
const CHAPTER_LIST_VIRTUAL_OVERSCAN = 320;

function isLastChapterInVolume(items: GroupedVolumeListItem[], index: number): boolean {
  const item = items[index];
  if (!item || item.type !== "chapter") return false;

  const nextItem = items[index + 1];
  return !nextItem || nextItem.type !== "chapter" || nextItem.volumeId !== item.volumeId;
}

function assignForwardedRef<T>(ref: ForwardedRef<T>, value: T | null) {
  if (typeof ref === "function") {
    ref(value);
    return;
  }
  if (ref) {
    ref.current = value;
  }
}

const GroupedVolumeListScroller = forwardRef<HTMLDivElement, ScrollerProps>(
  function GroupedVolumeListScroller({ children, style, ...props }, forwardedRef) {
    const scrollerRef = useRef<HTMLDivElement | null>(null);
    const thumbRef = useRef<HTMLDivElement | null>(null);

    const setScrollerRef = useCallback(
      (node: HTMLDivElement | null) => {
        scrollerRef.current = node;
        assignForwardedRef(forwardedRef, node);
      },
      [forwardedRef],
    );

    useEffect(() => {
      const scroller = scrollerRef.current;
      const thumb = thumbRef.current;
      if (!scroller || !thumb) {
        return;
      }

      let hideTimer: ReturnType<typeof setTimeout> | null = null;
      let animationFrame: number | null = null;
      let isHoveringScrollbarZone = false;
      let dragState: {
        startY: number;
        startScrollTop: number;
        maxScrollTop: number;
        trackTravel: number;
      } | null = null;

      const clearHideTimer = () => {
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
      };

      let lastScrollable = false;
      let lastThumbHeight = -1;
      let lastThumbOffset = -1;

      const updateThumb = () => {
        const clientHeight = scroller.clientHeight;
        const scrollHeight = scroller.scrollHeight;
        const scrollTop = scroller.scrollTop;
        const maxScrollTop = scrollHeight - clientHeight;
        if (clientHeight <= 0 || maxScrollTop <= 1) {
          if (!lastScrollable && lastThumbHeight === 0 && lastThumbOffset === 0) {
            return;
          }
          lastScrollable = false;
          lastThumbHeight = 0;
          lastThumbOffset = 0;
          thumb.classList.remove("is-scrollable", "is-visible");
          thumb.style.height = "0px";
          thumb.style.transform = "translate3d(0, 0, 0)";
          return;
        }

        const thumbHeight = Math.max(
          SCROLLBAR_MIN_THUMB_HEIGHT,
          Math.round((clientHeight / scrollHeight) * clientHeight),
        );
        const trackTravel = Math.max(1, clientHeight - thumbHeight);
        const thumbTop = (scrollTop / maxScrollTop) * trackTravel;
        const thumbOffset = scrollTop + thumbTop;

        if (
          lastScrollable &&
          lastThumbHeight === thumbHeight &&
          Math.abs(lastThumbOffset - thumbOffset) < 0.5
        ) {
          return;
        }
        lastScrollable = true;
        lastThumbHeight = thumbHeight;
        lastThumbOffset = thumbOffset;

        thumb.classList.add("is-scrollable");
        thumb.style.height = `${thumbHeight}px`;
        thumb.style.transform = `translate3d(0, ${thumbOffset}px, 0)`;
      };

      const scheduleThumbUpdate = () => {
        if (animationFrame !== null) {
          return;
        }
        animationFrame = window.requestAnimationFrame(() => {
          animationFrame = null;
          updateThumb();
        });
      };

      const observeMeasuredElements = () => {
        const measuredElements = scroller.querySelectorAll(
          '[data-testid="virtuoso-item-list"], [data-testid="virtuoso-top-item-list"], [data-viewport-type]',
        );
        measuredElements.forEach((element) => resizeObserver.observe(element));
      };

      const showScrollbar = () => {
        thumb.classList.add("is-visible");
        scheduleThumbUpdate();
      };

      const scheduleHideScrollbar = () => {
        clearHideTimer();
        hideTimer = setTimeout(() => {
          if (!isHoveringScrollbarZone && !dragState) {
            thumb.classList.remove("is-visible");
          }
        }, SCROLLBAR_HIDE_DELAY);
      };

      const handleScroll = () => {
        showScrollbar();
        scheduleHideScrollbar();
      };

      const handleScrollbarRefresh = () => {
        observeMeasuredElements();
        updateThumb();
        scheduleThumbUpdate();
      };

      const handleMouseMove = (event: MouseEvent) => {
        const rect = scroller.getBoundingClientRect();
        const isInScrollbarZone = event.clientX >= rect.right - SCROLLBAR_HOT_ZONE_WIDTH;

        if (isInScrollbarZone) {
          isHoveringScrollbarZone = true;
          showScrollbar();
          clearHideTimer();
          return;
        }

        if (isHoveringScrollbarZone) {
          isHoveringScrollbarZone = false;
          scheduleHideScrollbar();
        }
      };

      const handleMouseLeave = () => {
        isHoveringScrollbarZone = false;
        scheduleHideScrollbar();
      };

      const handlePointerDown = (event: PointerEvent) => {
        if (!thumb.classList.contains("is-scrollable")) {
          return;
        }

        event.preventDefault();
        const maxScrollTop = scroller.scrollHeight - scroller.clientHeight;
        dragState = {
          startY: event.clientY,
          startScrollTop: scroller.scrollTop,
          maxScrollTop,
          trackTravel: Math.max(1, scroller.clientHeight - thumb.offsetHeight),
        };
        thumb.setPointerCapture(event.pointerId);
        showScrollbar();
        clearHideTimer();
      };

      const handlePointerMove = (event: PointerEvent) => {
        if (!dragState) {
          return;
        }

        event.preventDefault();
        const scrollDelta =
          ((event.clientY - dragState.startY) / dragState.trackTravel) * dragState.maxScrollTop;
        scroller.scrollTop = Math.min(
          dragState.maxScrollTop,
          Math.max(0, dragState.startScrollTop + scrollDelta),
        );
        showScrollbar();
      };

      const handlePointerUp = (event: PointerEvent) => {
        if (!dragState) {
          return;
        }

        dragState = null;
        if (thumb.hasPointerCapture(event.pointerId)) {
          thumb.releasePointerCapture(event.pointerId);
        }
        scheduleHideScrollbar();
      };

      const resizeObserver = new ResizeObserver(scheduleThumbUpdate);
      resizeObserver.observe(scroller);
      const mutationObserver = new MutationObserver((mutations) => {
        if (mutations.every((mutation) => mutation.target === thumb)) {
          return;
        }
        scheduleThumbUpdate();
      });
      mutationObserver.observe(scroller, {
        attributes: true,
        attributeFilter: ["style", "class"],
        childList: true,
        subtree: true,
      });
      observeMeasuredElements();

      updateThumb();
      scroller.addEventListener("scroll", handleScroll, { passive: true });
      scroller.addEventListener(SCROLLBAR_REFRESH_EVENT, handleScrollbarRefresh);
      scroller.addEventListener("mousemove", handleMouseMove);
      scroller.addEventListener("mouseleave", handleMouseLeave);
      thumb.addEventListener("pointerdown", handlePointerDown);
      thumb.addEventListener("pointermove", handlePointerMove);
      thumb.addEventListener("pointerup", handlePointerUp);
      thumb.addEventListener("pointercancel", handlePointerUp);

      return () => {
        clearHideTimer();
        if (animationFrame !== null) {
          window.cancelAnimationFrame(animationFrame);
        }
        mutationObserver.disconnect();
        resizeObserver.disconnect();
        scroller.removeEventListener("scroll", handleScroll);
        scroller.removeEventListener(SCROLLBAR_REFRESH_EVENT, handleScrollbarRefresh);
        scroller.removeEventListener("mousemove", handleMouseMove);
        scroller.removeEventListener("mouseleave", handleMouseLeave);
        thumb.removeEventListener("pointerdown", handlePointerDown);
        thumb.removeEventListener("pointermove", handlePointerMove);
        thumb.removeEventListener("pointerup", handlePointerUp);
        thumb.removeEventListener("pointercancel", handlePointerUp);
      };
    }, []);

    return (
      <div
        {...props}
        ref={setScrollerRef}
        className="grouped-volume-list-scroller"
        style={style}
      >
        {children}
        <div
          ref={thumbRef}
          className="grouped-volume-list-scrollbar-thumb"
        />
      </div>
    );
  },
);

const GROUPED_VOLUME_LIST_COMPONENTS = {
  Scroller: GroupedVolumeListScroller,
};

function VirtuosoFallbackMeasuredItem() {
  return (
    <Box
      aria-hidden="true"
      style={{
        minHeight: VIRTUOSO_FALLBACK_MEASURE_HEIGHT,
        visibility: "hidden",
      }}
    />
  );
}

export type ChapterSelectionAction = "select" | "deselect" | "all" | "range" | "above" | "below";

interface GroupedVolumeListProps {
  projectId: string;
  volumes: VolumeWithChapters[];
  scrollRequest?: GroupedVolumeListScrollRequest | null;
  expandedVolumeIds: Set<string>;
  selectedVolumeId?: string | null;
  renamingVolumeId: string | null;
  isAgentLocked?: boolean;
  compact?: boolean;
  initialCurrentChapterNavigationKey?: string | null;
  summaryStatusMap?: Record<string, SummaryStatusItem>;
  onOpenSummary?: () => void;
  onToggleVolume: (volumeId: string) => void;
  onStartRenameVolume: (volumeId: string) => void;
  onRenameVolume: (volumeId: string, title: string) => void;
  onCancelRenameVolume: () => void;
  onEditVolumeDescription: (volume: VolumeWithChapters) => void;
  onCreateChapterInVolume: (volumeId: string) => void;
  onMoveVolumeUp: (volume: VolumeWithChapters) => void;
  onMoveVolumeDown: (volume: VolumeWithChapters) => void;
  onDeleteVolume: (volume: VolumeWithChapters) => void;
  onChapterSelect: (chapterId: string) => void;
  isSelectMode: boolean;
  selectedChapterIds: Set<string>;
  onToggleChapter: (chapterId: string) => void;
  onSelectionAction: (action: ChapterSelectionAction, chapterId: string) => void;
  onBatchMove: () => void;
  onBatchExport: () => void;
  onBatchDelete: () => void;
  isBatchPending: boolean;
  onOpenInNewTab: (chapterId: string, title: string) => void;
  onDuplicate: (chapterId: string, title: string) => void;
  onRenameChapter: (chapterId: string, title: string) => void;
  onMoveChapterToVolume: (chapter: ChapterListItemData) => void;
  onDeleteChapter: (chapter: ChapterListItemData) => void;
  onAddToConversation?: (markup: string) => void;
  onLockedAction?: () => void;
}

interface ChapterDragSession {
  volumeId: string;
  chapterIds: string[];
  activeIndex: number;
  groupContentTop: number | null;
}

interface ChapterDragState {
  volumeId: string;
  activeIndex: number;
  targetIndex: number;
}

export function GroupedVolumeList({
  projectId,
  volumes,
  scrollRequest = null,
  expandedVolumeIds,
  selectedVolumeId = null,
  renamingVolumeId,
  isAgentLocked = false,
  compact = false,
  initialCurrentChapterNavigationKey = null,
  summaryStatusMap = {},
  onOpenSummary,
  onToggleVolume,
  onStartRenameVolume,
  onRenameVolume,
  onCancelRenameVolume,
  onEditVolumeDescription,
  onCreateChapterInVolume,
  onMoveVolumeUp,
  onMoveVolumeDown,
  onDeleteVolume,
  onChapterSelect,
  isSelectMode,
  selectedChapterIds,
  onToggleChapter,
  onSelectionAction,
  onBatchMove,
  onBatchExport,
  onBatchDelete,
  isBatchPending,
  onOpenInNewTab,
  onDuplicate,
  onRenameChapter,
  onMoveChapterToVolume,
  onDeleteChapter,
  onAddToConversation,
  onLockedAction,
}: GroupedVolumeListProps) {
  const { t } = useTranslation();
  const canDeleteVolume = volumes.length > 1;
  const { currentChapterId, isDragMode, dragOrderMap, reorderChapters } = useWritingStore(
    useShallow((state) => ({
      currentChapterId: state.currentChapterId,
      isDragMode: state.isDragMode,
      dragOrderMap: state.isDragMode ? state.dragOrderMap : EMPTY_DRAG_ORDER_MAP,
      reorderChapters: state.reorderChapters,
    })),
  );

  const virtuosoRef = useRef<GroupedVirtuosoHandle>(null);
  const scrollerElementRef = useRef<HTMLElement | null>(null);
  const pendingCollapseScrollGroupIndexRef = useRef<number | null>(null);
  const isAtBottomRef = useRef(false);
  const previousViewportMetricsRef = useRef<GroupedVolumeListViewportMetrics | null>(null);
  const lastHandledScrollRequestKeyRef = useRef<string | null>(null);
  const lastAutoScrolledChapterKeyRef = useRef<string | null>(null);
  const lastHandledInitialCurrentChapterNavigationKeyRef = useRef<string | null>(null);
  const dragSessionRef = useRef<ChapterDragSession | null>(null);
  const dragTargetIndexRef = useRef<number | null>(null);
  const lastDragClientYRef = useRef(0);
  const autoScrollFrameRef = useRef<number | null>(null);
  const autoScrollSpeedRef = useRef(0);
  const [measuredProjectId, setMeasuredProjectId] = useState<string | null>(null);
  const [contextMenuPos, setContextMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [contextMenuChapterId, setContextMenuChapterId] = useState<string | null>(null);
  const pluginMenuItems = usePluginMenuItems(
    contextMenuChapterId && !isAgentLocked && !isSelectMode
      ? { kind: "menu.chapter", ids: [contextMenuChapterId], projectId }
      : null,
  );
  const [contextMenuChapterTitle, setContextMenuChapterTitle] = useState<string | null>(null);
  const [renamingChapterId, setRenamingChapterId] = useState<string | null>(null);
  const [activeChapterId, setActiveChapterId] = useState<string | null>(null);
  const [dragState, setDragState] = useState<ChapterDragState | null>(null);

  const listModel = useMemo(
    () =>
      buildGroupedVolumeListModel({
        volumes,
        expandedVolumeIds,
        chapterOrderMap: isDragMode ? dragOrderMap : undefined,
      }),
    [dragOrderMap, expandedVolumeIds, isDragMode, volumes],
  );
  const activeChapter = useMemo(
    () => (activeChapterId ? (listModel.chapterById.get(activeChapterId) ?? null) : null),
    [activeChapterId, listModel.chapterById],
  );
  const activeChapterScrollIndex = activeChapter
    ? listModel.getChapterScrollIndex(activeChapter.id)
    : undefined;
  const isActiveChapterLastInVolume =
    activeChapterScrollIndex !== undefined &&
    isLastChapterInVolume(listModel.items, activeChapterScrollIndex);
  const structureSignature = useMemo(
    () => getGroupedVolumeListStructureSignature(volumes, expandedVolumeIds),
    [expandedVolumeIds, volumes],
  );
  const viewportMetrics = useMemo<GroupedVolumeListViewportMetrics>(
    () => ({
      groupCount: volumes.length,
      itemCount: listModel.items.length,
      visibleRowCount: volumes.length + listModel.items.length,
    }),
    [listModel.items.length, volumes.length],
  );
  const groupCountsSignature = listModel.groupCounts.join(",");
  const previousStructureSignatureRef = useRef<string | null>(null);
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
  );

  const handleScrollerRef = useCallback((ref: HTMLElement | Window | null) => {
    scrollerElementRef.current = ref instanceof HTMLElement ? ref : null;
  }, []);

  const refreshScrollbar = useCallback(() => {
    const scroller = scrollerElementRef.current;
    if (!scroller) {
      return;
    }

    scroller.dispatchEvent(new Event(SCROLLBAR_REFRESH_EVENT));
    window.requestAnimationFrame(() => {
      scroller.dispatchEvent(new Event(SCROLLBAR_REFRESH_EVENT));
    });
  }, []);

  const handleAtBottomStateChange = useCallback((atBottom: boolean) => {
    isAtBottomRef.current = atBottom;
  }, []);

  const markListMeasured = useCallback(() => {
    refreshScrollbar();
    setMeasuredProjectId((current) => (current === projectId ? current : projectId));
  }, [projectId, refreshScrollbar]);

  const applyScrollTarget = useCallback(
    (target: GroupedVolumeListScrollTarget | BottomAnchoredScrollAdjustment) => {
      if (target.type === "chapter") {
        if ("onlyIfNeeded" in target && target.onlyIfNeeded && scrollerElementRef.current) {
          const scroller = scrollerElementRef.current;
          const rowEl = scroller.querySelector<HTMLElement>(
            `[data-testid="virtuoso-item-list"] [data-item-index="${target.index}"][data-item-group-index]`,
          );
          if (rowEl) {
            const scrollerRect = scroller.getBoundingClientRect();
            const rowRect = rowEl.getBoundingClientRect();
            const topSafe = scrollerRect.top + 48;
            const bottomSafe = scrollerRect.bottom - 24;
            if (rowRect.top >= topSafe && rowRect.bottom <= bottomSafe) {
              return;
            }
          }
        }
        const align = "align" in target ? target.align : "end";
        const behavior = "behavior" in target ? target.behavior : "auto";
        virtuosoRef.current?.scrollToIndex({
          index: target.index,
          align,
          behavior,
        });
        return;
      }

      if (target.type === "group") {
        const align = "align" in target ? target.align : "end";
        const behavior = "behavior" in target ? target.behavior : "auto";
        virtuosoRef.current?.scrollToIndex({
          groupIndex: target.groupIndex,
          align,
          behavior,
        });
        return;
      }

      virtuosoRef.current?.scrollTo({ top: 0, behavior: "auto" });
      if (scrollerElementRef.current) {
        scrollerElementRef.current.scrollTop = 0;
      }
    },
    [],
  );

  const getStickyGroupIndex = useCallback(() => {
    const stickyGroup = scrollerElementRef.current?.querySelector<HTMLElement>(
      '[data-testid="virtuoso-top-item-list"] [data-item-index]',
    );
    const rawIndex = stickyGroup?.dataset.itemIndex;
    if (!rawIndex) {
      return undefined;
    }

    const index = Number.parseInt(rawIndex, 10);
    return Number.isNaN(index) ? undefined : index;
  }, []);

  const getRegularGroupTop = useCallback((groupIndex: number) => {
    return scrollerElementRef.current
      ?.querySelector<HTMLElement>(
        `[data-testid="virtuoso-item-list"] [data-item-index="${groupIndex}"]:not([data-item-group-index])`,
      )
      ?.getBoundingClientRect().top;
  }, []);

  const scrollCollapsedGroupIntoView = useCallback((groupIndex: number) => {
    if (groupIndex <= 0) {
      virtuosoRef.current?.scrollTo({ top: 0, behavior: "auto" });
      if (scrollerElementRef.current) {
        scrollerElementRef.current.scrollTop = 0;
      }
      return true;
    }

    const scroller = scrollerElementRef.current;
    const groupElement = scroller?.querySelector<HTMLElement>(
      `[data-testid="virtuoso-item-list"] [data-item-index="${groupIndex}"]:not([data-item-group-index])`,
    );

    if (scroller && groupElement) {
      const scrollerRect = scroller.getBoundingClientRect();
      const groupRect = groupElement.getBoundingClientRect();
      scroller.scrollTo({
        top: Math.max(0, scroller.scrollTop + groupRect.top - scrollerRect.top),
        behavior: "auto",
      });
      return true;
    }

    return false;
  }, []);

  const currentChapterScrollKey = useMemo(() => {
    if (!projectId || !currentChapterId) {
      return null;
    }

    return `${projectId}:${currentChapterId}`;
  }, [currentChapterId, projectId]);

  useEffect(() => {
    if (measuredProjectId !== projectId) {
      return;
    }

    if (!currentChapterScrollKey || !initialCurrentChapterNavigationKey) {
      return;
    }

    if (
      lastHandledInitialCurrentChapterNavigationKeyRef.current ===
      initialCurrentChapterNavigationKey
    ) {
      return;
    }

    if (
      scrollRequest?.type === "chapter" &&
      scrollRequest.chapterId === currentChapterId &&
      lastHandledScrollRequestKeyRef.current !== scrollRequest.key
    ) {
      return;
    }

    const navigation = resolveInitialCurrentChapterNavigation({
      initialNavigationKey: initialCurrentChapterNavigationKey,
      volumes,
      expandedVolumeIds,
      currentChapterId,
      getChapterScrollIndex: listModel.getChapterScrollIndex,
    });

    if (!navigation || navigation.type === "expand-volume") {
      return;
    }

    const frameIds: number[] = [];
    frameIds.push(
      window.requestAnimationFrame(() => {
        applyScrollTarget(navigation);
        refreshScrollbar();
        frameIds.push(window.requestAnimationFrame(refreshScrollbar));
        lastAutoScrolledChapterKeyRef.current = currentChapterScrollKey;
        lastHandledInitialCurrentChapterNavigationKeyRef.current =
          initialCurrentChapterNavigationKey;
      }),
    );

    return () => {
      for (const frameId of frameIds) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [
    applyScrollTarget,
    currentChapterId,
    currentChapterScrollKey,
    expandedVolumeIds,
    initialCurrentChapterNavigationKey,
    listModel,
    measuredProjectId,
    projectId,
    refreshScrollbar,
    scrollRequest,
    volumes,
  ]);

  useLayoutEffect(() => {
    if (measuredProjectId !== projectId) {
      return;
    }

    if (!scrollRequest || lastHandledScrollRequestKeyRef.current === scrollRequest.key) {
      return;
    }

    const target = resolveGroupedVolumeListScrollRequest({
      request: scrollRequest,
      volumes,
      getChapterScrollIndex: listModel.getChapterScrollIndex,
    });
    if (!target) {
      return;
    }

    const frameIds: number[] = [];
    frameIds.push(
      window.requestAnimationFrame(() => {
        applyScrollTarget(target);
        if (!scrollRequest.onlyIfNeeded) {
          refreshScrollbar();
          frameIds.push(window.requestAnimationFrame(refreshScrollbar));
        }
        lastHandledScrollRequestKeyRef.current = scrollRequest.key;
        if (scrollRequest.type === "chapter" && currentChapterScrollKey) {
          lastAutoScrolledChapterKeyRef.current = currentChapterScrollKey;
        }
      }),
    );

    return () => {
      for (const frameId of frameIds) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [
    applyScrollTarget,
    currentChapterScrollKey,
    listModel,
    measuredProjectId,
    projectId,
    refreshScrollbar,
    scrollRequest,
    volumes,
  ]);

  useLayoutEffect(() => {
    const previousSignature = previousStructureSignatureRef.current;
    const previousViewportMetrics = previousViewportMetricsRef.current;
    previousStructureSignatureRef.current = structureSignature;
    previousViewportMetricsRef.current = viewportMetrics;

    if (!previousSignature || previousSignature === structureSignature) {
      return;
    }

    refreshScrollbar();
    const adjustment = getBottomAnchoredScrollAdjustmentForShrink({
      previousMetrics: previousViewportMetrics,
      nextMetrics: viewportMetrics,
      wasAtBottom: isAtBottomRef.current,
    });
    if (!adjustment) {
      return;
    }

    const frameIds: number[] = [];
    frameIds.push(
      window.requestAnimationFrame(() => {
        applyScrollTarget(adjustment);
        refreshScrollbar();
        frameIds.push(window.requestAnimationFrame(refreshScrollbar));
      }),
    );

    return () => {
      for (const frameId of frameIds) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [applyScrollTarget, refreshScrollbar, structureSignature, viewportMetrics]);

  useLayoutEffect(() => {
    const groupIndex = pendingCollapseScrollGroupIndexRef.current;
    if (groupIndex === null) {
      return;
    }

    const frameIds: number[] = [];
    let attempts = 0;

    const run = () => {
      attempts += 1;
      const completed = scrollCollapsedGroupIntoView(groupIndex);
      if (completed || attempts >= 3) {
        pendingCollapseScrollGroupIndexRef.current = null;
      }
    };

    run();
    frameIds.push(
      window.requestAnimationFrame(() => {
        run();
        frameIds.push(window.requestAnimationFrame(run));
      }),
    );

    return () => {
      for (const frameId of frameIds) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [groupCountsSignature, scrollCollapsedGroupIntoView]);

  const handleToggleVolume = useCallback(
    (volumeId: string) => {
      const groupIndex = getCollapseScrollGroupIndex({
        volumes,
        expandedVolumeIds,
        volumeId,
      });

      if (typeof groupIndex === "number") {
        const scroller = scrollerElementRef.current;
        const shouldAnchor = shouldAnchorCollapsedGroupScroll({
          groupIndex,
          stickyGroupIndex: getStickyGroupIndex(),
          groupTop: getRegularGroupTop(groupIndex),
          viewportTop: scroller?.getBoundingClientRect().top ?? 0,
        });
        pendingCollapseScrollGroupIndexRef.current = shouldAnchor ? groupIndex : null;
      }

      onToggleVolume(volumeId);
    },
    [expandedVolumeIds, getRegularGroupTop, getStickyGroupIndex, onToggleVolume, volumes],
  );

  const stopAutoScroll = useCallback(() => {
    autoScrollSpeedRef.current = 0;
    if (autoScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = null;
    }
  }, []);

  const clearDragState = useCallback(() => {
    setActiveChapterId(null);
    dragTargetIndexRef.current = null;
    dragSessionRef.current = null;
    setDragState(null);
  }, []);

  const updateDragTargetIndex = useCallback((targetIndex: number) => {
    if (dragTargetIndexRef.current === targetIndex) return;

    dragTargetIndexRef.current = targetIndex;
    setDragState((current) => {
      if (!current || current.targetIndex === targetIndex) return current;
      return { ...current, targetIndex };
    });
  }, []);

  const getCurrentDragTargetIndex = useCallback((clientY: number) => {
    const session = dragSessionRef.current;
    const scroller = scrollerElementRef.current;
    if (!session || session.groupContentTop === null || !scroller) return null;

    return getChapterDragTargetIndex({
      containerTop: scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
      clientY,
      groupContentTop: session.groupContentTop,
      itemCount: session.chapterIds.length,
    });
  }, []);

  const restrictToChapterVolume = useCallback<Modifier>(({ transform, activeNodeRect }) => {
    const session = dragSessionRef.current;
    const scroller = scrollerElementRef.current;
    if (!session || session.groupContentTop === null || !scroller || !activeNodeRect) {
      return transform;
    }

    const groupTop =
      scroller.getBoundingClientRect().top + session.groupContentTop - scroller.scrollTop;
    const groupBottom = groupTop + session.chapterIds.length * CHAPTER_LIST_ITEM_HEIGHT;
    return {
      ...transform,
      y: Math.max(
        groupTop - activeNodeRect.top,
        Math.min(transform.y, groupBottom - activeNodeRect.height - activeNodeRect.top),
      ),
    };
  }, []);

  const startAutoScroll = useCallback(() => {
    if (autoScrollFrameRef.current !== null) return;

    const step = () => {
      autoScrollFrameRef.current = null;
      const scroller = scrollerElementRef.current;
      const speed = autoScrollSpeedRef.current;
      const session = dragSessionRef.current;
      if (!scroller || !session || session.groupContentTop === null || speed === 0) return;

      const maxScrollTop = scroller.scrollHeight - scroller.clientHeight;
      const groupBottom =
        session.groupContentTop + session.chapterIds.length * CHAPTER_LIST_ITEM_HEIGHT;
      const nextScrollTop =
        speed < 0
          ? Math.min(
              scroller.scrollTop,
              Math.max(0, session.groupContentTop, scroller.scrollTop + speed),
            )
          : Math.max(
              scroller.scrollTop,
              Math.min(
                maxScrollTop,
                groupBottom - scroller.clientHeight,
                scroller.scrollTop + speed,
              ),
            );
      if (nextScrollTop === scroller.scrollTop) {
        autoScrollSpeedRef.current = 0;
        return;
      }

      scroller.scrollTop = nextScrollTop;
      const targetIndex = getCurrentDragTargetIndex(lastDragClientYRef.current);
      if (targetIndex !== null) {
        updateDragTargetIndex(targetIndex);
      }
      autoScrollFrameRef.current = window.requestAnimationFrame(step);
    };

    autoScrollFrameRef.current = window.requestAnimationFrame(step);
  }, [getCurrentDragTargetIndex, updateDragTargetIndex]);

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      stopAutoScroll();

      const activeChapterId = String(event.active.id);
      const activeChapter = listModel.chapterById.get(activeChapterId);
      const activeIndex = listModel.chapterIndexById.get(activeChapterId);
      const initialRect = event.active.rect.current.initial;
      const scroller = scrollerElementRef.current;
      if (!activeChapter || activeIndex === undefined || !scroller) {
        clearDragState();
        return;
      }

      const chapterIds = listModel.items.flatMap((row) =>
        row.type === "chapter" && row.volumeId === activeChapter.volumeId ? [row.chapter.id] : [],
      );
      if (chapterIds.length === 0) {
        clearDragState();
        return;
      }

      const scrollerRect = scroller.getBoundingClientRect();
      dragSessionRef.current = {
        volumeId: activeChapter.volumeId,
        chapterIds,
        activeIndex,
        groupContentTop: getChapterDragGroupContentTop({
          containerTop: scrollerRect.top,
          scrollTop: scroller.scrollTop,
          initialTop: initialRect?.top ?? null,
          activeIndex,
        }),
      };
      dragTargetIndexRef.current = activeIndex;
      lastDragClientYRef.current = initialRect ? initialRect.top + initialRect.height / 2 : 0;
      setActiveChapterId(activeChapterId);
      setDragState({
        volumeId: activeChapter.volumeId,
        activeIndex,
        targetIndex: activeIndex,
      });
    },
    [clearDragState, listModel, stopAutoScroll],
  );

  const handleDragMove = useCallback(
    (event: DragMoveEvent) => {
      if (!dragSessionRef.current) return;

      const scroller = scrollerElementRef.current;
      const translatedRect = event.active.rect.current.translated;
      if (!scroller || !translatedRect) {
        stopAutoScroll();
        return;
      }

      const scrollerRect = scroller.getBoundingClientRect();
      const session = dragSessionRef.current;
      const initialRect = event.active.rect.current.initial;
      if (session && session.groupContentTop === null && initialRect) {
        session.groupContentTop = getChapterDragGroupContentTop({
          containerTop: scrollerRect.top,
          scrollTop: scroller.scrollTop,
          initialTop: initialRect.top,
          activeIndex: session.activeIndex,
        });
      }

      lastDragClientYRef.current = translatedRect.top + translatedRect.height / 2;
      const targetIndex = getCurrentDragTargetIndex(lastDragClientYRef.current);
      if (targetIndex !== null) {
        updateDragTargetIndex(targetIndex);
      }

      const speed = getAutoScrollSpeed({
        containerTop: scrollerRect.top,
        containerBottom: scrollerRect.bottom,
        itemTop: translatedRect.top,
        itemBottom: translatedRect.bottom,
      });
      autoScrollSpeedRef.current = speed;
      if (speed === 0) {
        stopAutoScroll();
        return;
      }
      startAutoScroll();
    },
    [getCurrentDragTargetIndex, startAutoScroll, stopAutoScroll, updateDragTargetIndex],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      stopAutoScroll();
      const session = dragSessionRef.current;
      const activeChapterId = String(event.active.id);
      const newIndex = dragTargetIndexRef.current;
      if (isAgentLocked || !session || session.groupContentTop === null || newIndex === null) {
        if (isAgentLocked) onLockedAction?.();
        clearDragState();
        return;
      }

      const oldIndex = session.chapterIds.indexOf(activeChapterId);
      if (oldIndex === -1 || oldIndex !== session.activeIndex || oldIndex === newIndex) {
        clearDragState();
        return;
      }

      flushSync(() => {
        clearDragState();
        reorderChapters(oldIndex, newIndex, session.chapterIds);
      });
    },
    [clearDragState, isAgentLocked, onLockedAction, reorderChapters, stopAutoScroll],
  );

  const handleDragCancel = useCallback(() => {
    stopAutoScroll();
    clearDragState();
  }, [clearDragState, stopAutoScroll]);

  useEffect(() => {
    if (isDragMode) return;
    stopAutoScroll();
    clearDragState();
  }, [clearDragState, isDragMode, stopAutoScroll]);

  useEffect(
    () => () => {
      stopAutoScroll();
      clearDragState();
    },
    [clearDragState, stopAutoScroll],
  );

  const handleRequestContextMenu = useCallback(
    (chapterId: string, chapterTitle: string, position: { x: number; y: number }) => {
      if (isBatchPending) return;
      if (isAgentLocked && !isSelectMode) {
        onLockedAction?.();
        return;
      }
      setContextMenuPos(position);
      setContextMenuChapterId(chapterId);
      setContextMenuChapterTitle(chapterTitle);
    },
    [isAgentLocked, isBatchPending, isSelectMode, onLockedAction],
  );

  const handleLongPressStart = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    setContextMenuPos(null);
    setContextMenuChapterId(null);
    setContextMenuChapterTitle(null);
  }, []);

  const handleCloseContextMenu = useCallback(() => {
    setContextMenuPos(null);
    setContextMenuChapterId(null);
    setContextMenuChapterTitle(null);
  }, []);

  const handleOpenInNewTab = useCallback(
    (chapterId: string, title: string) => {
      if (isAgentLocked) {
        onLockedAction?.();
        return;
      }
      onOpenInNewTab(chapterId, title);
    },
    [isAgentLocked, onLockedAction, onOpenInNewTab],
  );

  const handleDuplicate = useCallback(
    (chapterId: string, title: string) => {
      if (isAgentLocked) {
        onLockedAction?.();
        return;
      }
      onDuplicate(chapterId, title);
    },
    [isAgentLocked, onDuplicate, onLockedAction],
  );

  const handleStartRename = useCallback(
    (chapterId: string) => {
      if (isAgentLocked) {
        onLockedAction?.();
        return;
      }
      setRenamingChapterId(chapterId);
    },
    [isAgentLocked, onLockedAction],
  );

  const handleRenameConfirm = useCallback(
    (chapterId: string, newTitle: string) => {
      onRenameChapter(chapterId, newTitle);
      setRenamingChapterId(null);
    },
    [onRenameChapter],
  );

  const handleRenameCancel = useCallback(() => {
    setRenamingChapterId(null);
  }, []);

  const handleDelete = useCallback(
    (chapterId: string) => {
      if (isAgentLocked) {
        onLockedAction?.();
        return;
      }
      const chapter = listModel.chapterById.get(chapterId);
      if (chapter) {
        onDeleteChapter(chapter);
      }
    },
    [isAgentLocked, listModel, onDeleteChapter, onLockedAction],
  );

  const handleMoveToVolume = useCallback(
    (chapterId: string) => {
      if (isAgentLocked) {
        onLockedAction?.();
        return;
      }
      const chapter = listModel.chapterById.get(chapterId);
      if (chapter) {
        onMoveChapterToVolume(chapter);
      }
    },
    [isAgentLocked, listModel, onLockedAction, onMoveChapterToVolume],
  );

  const menuItems = useMemo<ContextMenuItem[]>(() => {
    if (!contextMenuChapterId) return [];

    if (isSelectMode) {
      const chapterId = contextMenuChapterId;
      const isSelected = selectedChapterIds.has(chapterId);
      const isAllSelected = volumes.every((volume) =>
        volume.chapters.every((chapter) => selectedChapterIds.has(chapter.id)),
      );
      const noSelection = selectedChapterIds.size === 0 || isBatchPending;
      return [
        {
          id: "toggleSelection",
          label: t(isSelected ? "writing.selectionMenu.deselect" : "writing.selectionMenu.select"),
          icon: isSelected ? X : Check,
          disabled: isBatchPending,
          onClick: () => onSelectionAction(isSelected ? "deselect" : "select", chapterId),
        },
        {
          id: "all",
          label: t(
            isAllSelected ? "writing.selectionMenu.deselectAll" : "writing.selectionMenu.all",
          ),
          icon: isAllSelected ? ListX : ListChecks,
          disabled: isBatchPending,
          onClick: () => onSelectionAction("all", chapterId),
        },
        ...(
          [
            { action: "range", icon: ListEnd },
            { action: "above", icon: ArrowUpToLine },
            { action: "below", icon: ArrowDownToLine },
          ] as const
        ).map(({ action, icon }) => ({
          id: action,
          label: t(`writing.selectionMenu.${action}`),
          icon,
          disabled: isBatchPending,
          onClick: () => onSelectionAction(action, chapterId),
        })),
        {
          id: "batchMove",
          label: t("writing.batchMove"),
          icon: MoveRight,
          disabled: noSelection,
          onClick: onBatchMove,
        },
        {
          id: "batchExport",
          label: t("writing.batchExport"),
          icon: Download,
          disabled: noSelection,
          onClick: onBatchExport,
        },
        {
          id: "batchDelete",
          label: t("writing.batchDelete"),
          icon: Trash2,
          danger: true,
          disabled: noSelection,
          onClick: onBatchDelete,
        },
      ];
    }
    if (isAgentLocked) return [];

    const items: ContextMenuItem[] = [];

    if (!compact) {
      items.push({
        id: "openInNewTab",
        label: t("chapterMenu.openInNewTab"),
        icon: ExternalLink,
        onClick: () => handleOpenInNewTab(contextMenuChapterId, contextMenuChapterTitle ?? ""),
      });
    }

    items.push({
      id: "addToConversation",
      label: t("chapterMenu.addToConversation"),
      icon: AtSign,
      disabled: !onAddToConversation,
      onClick: () =>
        onAddToConversation?.(
          buildChapterMentionTag({
            chapterId: contextMenuChapterId,
            label: (contextMenuChapterTitle ?? "").trim() || t("writing.untitledChapter"),
          }),
        ),
    });

    items.push(
      {
        id: "duplicate",
        label: t("chapterMenu.duplicate"),
        icon: Copy,
        onClick: () => handleDuplicate(contextMenuChapterId, contextMenuChapterTitle ?? ""),
      },
      {
        id: "rename",
        label: t("chapterMenu.rename"),
        icon: Pencil,
        onClick: () => handleStartRename(contextMenuChapterId),
      },
      {
        id: "moveToVolume",
        label: t("chapterMenu.moveToVolume"),
        icon: MoveRight,
        onClick: () => handleMoveToVolume(contextMenuChapterId),
      },
      {
        id: "delete",
        label: t("chapterMenu.delete"),
        icon: Trash2,
        danger: true,
        onClick: () => handleDelete(contextMenuChapterId),
      },
    );

    return items;
  }, [
    compact,
    contextMenuChapterId,
    contextMenuChapterTitle,
    handleDelete,
    handleDuplicate,
    handleMoveToVolume,
    onAddToConversation,
    handleOpenInNewTab,
    handleStartRename,
    isAgentLocked,
    isBatchPending,
    isSelectMode,
    selectedChapterIds,
    onSelectionAction,
    onBatchMove,
    onBatchExport,
    onBatchDelete,
    volumes,
    t,
  ]);

  const renderItem = useCallback(
    (index: number) => {
      const row: GroupedVolumeListItem | undefined = listModel.items[index];
      if (!row) {
        return <VirtuosoFallbackMeasuredItem />;
      }

      const isLastInVolume = isLastChapterInVolume(listModel.items, index);

      if (row.type === "empty") {
        return (
          <Box
            px="4"
            py="3"
            style={{
              borderBottom: "1px solid var(--gray-a4)",
              height: isDragMode ? CHAPTER_LIST_ITEM_HEIGHT : undefined,
              boxSizing: "border-box",
            }}
          >
            <Text
              size="1"
              color="gray"
            >
              {t("volume.empty")}
            </Text>
          </Box>
        );
      }

      const chapterIndex = listModel.chapterIndexById.get(row.chapter.id);
      const dragOffset =
        isDragMode && dragState?.volumeId === row.volumeId && chapterIndex !== undefined
          ? getChapterDragOffset({
              chapterIndex,
              activeIndex: dragState.activeIndex,
              targetIndex: dragState.targetIndex,
            })
          : 0;

      if (isDragMode) {
        return (
          <DraggableChapterListItem
            chapter={row.chapter}
            isActive={!selectedVolumeId && currentChapterId === row.chapter.id}
            isLastInVolume={isLastInVolume}
            isDragSource={activeChapterId === row.chapter.id}
            isDragActive={dragState !== null}
            dragOffset={dragOffset}
            summaryStatus={summaryStatusMap[row.chapter.id]?.status}
            summaryIsStale={summaryStatusMap[row.chapter.id]?.isStale}
            onOpenSummary={onOpenSummary}
            onSelectChapter={onChapterSelect}
          />
        );
      }

      return (
        <ChapterListItem
          chapter={row.chapter}
          isLastInVolume={isLastInVolume}
          isActive={
            isSelectMode
              ? selectedChapterIds.has(row.chapter.id)
              : !selectedVolumeId && currentChapterId === row.chapter.id
          }
          isSelected={isSelectMode ? selectedChapterIds.has(row.chapter.id) : undefined}
          isRenaming={!isSelectMode && renamingChapterId === row.chapter.id}
          isMenuOpen={contextMenuChapterId === row.chapter.id && contextMenuPos !== null}
          onSelectChapter={isSelectMode ? onToggleChapter : onChapterSelect}
          onLongPressStart={handleLongPressStart}
          onRequestContextMenu={handleRequestContextMenu}
          onRenameChapter={handleRenameConfirm}
          onRenameCancel={handleRenameCancel}
          summaryStatus={summaryStatusMap[row.chapter.id]?.status}
          summaryIsStale={summaryStatusMap[row.chapter.id]?.isStale}
          onOpenSummary={isSelectMode ? undefined : onOpenSummary}
        />
      );
    },
    [
      activeChapterId,
      contextMenuChapterId,
      contextMenuPos,
      currentChapterId,
      dragState,
      handleLongPressStart,
      handleRenameCancel,
      handleRenameConfirm,
      handleRequestContextMenu,
      isDragMode,
      isSelectMode,
      listModel,
      onChapterSelect,
      onToggleChapter,
      renamingChapterId,
      selectedChapterIds,
      selectedVolumeId,
      summaryStatusMap,
      onOpenSummary,
      t,
    ],
  );

  const renderGroupHeader = useCallback(
    (groupIndex: number) => {
      const volume = volumes[groupIndex];
      if (!volume) return <VirtuosoFallbackMeasuredItem />;
      const previousVolume = volumes[groupIndex - 1];
      const hasTopBorder = Boolean(
        previousVolume &&
        expandedVolumeIds.has(previousVolume.id) &&
        previousVolume.chapters.length > 0,
      );

      return (
        <VolumeHeader
          volume={volume}
          isExpanded={expandedVolumeIds.has(volume.id)}
          isSelected={selectedVolumeId === volume.id}
          isRenaming={renamingVolumeId === volume.id}
          isFirst={groupIndex === 0}
          hasTopBorder={hasTopBorder}
          isLast={groupIndex === volumes.length - 1}
          canDelete={canDeleteVolume}
          isAgentLocked={isAgentLocked}
          onToggle={() => handleToggleVolume(volume.id)}
          onStartRename={() => onStartRenameVolume(volume.id)}
          onRenameConfirm={(title) => onRenameVolume(volume.id, title)}
          onRenameCancel={onCancelRenameVolume}
          onEditDescription={() => onEditVolumeDescription(volume)}
          onCreateChapter={() => onCreateChapterInVolume(volume.id)}
          onAddToConversation={onAddToConversation}
          onMoveUp={() => onMoveVolumeUp(volume)}
          onMoveDown={() => onMoveVolumeDown(volume)}
          onDelete={() => onDeleteVolume(volume)}
          onLockedAction={onLockedAction}
        />
      );
    },
    [
      expandedVolumeIds,
      isAgentLocked,
      onCancelRenameVolume,
      onAddToConversation,
      onCreateChapterInVolume,
      onDeleteVolume,
      onEditVolumeDescription,
      onLockedAction,
      onMoveVolumeDown,
      onMoveVolumeUp,
      onRenameVolume,
      onStartRenameVolume,
      handleToggleVolume,
      renamingVolumeId,
      selectedVolumeId,
      volumes,
      canDeleteVolume,
    ],
  );

  const groupedVolumeList = (
    <GroupedVirtuoso
      ref={virtuosoRef}
      style={{ flex: 1, minHeight: 0 }}
      groupCounts={listModel.groupCounts}
      overscan={isDragMode ? CHAPTER_LIST_VIRTUAL_OVERSCAN : 5}
      atBottomStateChange={handleAtBottomStateChange}
      components={GROUPED_VOLUME_LIST_COMPONENTS}
      scrollerRef={handleScrollerRef}
      totalListHeightChanged={markListMeasured}
      rangeChanged={markListMeasured}
      computeItemKey={(index) => listModel.keyByInternalIndex.get(index) ?? index}
      groupContent={renderGroupHeader}
      itemContent={renderItem}
    />
  );

  return (
    <>
      <DndContext
        sensors={sensors}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
        modifiers={[restrictToVerticalAxis]}
        autoScroll={false}
      >
        {groupedVolumeList}
        <DragOverlay
          modifiers={[restrictToChapterVolume]}
          zIndex={10}
        >
          {isDragMode && activeChapter ? (
            <Box style={{ width: scrollerElementRef.current?.clientWidth }}>
              <DraggableChapterListItem
                chapter={activeChapter}
                isActive={!selectedVolumeId && currentChapterId === activeChapter.id}
                isLastInVolume={isActiveChapterLastInVolume}
                isDragOverlay
                summaryStatus={summaryStatusMap[activeChapter.id]?.status}
                summaryIsStale={summaryStatusMap[activeChapter.id]?.isStale}
                onOpenSummary={onOpenSummary}
                onSelectChapter={() => undefined}
              />
            </Box>
          ) : null}
        </DragOverlay>
      </DndContext>
      <ContextMenu
        position={isDragMode ? null : contextMenuPos}
        items={isSelectMode ? menuItems : [...menuItems, ...pluginMenuItems]}
        onClose={handleCloseContextMenu}
      />
    </>
  );
}
