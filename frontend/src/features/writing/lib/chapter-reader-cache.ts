import type { QueryClient } from "@tanstack/react-query";

import { fetchChaptersBatch } from "@/lib/api-client";
import type { Chapter, ChapterListItem } from "@/lib/chapter.types";

const MAX_CACHED_CHAPTERS = 80;
const QUERY_HYDRATE_MAX_AGE_MS = 2 * 60 * 1000;
const PRELOAD_BEHIND = 2;
const PRELOAD_AHEAD = 4;
const BATCH_CHUNK_SIZE = 12;
const PREFETCH_DEBOUNCE_MS = 90;

export interface ChapterReaderEntry {
  status: "idle" | "loading" | "loaded" | "error";
  chapter?: Chapter;
}

const IDLE_ENTRY: ChapterReaderEntry = Object.freeze({ status: "idle" });
const LOADING_ENTRY: ChapterReaderEntry = Object.freeze({ status: "loading" });
const ERROR_ENTRY: ChapterReaderEntry = Object.freeze({ status: "error" });

export function estimateChapterHeight(wordCount: number): number {
  const headerAndChrome = 216;
  if (wordCount <= 0) return headerAndChrome + 80;
  const estimatedLines = Math.ceil(wordCount / 34);
  const bodyHeight = Math.min(Math.max(estimatedLines * 32, 120), 24000);
  return headerAndChrome + bodyHeight;
}

export interface ViewportChapterMatch {
  chapterId: string;
  title: string;
  offsetInChapter: number;
}

/**
 * Resolve which chapter owns the viewport using the 50% viewport midpoint rule:
 * the chapter containing the vertical midpoint of the scroller owns the viewport
 * (i.e. a neighboring chapter only takes over once at least half of the viewport
 * belongs to it). Falls back to the chapter with the largest visible overlap.
 */
export function resolveViewportChapter(
  scroller: HTMLElement,
  chaptersById: Map<string, ChapterListItem>,
): ViewportChapterMatch | null {
  const elements = scroller.querySelectorAll<HTMLElement>("[data-reader-chapter-id]");
  if (elements.length === 0) return null;

  const scrollerRect = scroller.getBoundingClientRect();
  if (scrollerRect.height <= 0) return null;

  const viewportTop = scrollerRect.top;
  const viewportBottom = scrollerRect.bottom;
  const viewportMidY = viewportTop + scrollerRect.height / 2;

  let midpointElement: HTMLElement | null = null;
  let midpointRect: DOMRect | null = null;
  let bestOverlapElement: HTMLElement | null = null;
  let bestOverlapRect: DOMRect | null = null;
  let bestOverlapHeight = -1;

  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    const visibleTop = Math.max(viewportTop, rect.top);
    const visibleBottom = Math.min(viewportBottom, rect.bottom);
    const visibleHeight = Math.max(0, visibleBottom - visibleTop);

    if (rect.top <= viewportMidY && rect.bottom >= viewportMidY) {
      midpointElement = element;
      midpointRect = rect;
      break;
    }

    if (visibleHeight > bestOverlapHeight) {
      bestOverlapHeight = visibleHeight;
      bestOverlapElement = element;
      bestOverlapRect = rect;
    }
  }

  const targetElement = midpointElement ?? bestOverlapElement;
  const targetRect = midpointRect ?? bestOverlapRect;
  if (!targetElement || !targetRect) return null;

  const chapterId = targetElement.dataset.readerChapterId;
  if (!chapterId) return null;

  const chapterMeta = chaptersById.get(chapterId);
  const title = targetElement.dataset.readerChapterTitle || chapterMeta?.title || "";
  const offsetInChapter = Math.max(0, Math.round(viewportTop - targetRect.top));

  return {
    chapterId,
    title,
    offsetInChapter,
  };
}

/**
 * Bounded LRU cache with per-chapter subscription notifications for
 * useSyncExternalStore, plus windowed batch prefetching and abort support.
 */
export class ChapterReaderCache {
  private entries = new Map<string, ChapterReaderEntry>();
  private lruOrder: string[] = [];
  private listeners = new Map<string, Set<() => void>>();
  private inFlight = new Set<string>();
  private activeControllers = new Map<AbortController, Set<string>>();
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private generation = 0;

  subscribe = (chapterId: string, listener: () => void): (() => void) => {
    let set = this.listeners.get(chapterId);
    if (!set) {
      set = new Set();
      this.listeners.set(chapterId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(chapterId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(chapterId);
      }
    };
  };

  getSnapshot = (chapterId: string): ChapterReaderEntry => {
    return this.entries.get(chapterId) ?? IDLE_ENTRY;
  };

  seed(chapter: Chapter): void {
    this.setLoaded(chapter);
  }

  private notify(chapterId: string): void {
    const set = this.listeners.get(chapterId);
    if (!set) return;
    for (const listener of set) {
      listener();
    }
  }

  private touchLru(chapterId: string): void {
    const existingIndex = this.lruOrder.indexOf(chapterId);
    if (existingIndex !== -1) {
      this.lruOrder.splice(existingIndex, 1);
    }
    this.lruOrder.push(chapterId);
  }

  private evictIfNeeded(protectedIds: Set<string>): void {
    while (this.lruOrder.length > MAX_CACHED_CHAPTERS) {
      const candidateIndex = this.lruOrder.findIndex((id) => !protectedIds.has(id));
      if (candidateIndex === -1) break;
      const [evictedId] = this.lruOrder.splice(candidateIndex, 1);
      if (this.entries.get(evictedId)?.status === "loaded") {
        this.entries.delete(evictedId);
        this.notify(evictedId);
      }
    }
  }

  private setLoaded(chapter: Chapter, protectedIds?: Set<string>): void {
    const prev = this.entries.get(chapter.id);
    if (
      prev?.status === "loaded" &&
      prev.chapter?.updatedAt === chapter.updatedAt &&
      prev.chapter?.content === chapter.content &&
      prev.chapter?.title === chapter.title
    ) {
      this.touchLru(chapter.id);
      return;
    }

    this.entries.set(chapter.id, { status: "loaded", chapter });
    this.touchLru(chapter.id);
    this.notify(chapter.id);
    if (protectedIds) {
      this.evictIfNeeded(protectedIds);
    }
  }

  private hydrateFromQueryCache(
    chapterIds: string[],
    protectedIds: Set<string>,
    queryClient?: QueryClient,
  ): void {
    if (!queryClient) return;
    const now = Date.now();
    for (const id of chapterIds) {
      if (this.entries.get(id)?.status === "loaded") continue;
      const state = queryClient.getQueryState<Chapter>(["chapter", id]);
      if (
        state?.data &&
        state.dataUpdatedAt > 0 &&
        now - state.dataUpdatedAt <= QUERY_HYDRATE_MAX_AGE_MS
      ) {
        this.setLoaded(state.data, protectedIds);
      }
    }
  }

  ensureWindow(
    projectId: string,
    orderedChapterIds: string[],
    startIndex: number,
    endIndex: number,
    options?: { immediate?: boolean; queryClient?: QueryClient },
  ): Promise<void> {
    if (this.disposed || orderedChapterIds.length === 0) return Promise.resolve();

    const clampedStart = Math.max(0, Math.min(startIndex, orderedChapterIds.length - 1));
    const clampedEnd = Math.max(clampedStart, Math.min(endIndex, orderedChapterIds.length - 1));
    const preloadStart = Math.max(0, clampedStart - PRELOAD_BEHIND);
    const preloadEnd = Math.min(orderedChapterIds.length - 1, clampedEnd + PRELOAD_AHEAD);

    const visibleIds = orderedChapterIds.slice(clampedStart, clampedEnd + 1);
    const windowIds = orderedChapterIds.slice(preloadStart, preloadEnd + 1);
    const windowSet = new Set(windowIds);

    this.hydrateFromQueryCache(windowIds, windowSet, options?.queryClient);

    // Touch LRU for already-loaded chapters in the active window.
    for (const id of windowIds) {
      if (this.entries.get(id)?.status === "loaded") {
        this.touchLru(id);
      }
    }

    // Abort stale in-flight batches that no longer overlap the active window at all,
    // and immediately release their IDs so a quick scroll-back can re-fetch them.
    for (const [controller, batchIds] of [...this.activeControllers.entries()]) {
      let overlaps = false;
      for (const id of batchIds) {
        if (windowSet.has(id)) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        this.activeControllers.delete(controller);
        for (const id of batchIds) {
          this.inFlight.delete(id);
          if (this.entries.get(id)?.status === "loading") {
            this.entries.set(id, IDLE_ENTRY);
          }
        }
        controller.abort();
      }
    }

    const missingVisible = visibleIds.filter((id) => this.needsFetch(id));
    const missingPreload = windowIds.filter(
      (id) => !missingVisible.includes(id) && this.needsFetch(id),
    );

    if (missingVisible.length > 0 || (options?.immediate && missingPreload.length > 0)) {
      if (this.prefetchTimer !== null) {
        clearTimeout(this.prefetchTimer);
        this.prefetchTimer = null;
      }
      const toFetch = [...missingVisible, ...missingPreload];
      return this.dispatchBatches(projectId, toFetch, windowSet, options?.queryClient);
    }

    if (missingPreload.length > 0) {
      if (this.prefetchTimer !== null) {
        clearTimeout(this.prefetchTimer);
      }
      this.prefetchTimer = setTimeout(() => {
        this.prefetchTimer = null;
        if (this.disposed) return;
        const stillMissing = missingPreload.filter((id) => this.needsFetch(id));
        if (stillMissing.length > 0) {
          void this.dispatchBatches(projectId, stillMissing, windowSet, options?.queryClient);
        }
      }, PREFETCH_DEBOUNCE_MS);
    }

    return Promise.resolve();
  }

  retry(projectId: string, chapterId: string, queryClient?: QueryClient): void {
    if (this.disposed || this.inFlight.has(chapterId)) return;
    this.entries.set(chapterId, LOADING_ENTRY);
    this.notify(chapterId);
    this.dispatchBatches(projectId, [chapterId], new Set([chapterId]), queryClient);
  }

  private needsFetch(chapterId: string): boolean {
    if (this.inFlight.has(chapterId)) return false;
    const entry = this.entries.get(chapterId);
    return !entry || entry.status === "idle";
  }

  private dispatchBatches(
    projectId: string,
    ids: string[],
    protectedIds: Set<string>,
    queryClient?: QueryClient,
  ): Promise<void> {
    const promises: Promise<void>[] = [];
    for (let i = 0; i < ids.length; i += BATCH_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + BATCH_CHUNK_SIZE);
      if (chunk.length === 0) continue;
      promises.push(this.fetchBatch(projectId, chunk, protectedIds, queryClient));
    }
    return Promise.all(promises).then(() => undefined);
  }

  private async fetchBatch(
    projectId: string,
    chapterIds: string[],
    protectedIds: Set<string>,
    queryClient?: QueryClient,
  ): Promise<void> {
    const requestGeneration = this.generation;
    const controller = new AbortController();
    const idSet = new Set(chapterIds);
    this.activeControllers.set(controller, idSet);

    for (const id of chapterIds) {
      this.inFlight.add(id);
      if (this.entries.get(id)?.status !== "loaded") {
        this.entries.set(id, LOADING_ENTRY);
        this.notify(id);
      }
    }

    try {
      const chapters = await fetchChaptersBatch(projectId, chapterIds, controller.signal);
      if (
        this.disposed ||
        this.generation !== requestGeneration ||
        !this.activeControllers.has(controller)
      ) {
        return;
      }

      const returnedIds = new Set<string>();
      for (const chapter of chapters) {
        returnedIds.add(chapter.id);
        const existingLocal = this.entries.get(chapter.id)?.chapter;
        const existingQuery = queryClient?.getQueryData<Chapter>(["chapter", chapter.id]);
        const incomingTime = Date.parse(chapter.updatedAt);
        const localTime = existingLocal ? Date.parse(existingLocal.updatedAt) : Number.NaN;
        const queryTime = existingQuery ? Date.parse(existingQuery.updatedAt) : Number.NaN;

        const isOlderThanLocal =
          Number.isFinite(incomingTime) && Number.isFinite(localTime) && incomingTime < localTime;
        const isOlderThanQuery =
          Number.isFinite(incomingTime) && Number.isFinite(queryTime) && incomingTime < queryTime;

        if (!isOlderThanLocal) {
          this.setLoaded(chapter, protectedIds);
        }
        if (!isOlderThanQuery) {
          queryClient?.setQueryData(["chapter", chapter.id], chapter);
        }
      }

      for (const id of chapterIds) {
        if (!returnedIds.has(id) && this.entries.get(id)?.status !== "loaded") {
          this.entries.set(id, ERROR_ENTRY);
          this.notify(id);
        }
      }
    } catch {
      if (
        this.disposed ||
        this.generation !== requestGeneration ||
        !this.activeControllers.has(controller)
      ) {
        return;
      }
      const wasAborted = controller.signal.aborted;
      for (const id of chapterIds) {
        if (this.entries.get(id)?.status !== "loaded") {
          this.entries.set(id, wasAborted ? IDLE_ENTRY : ERROR_ENTRY);
          this.notify(id);
        }
      }
    } finally {
      if (this.generation === requestGeneration && this.activeControllers.has(controller)) {
        this.activeControllers.delete(controller);
        for (const id of chapterIds) {
          this.inFlight.delete(id);
        }
      }
    }
  }

  activate(): void {
    this.disposed = false;
  }

  deactivate(): void {
    this.disposed = true;
    this.generation += 1;
    if (this.prefetchTimer !== null) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    for (const controller of this.activeControllers.keys()) {
      controller.abort();
    }
    this.activeControllers.clear();
    for (const id of this.inFlight) {
      if (this.entries.get(id)?.status === "loading") {
        this.entries.set(id, IDLE_ENTRY);
      }
    }
    this.inFlight.clear();
  }
}
