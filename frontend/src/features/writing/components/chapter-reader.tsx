import { Button, Text } from "@radix-ui/themes";
import { useQueryClient } from "@tanstack/react-query";
import {
  forwardRef,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso, type ListRange, type ScrollerProps, type VirtuosoHandle } from "react-virtuoso";

import { EditorStatusBar } from "@/components/editor-status-bar";
import { useScrollbarAutoHide } from "@/hooks/use-scrollbar-auto-hide";
import type { Chapter, ChapterListItem } from "@/lib/chapter.types";

import {
  ChapterReaderCache,
  estimateChapterHeight,
  resolveViewportChapter,
  type ViewportChapterMatch,
} from "../lib/chapter-reader-cache";
import { useWritingStore } from "../store/use-writing-store";

import "./chapter-reader.css";

const SIDEBAR_SCROLL_SETTLE_MS = 180;
const PROGRAMMATIC_SCROLL_SUPPRESS_MS = 380;
const SKELETON_LINE_WIDTHS = ["96%", "100%", "92%", "88%", "98%", "74%"];

export interface ChapterReaderJumpRequest {
  chapterId: string;
  sequence: number;
}

interface ChapterReaderProps {
  projectId: string;
  chapters: ChapterListItem[];
  initialChapterId: string;
  initialOffsetInChapter: number;
  initialChapterSnapshot?: Chapter | null;
  jumpRequest: ChapterReaderJumpRequest | null;
  isMobile?: boolean;
  isPreloading?: boolean;
  onReady?: () => void;
  onExitReadMode: (target: {
    chapterId: string;
    title: string;
    scrollTop: number;
    chapter?: Chapter | null;
  }) => void;
  onActiveChapterChange: (chapterId: string, syncSidebar: boolean) => void;
}

const ReaderScroller = forwardRef<HTMLDivElement, ScrollerProps>(function ReaderScroller(
  { children, style, ...props },
  forwardedRef,
) {
  const { containerRef, scrollbarProps } = useScrollbarAutoHide();

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node;
      if (typeof forwardedRef === "function") {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [containerRef, forwardedRef],
  );

  return (
    <div
      {...props}
      ref={setRefs}
      style={style}
      className={`chapter-reader-scroller ${scrollbarProps.className}`}
      onWheel={scrollbarProps.onWheel}
      onMouseMove={scrollbarProps.onMouseMove}
      onMouseLeave={scrollbarProps.onMouseLeave}
    >
      {children}
    </div>
  );
});

const ChapterParagraphs = memo(function ChapterParagraphs({ content }: { content: string }) {
  const { t } = useTranslation();
  const paragraphs = useMemo(() => {
    if (!content) return null;
    return content.split("\n");
  }, [content]);

  if (!paragraphs || (paragraphs.length === 1 && paragraphs[0] === "")) {
    return <p className="chapter-reader-empty">{t("writing.readingModeEmptyChapter")}</p>;
  }

  return (
    <>
      {paragraphs.map((line, idx) => (
        <p key={idx}>{line.length > 0 ? line : <br />}</p>
      ))}
    </>
  );
});

interface ChapterReaderItemProps {
  projectId: string;
  chapterMeta: ChapterListItem;
  isLast: boolean;
  cache: ChapterReaderCache;
  onRetry: (chapterId: string) => void;
}

const ChapterReaderItem = memo(function ChapterReaderItem({
  chapterMeta,
  isLast,
  cache,
  onRetry,
}: ChapterReaderItemProps) {
  const { t } = useTranslation();
  const entry = useSyncExternalStore(
    useCallback((listener) => cache.subscribe(chapterMeta.id, listener), [cache, chapterMeta.id]),
    useCallback(() => cache.getSnapshot(chapterMeta.id), [cache, chapterMeta.id]),
  );

  const displayTitle = entry.chapter?.title ?? chapterMeta.title;
  const estimatedHeight = useMemo(
    () => estimateChapterHeight(chapterMeta.wordCount),
    [chapterMeta.wordCount],
  );

  return (
    <article
      className="chapter-reader-article"
      data-reader-chapter-id={chapterMeta.id}
      data-reader-chapter-title={displayTitle}
    >
      <h1 className="chapter-reader-title">{displayTitle || t("writing.untitledChapter")}</h1>

      {entry.status === "loaded" && entry.chapter ? (
        <div className="chapter-reader-body">
          <ChapterParagraphs content={entry.chapter.content} />
        </div>
      ) : entry.status === "error" ? (
        <div className="chapter-reader-error">
          <Text
            size="2"
            color="gray"
          >
            {t("writing.chapterLoadFailed")}
          </Text>
          <Button
            size="1"
            variant="soft"
            onClick={() => onRetry(chapterMeta.id)}
          >
            {t("writing.retryChapterLoad")}
          </Button>
        </div>
      ) : (
        <div
          className="chapter-reader-skeleton"
          style={{ minHeight: Math.max(120, estimatedHeight - 160) }}
          aria-busy="true"
        >
          {SKELETON_LINE_WIDTHS.map((width, index) => (
            <div
              key={index}
              className="chapter-reader-skeleton__line"
              style={{ width }}
            />
          ))}
        </div>
      )}

      {!isLast && (
        <div
          className="chapter-reader-separator"
          aria-hidden="true"
        >
          <span className="chapter-reader-separator__line" />
          <span className="chapter-reader-separator__dot" />
          <span className="chapter-reader-separator__line" />
        </div>
      )}
    </article>
  );
});

interface ChapterReaderStatusBarProps {
  projectId: string;
  chapters: ChapterListItem[];
  chapterIndexById: Map<string, number>;
  fallbackChapterId: string;
  hideWordCount?: boolean;
  onExitToEdit: () => void;
}

const ChapterReaderStatusBar = memo(function ChapterReaderStatusBar({
  projectId,
  chapters,
  chapterIndexById,
  fallbackChapterId,
  hideWordCount = false,
  onExitToEdit,
}: ChapterReaderStatusBarProps) {
  const { t } = useTranslation();
  const currentChapterId = useWritingStore((s) => s.currentChapterId) ?? fallbackChapterId;
  const activeChapterIndex = chapterIndexById.get(currentChapterId) ?? 0;
  const activeChapterMeta = chapters[activeChapterIndex];
  const pluginContext = useMemo(
    () => ({ projectId, chapterId: currentChapterId, kind: "chapter" as const }),
    [projectId, currentChapterId],
  );

  return (
    <EditorStatusBar
      scope="chapter"
      pluginContext={pluginContext}
      count={hideWordCount ? undefined : (activeChapterMeta?.wordCount ?? 0)}
      chapterMode="read"
      onChapterModeChange={(mode) => {
        if (mode === "edit") {
          onExitToEdit();
        }
      }}
      rightStatusText={
        chapters.length > 0
          ? t("writing.readingModeProgress", {
              current: activeChapterIndex + 1,
              total: chapters.length,
            })
          : undefined
      }
    />
  );
});

export function ChapterReader({
  projectId,
  chapters,
  initialChapterId,
  initialOffsetInChapter,
  initialChapterSnapshot,
  jumpRequest,
  isMobile = false,
  isPreloading = false,
  onReady,
  onExitReadMode,
  onActiveChapterChange,
}: ChapterReaderProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const scrollerElRef = useRef<HTMLElement | null>(null);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  const suppressScrollSpyUntilRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const sidebarSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHandledJumpSeqRef = useRef<number>(jumpRequest?.sequence ?? 0);

  const chapterIds = useMemo(() => chapters.map((c) => c.id), [chapters]);
  const chaptersById = useMemo(() => new Map(chapters.map((c) => [c.id, c])), [chapters]);
  const chapterIndexById = useMemo(
    () => new Map(chapters.map((c, index) => [c.id, index])),
    [chapters],
  );

  // Create cache synchronously so initial chapter snapshot is available on the very first render.
  const cache = useMemo(() => {
    const instance = new ChapterReaderCache();
    if (initialChapterSnapshot) {
      instance.seed(initialChapterSnapshot);
    }
    return instance;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    cache.activate();
    return () => {
      cache.deactivate();
    };
  }, [cache]);

  // Seed initial chapter snapshot and preload neighbors immediately on mount.
  const initialIndex = useMemo(() => {
    const idx = chapterIndexById.get(initialChapterId);
    return idx !== undefined ? idx : 0;
    // Only computed once for mount positioning.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initialTopMostItemIndex = useMemo(
    () => ({
      index: initialIndex,
      align: "start" as const,
      offset: Math.max(0, Math.round(initialOffsetInChapter)),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const hasNotifiedReadyRef = useRef(false);
  const isInitialWindowLoadedRef = useRef(false);
  const isInitialRangeMountedRef = useRef(false);
  const readyPollRafRef = useRef<number | null>(null);

  const cancelReadyPoll = useCallback(() => {
    if (readyPollRafRef.current !== null) {
      window.cancelAnimationFrame(readyPollRafRef.current);
      readyPollRafRef.current = null;
    }
  }, []);

  useEffect(() => cancelReadyPoll, [cancelReadyPoll]);

  const notifyReadyIfSettled = useCallback(() => {
    if (!isPreloading || hasNotifiedReadyRef.current) return;
    if (!isInitialWindowLoadedRef.current || !isInitialRangeMountedRef.current) return;

    const targetChapterId = chapters[initialIndex]?.id ?? initialChapterId;
    const expectedOffset = Math.max(0, Math.round(initialOffsetInChapter));

    // Re-align after neighboring chapters above initialIndex finish loading and
    // expanding from estimated height to real height.
    virtuosoRef.current?.scrollToIndex({
      index: initialIndex,
      align: "start",
      offset: expectedOffset,
      behavior: "auto",
    });

    cancelReadyPoll();
    let attempts = 0;

    const verifyAligned = () => {
      readyPollRafRef.current = null;
      if (hasNotifiedReadyRef.current) return;
      attempts += 1;

      const scroller = scrollerElRef.current;
      const targetEl = scroller?.querySelector<HTMLElement>(
        `[data-reader-chapter-id="${targetChapterId}"]`,
      );

      if (scroller && targetEl) {
        const scrollerRect = scroller.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const actualOffset = Math.round(scrollerRect.top - targetRect.top);
        const maxPossibleOffset = Math.max(0, Math.round(targetRect.height - scrollerRect.height));
        const clampedExpected = Math.min(expectedOffset, maxPossibleOffset);
        const delta = Math.abs(actualOffset - clampedExpected);

        if (delta <= 8 || attempts >= 20) {
          hasNotifiedReadyRef.current = true;
          onReady?.();
          return;
        }

        // Directly nudge scroller to exact target position if Virtuoso is still catching up.
        if (attempts === 2 || attempts === 6) {
          virtuosoRef.current?.scrollToIndex({
            index: initialIndex,
            align: "start",
            offset: expectedOffset,
            behavior: "auto",
          });
        }
      } else if (attempts >= 20) {
        hasNotifiedReadyRef.current = true;
        onReady?.();
        return;
      }

      readyPollRafRef.current = window.requestAnimationFrame(verifyAligned);
    };

    readyPollRafRef.current = window.requestAnimationFrame(verifyAligned);
  }, [
    cancelReadyPoll,
    chapters,
    initialChapterId,
    initialIndex,
    initialOffsetInChapter,
    isPreloading,
    onReady,
  ]);

  useEffect(() => {
    if (chapterIds.length === 0) return;
    let cancelled = false;
    void cache
      .ensureWindow(projectId, chapterIds, initialIndex, initialIndex, {
        immediate: true,
        queryClient,
      })
      .finally(() => {
        if (cancelled) return;
        isInitialWindowLoadedRef.current = true;
        notifyReadyIfSettled();
      });
    return () => {
      cancelled = true;
    };
  }, [cache, chapterIds, initialIndex, notifyReadyIfSettled, projectId, queryClient]);

  const activeChapterIdRef = useRef<string>(chapters[initialIndex]?.id ?? initialChapterId);
  const pendingSidebarSyncChapterIdRef = useRef<string | null>(null);

  const scheduleSidebarSyncOnSettle = useCallback(() => {
    if (sidebarSyncTimerRef.current !== null) {
      clearTimeout(sidebarSyncTimerRef.current);
    }
    sidebarSyncTimerRef.current = setTimeout(() => {
      sidebarSyncTimerRef.current = null;
      const pendingChapterId = pendingSidebarSyncChapterIdRef.current;
      if (!pendingChapterId) return;
      pendingSidebarSyncChapterIdRef.current = null;
      startTransition(() => {
        onActiveChapterChange(pendingChapterId, true);
      });
    }, SIDEBAR_SCROLL_SETTLE_MS);
  }, [onActiveChapterChange]);

  const syncActiveChapter = useCallback(
    (nextChapterId: string, shouldSyncSidebar: boolean) => {
      if (activeChapterIdRef.current === nextChapterId) return;
      activeChapterIdRef.current = nextChapterId;
      startTransition(() => {
        onActiveChapterChange(nextChapterId, false);
      });

      if (!shouldSyncSidebar) {
        return;
      }

      pendingSidebarSyncChapterIdRef.current = nextChapterId;
      scheduleSidebarSyncOnSettle();
    },
    [onActiveChapterChange, scheduleSidebarSyncOnSettle],
  );

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
      if (sidebarSyncTimerRef.current !== null) {
        clearTimeout(sidebarSyncTimerRef.current);
      }
    };
  }, []);

  const measureAndSyncViewportChapter = useCallback(() => {
    if (isPreloading) return;
    if (performance.now() < suppressScrollSpyUntilRef.current) return;
    const scroller = scrollerElRef.current;
    if (!scroller) return;

    const match = resolveViewportChapter(scroller, chaptersById);
    if (match) {
      syncActiveChapter(match.chapterId, true);
    }
  }, [chaptersById, isPreloading, syncActiveChapter]);

  const handleScrollerRef = useCallback((node: HTMLElement | Window | null) => {
    const prev = scrollerElRef.current;
    const next = node instanceof HTMLElement ? node : null;
    if (prev === next) return;

    scrollerElRef.current = next;
    setScrollerEl(next);
  }, []);

  // Attach passive scroll listener to Virtuoso's scroller for rAF-throttled scroll-spy.
  useEffect(() => {
    if (!scrollerEl) return;

    const handleScroll = () => {
      // Keep deferring sidebar scroll while the user is actively scrolling
      // so sidebar DOM updates never interrupt scroll momentum.
      if (pendingSidebarSyncChapterIdRef.current !== null) {
        scheduleSidebarSyncOnSettle();
      }
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        measureAndSyncViewportChapter();
      });
    };

    scrollerEl.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      scrollerEl.removeEventListener("scroll", handleScroll);
    };
  }, [measureAndSyncViewportChapter, scheduleSidebarSyncOnSettle, scrollerEl]);

  useEffect(() => {
    if (!isPreloading) return;
    const fallbackTimer = setTimeout(() => {
      if (hasNotifiedReadyRef.current) return;
      hasNotifiedReadyRef.current = true;
      onReady?.();
    }, 1200);
    return () => clearTimeout(fallbackTimer);
  }, [isPreloading, onReady]);

  const handleRangeChanged = useCallback(
    (range: ListRange) => {
      void cache.ensureWindow(projectId, chapterIds, range.startIndex, range.endIndex, {
        queryClient,
      });
      if (
        isPreloading &&
        !isInitialRangeMountedRef.current &&
        initialIndex >= range.startIndex &&
        initialIndex <= range.endIndex
      ) {
        isInitialRangeMountedRef.current = true;
        notifyReadyIfSettled();
      }
    },
    [cache, chapterIds, initialIndex, isPreloading, notifyReadyIfSettled, projectId, queryClient],
  );

  // Handle sidebar click jump requests while staying in reading mode.
  useEffect(() => {
    if (!jumpRequest || jumpRequest.sequence === lastHandledJumpSeqRef.current) return;

    const targetIndex = chapterIndexById.get(jumpRequest.chapterId);
    if (targetIndex === undefined) return;
    lastHandledJumpSeqRef.current = jumpRequest.sequence;

    suppressScrollSpyUntilRef.current = performance.now() + PROGRAMMATIC_SCROLL_SUPPRESS_MS;
    if (sidebarSyncTimerRef.current !== null) {
      clearTimeout(sidebarSyncTimerRef.current);
      sidebarSyncTimerRef.current = null;
    }

    cache.ensureWindow(projectId, chapterIds, targetIndex, targetIndex, {
      immediate: true,
      queryClient,
    });

    activeChapterIdRef.current = jumpRequest.chapterId;
    pendingSidebarSyncChapterIdRef.current = null;
    onActiveChapterChange(jumpRequest.chapterId, false);

    virtuosoRef.current?.scrollToIndex({
      index: targetIndex,
      align: "start",
      behavior: "auto",
    });
  }, [
    cache,
    chapterIds,
    chapterIndexById,
    jumpRequest,
    onActiveChapterChange,
    projectId,
    queryClient,
  ]);

  const handleRetryChapter = useCallback(
    (chapterId: string) => {
      cache.retry(projectId, chapterId, queryClient);
    },
    [cache, projectId, queryClient],
  );

  const handleExitToEdit = useCallback(() => {
    const scroller = scrollerElRef.current;
    let resolved: ViewportChapterMatch | null = null;
    if (scroller) {
      resolved = resolveViewportChapter(scroller, chaptersById);
    }

    const fallbackId = activeChapterIdRef.current || chapters[0]?.id;
    const fallbackMeta = fallbackId ? chaptersById.get(fallbackId) : undefined;
    const targetChapterId = resolved?.chapterId ?? fallbackMeta?.id;
    if (!targetChapterId) return;

    const targetTitle = resolved?.title ?? fallbackMeta?.title ?? "";
    const targetScrollTop = resolved?.offsetInChapter ?? 0;
    const cachedChapter =
      cache.getSnapshot(targetChapterId).chapter ??
      queryClient.getQueryData<Chapter>(["chapter", targetChapterId]) ??
      null;

    onExitReadMode({
      chapterId: targetChapterId,
      title: targetTitle,
      scrollTop: targetScrollTop,
      chapter: cachedChapter,
    });
  }, [cache, chapters, chaptersById, onExitReadMode, queryClient]);

  const renderFooter = useCallback(
    () => <div className="chapter-reader-footer">{t("writing.readingModeEnd")}</div>,
    [t],
  );

  const virtuosoComponents = useMemo(
    () => ({
      Scroller: ReaderScroller,
      Footer: renderFooter,
    }),
    [renderFooter],
  );

  const renderChapterItem = useCallback(
    (index: number, chapter: ChapterListItem) => (
      <ChapterReaderItem
        projectId={projectId}
        chapterMeta={chapter}
        isLast={index === chapters.length - 1}
        cache={cache}
        onRetry={handleRetryChapter}
      />
    ),
    [cache, chapters.length, handleRetryChapter, projectId],
  );

  return (
    <div className={`chapter-reader-shell${isMobile ? " chapter-reader-shell--mobile" : ""}`}>
      <div className="chapter-reader-viewport">
        <Virtuoso
          ref={virtuosoRef}
          scrollerRef={handleScrollerRef}
          style={{ flex: 1, minHeight: 0, height: "100%" }}
          data={chapters}
          computeItemKey={(_, chapter) => chapter.id}
          initialTopMostItemIndex={initialTopMostItemIndex}
          defaultItemHeight={900}
          increaseViewportBy={{ top: 600, bottom: 900 }}
          rangeChanged={handleRangeChanged}
          components={virtuosoComponents}
          itemContent={renderChapterItem}
        />
      </div>

      <ChapterReaderStatusBar
        projectId={projectId}
        chapters={chapters}
        chapterIndexById={chapterIndexById}
        fallbackChapterId={initialChapterId}
        hideWordCount={isMobile}
        onExitToEdit={handleExitToEdit}
      />
    </div>
  );
}
