import { Box, Flex, IconButton, Tooltip } from "@radix-ui/themes";
import { useQueryClient } from "@tanstack/react-query";
import { Bot, List, MessageSquareQuote } from "lucide-react";
import { motion } from "motion/react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Panel, Group, Separator } from "react-resizable-panels";
import { useParams } from "react-router";
import { useShallow } from "zustand/react/shallow";

import { PanelLayoutLoading, toast, type EditorScrollRequest } from "@/components";
import {
  EditorSidebarControlsContext,
  useEditorSidebarControls,
} from "@/components/editor-sidebar-controls";
import { EditorSidebarPanelContent } from "@/components/editor-sidebar-panel-content";

import "./writing-page.css";

import { AssistantSidebarHost, MobileAppSidebarTrigger, useAppShell } from "@/features/app-shell";
import { useAssistantSidebarOpen } from "@/features/app-shell/components/app-shell-context";
import { RightSidebarPanel } from "@/features/app-shell/components/right-sidebar-panel";
import type { AssistantSidebarState, ResolvedToolJumpTarget } from "@/features/assistant";
import { registerPluginTabHost, type PluginTabInfo } from "@/features/plugins/plugin-tabs-host";
import { useMobileSidebarSwipe } from "@/hooks/use-mobile-sidebar-swipe";
import { usePersistedPanelLayout } from "@/hooks/use-persisted-panel-layout";
import { fetchChapters, fetchNoteTree } from "@/lib/api-client";
import type { Chapter } from "@/lib/chapter.types";

import { ChapterEditor } from "../components/chapter-editor";
import { ChapterReader, type ChapterReaderJumpRequest } from "../components/chapter-reader";
import { EditorTabs, EmptyEditorTabs } from "../components/editor-tabs";
import { NoteEditor } from "../components/note-editor";
import { PageLoadingOverlay } from "../components/page-loading-overlay";
import { WritingSidebar } from "../components/writing-sidebar";
import { useNoteTree } from "../hooks/use-notes";
import { useVolumeTree } from "../hooks/use-volumes";
import {
  resolveWritingEditorEntityFromSnapshot,
  type WritingEditorEntityResult,
} from "../hooks/use-writing-editor-entity";
import { useTabsStore, useActiveTabId, useTabs, useTabsLoaded } from "../store/use-tabs-store";
import { useWritingStore } from "../store/use-writing-store";

const PANEL_LAYOUT_KEY = "panel-layout.writing";
const PANEL_IDS = ["left-sidebar", "editor", "right-sidebar"];
const SummaryPanel = lazy(() =>
  import("../components/summary-panel").then((module) => ({ default: module.SummaryPanel })),
);

function blurMobileEditorElement(): void {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement)) return;

  const isTextInput =
    activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement;

  if (!isTextInput && !activeElement.isContentEditable) return;

  activeElement.blur();
}

export function WritingPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const editorSidebarControls = useEditorSidebarControls();
  const { projectId } = useParams<{ projectId: string }>();
  const { appendToAssistant, closeAssistantSidebar, isMobile, openAssistantSidebar } =
    useAppShell();
  const isAssistantSidebarOpen = useAssistantSidebarOpen();

  const {
    setCurrentChapter,
    hydrateSidebarView,
    chapterEditorMode,
    setChapterEditorMode,
    requestSidebarSyncToChapter,
  } = useWritingStore(
    useShallow((state) => ({
      setCurrentChapter: state.setCurrentChapter,
      hydrateSidebarView: state.hydrateSidebarView,
      chapterEditorMode: state.chapterEditorMode,
      setChapterEditorMode: state.setChapterEditorMode,
      requestSidebarSyncToChapter: state.requestSidebarSyncToChapter,
    })),
  );
  const {
    openTab,
    openSingleTab,
    replaceActiveChapterTab,
    syncTabsWithChapters,
    syncTabs,
    closeAllTabs,
    closeTab,
    setCurrentProject,
    updateTabScrollPosition,
  } = useTabsStore();
  const activeTabId = useActiveTabId();
  const tabs = useTabs();
  const isTabsLoaded = useTabsLoaded();
  const panelLayout = usePersistedPanelLayout(PANEL_LAYOUT_KEY, PANEL_IDS, !isMobile);

  const activeTab = useMemo(() => tabs.find((t) => t.id === activeTabId), [tabs, activeTabId]);
  const activeRefId = useMemo(() => activeTab?.refId ?? null, [activeTab]);
  const activeType = useMemo(() => activeTab?.type ?? "chapter", [activeTab]);

  const currentChapterId = useMemo(
    () => (activeTab?.type === "chapter" ? activeTab.refId : null),
    [activeTab],
  );
  const activeEditorScrollTop = activeTab?.scrollTop ?? 0;

  const { data: chaptersData, isLoading: isChaptersLoading } = useVolumeTree(projectId ?? "");

  const { data: noteTreeData } = useNoteTree(projectId ?? "");

  const isPageLoading = !isTabsLoaded || isChaptersLoading;

  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const mobileSidebarSwipeRef = useMobileSidebarSwipe({
    isEnabled: isMobile,
    isOpen: isSidebarOpen,
    onOpen: () => setIsSidebarOpen(true),
    onClose: () => setIsSidebarOpen(false),
    onSwipe: blurMobileEditorElement,
  });
  const [isSummaryOpen, setIsSummaryOpen] = useState(false);
  const [hasOpenedSummary, setHasOpenedSummary] = useState(false);
  const [hasEditorSelection, setHasEditorSelection] = useState(false);
  const addSelectionToConversationRef = useRef<(() => void) | null>(null);
  const [readModeEntry, setReadModeEntry] = useState<{
    chapterId: string;
    scrollTop: number;
    snapshot: Chapter | null;
    serverChapter: Chapter | null;
  } | null>(null);
  const [pendingReadModeEntry, setPendingReadModeEntry] = useState<{
    chapterId: string;
    scrollTop: number;
    snapshot: Chapter | null;
    serverChapter: Chapter | null;
  } | null>(null);
  const pendingReadModeEntryRef = useRef<{
    chapterId: string;
    scrollTop: number;
    snapshot: Chapter | null;
    serverChapter: Chapter | null;
  } | null>(null);
  const [editModeSeedData, setEditModeSeedData] =
    useState<WritingEditorEntityResult<Chapter> | null>(null);
  const activeRefIdRef = useRef<string | null>(activeRefId);
  activeRefIdRef.current = activeRefId;
  const activeTypeRef = useRef<"chapter" | "note">(activeType);
  activeTypeRef.current = activeType;
  const [readerJumpRequest, setReaderJumpRequest] = useState<ChapterReaderJumpRequest | null>(null);
  const readerJumpSequenceRef = useRef(0);
  const [editorScrollRequest, setEditorScrollRequest] = useState<
    (EditorScrollRequest & { type: "chapter" | "note"; entityId: string }) | null
  >(null);
  const editorScrollSequenceRef = useRef(0);
  const toolJumpSequenceRef = useRef(0);
  const [assistantState, setAssistantState] = useState<AssistantSidebarState>({
    agentStatus: "idle",
    isAgentRunning: false,
  });

  const isAgentLocked = useMemo(
    () => assistantState.isAgentRunning,
    [assistantState.isAgentRunning],
  );
  const isViewingSubagent = assistantState.conversationDescriptor?.kind === "subagent";

  useEffect(() => {
    void hydrateSidebarView();
  }, [hydrateSidebarView]);

  const allChapters = useMemo(
    () => chaptersData?.volumes.flatMap((volume) => volume.chapters) ?? [],
    [chaptersData],
  );

  const isChapterReadMode =
    chapterEditorMode === "read" &&
    activeType === "chapter" &&
    allChapters.length > 0 &&
    Boolean(readModeEntry?.chapterId ?? activeRefId);
  const isEnteringReadMode =
    !isChapterReadMode &&
    pendingReadModeEntry !== null &&
    activeType === "chapter" &&
    allChapters.length > 0;
  const activeReaderEntry = isChapterReadMode ? readModeEntry : pendingReadModeEntry;

  const allNotes = useMemo(() => {
    if (!noteTreeData) return [];
    const notes: { id: string; title: string }[] = [];
    const walk = (categories: typeof noteTreeData.categories) => {
      for (const cat of categories) {
        for (const n of cat.notes) {
          notes.push({ id: n.id, title: n.title });
        }
        walk(cat.categories);
      }
    };
    walk(noteTreeData.categories);
    for (const n of noteTreeData.rootNotes) {
      notes.push({ id: n.id, title: n.title });
    }
    return notes;
  }, [noteTreeData]);

  const allNotesRef = useRef(allNotes);
  allNotesRef.current = allNotes;
  const allChaptersRef = useRef(allChapters);
  allChaptersRef.current = allChapters;

  useEffect(() => {
    if (!projectId || isMobile || !isTabsLoaded || isChapterReadMode) return;
    let active = true;
    const toInfo = (tab: (typeof tabs)[number], currentActiveId: string | null): PluginTabInfo => ({
      id: tab.id,
      area: "editor",
      kind: tab.type,
      ...(tab.refId !== null ? { entityId: tab.refId } : {}),
      title: tab.title,
      active: tab.id === currentActiveId,
      locked: tab.isLocked,
    });
    const requireStore = () => {
      const store = useTabsStore.getState();
      if (!active || store.currentProjectId !== projectId) {
        throw new Error("Tab host changed");
      }
      return store;
    };
    const list = () => {
      const state = requireStore();
      return state.tabs.map((tab) => toInfo(tab, state.activeTabId));
    };
    const unregister = registerPluginTabHost("editor", {
      projectId,
      supportedKinds: ["chapter", "note"],
      list,
      getActiveTabId: () => requireStore().activeTabId,
      open: async ({ kind, entityId, title, activate }) => {
        if (kind !== "chapter" && kind !== "note") {
          throw new Error(`Unsupported editor tab kind: ${kind}`);
        }
        if (!entityId) throw new Error("Missing entityId");
        let resolvedTitle = title;
        if (kind === "chapter") {
          let match = allChaptersRef.current.find((item) => item.id === entityId);
          if (!match) {
            const latest = await queryClient.fetchQuery({
              queryKey: ["volume-tree", projectId],
              queryFn: () => fetchChapters(projectId),
              staleTime: 0,
            });
            match = latest.volumes
              .flatMap((volume) => volume.chapters)
              .find((item) => item.id === entityId);
          }
          if (!match) throw new Error("Chapter not found in the current project");
          resolvedTitle ??= match.title;
        } else {
          let match = allNotesRef.current.find((item) => item.id === entityId);
          if (!match) {
            const latest = await queryClient.fetchQuery({
              queryKey: ["note-tree", projectId],
              queryFn: () => fetchNoteTree(projectId),
              staleTime: 0,
            });
            const walk = (categories: typeof latest.categories): { id: string; title: string }[] =>
              categories.flatMap((cat) => [...cat.notes, ...walk(cat.categories)]);
            match = [...walk(latest.categories), ...latest.rootNotes].find(
              (item) => item.id === entityId,
            );
          }
          if (!match) throw new Error("Note not found in the current project");
          resolvedTitle ??= match.title;
        }
        const store = requireStore();
        store.openTab(entityId, resolvedTitle, kind, {
          activate,
          customTitle: title !== undefined,
        });
        const next = requireStore();
        const target = next.tabs.find((tab) => tab.type === kind && tab.refId === entityId);
        if (!target) {
          throw new Error("Cannot open tab: no evictable unlocked tab available");
        }
        return toInfo(target, next.activeTabId);
      },
      activate: (tabId) => {
        const store = requireStore();
        const target = store.tabs.find((tab) => tab.id === tabId);
        if (!target) throw new Error("Tab not found");
        store.setActiveTab(tabId);
        return toInfo(target, tabId);
      },
      close: (tabId) => {
        const store = requireStore();
        const target = store.tabs.find((tab) => tab.id === tabId);
        if (!target) throw new Error("Tab not found");
        if (target.isLocked) throw new Error("Locked tab cannot be closed");
        store.closeTab(tabId);
        return { closedIds: [tabId], activeTabId: requireStore().activeTabId };
      },
      closeOthers: (tabId) => {
        const store = requireStore();
        if (!store.tabs.some((tab) => tab.id === tabId)) throw new Error("Tab not found");
        const closedIds = store.tabs
          .filter((tab) => tab.id !== tabId && !tab.isLocked)
          .map((tab) => tab.id);
        store.closeOtherTabs(tabId);
        return { closedIds, activeTabId: requireStore().activeTabId };
      },
      closeAll: () => {
        const store = requireStore();
        const closedIds = store.tabs.filter((tab) => !tab.isLocked).map((tab) => tab.id);
        store.closeAllTabs();
        return { closedIds, activeTabId: requireStore().activeTabId };
      },
      reorder: (activeId, overId) => {
        const store = requireStore();
        if (
          !store.tabs.some((tab) => tab.id === activeId) ||
          !store.tabs.some((tab) => tab.id === overId)
        ) {
          throw new Error("Tab not found");
        }
        store.reorderTabs(activeId, overId);
        const next = requireStore();
        return next.tabs.map((tab) => toInfo(tab, next.activeTabId));
      },
      setLocked: (tabId, locked) => {
        const store = requireStore();
        const target = store.tabs.find((tab) => tab.id === tabId);
        if (!target) throw new Error("Tab not found");
        if (target.isLocked !== locked) store.toggleLock(tabId);
        const next = requireStore();
        return toInfo(next.tabs.find((tab) => tab.id === tabId)!, next.activeTabId);
      },
    });
    return () => {
      active = false;
      unregister();
    };
  }, [isChapterReadMode, isMobile, isTabsLoaded, projectId, queryClient]);

  const hasInitialized = useRef(false);
  const initialChapterNavigationSequenceRef = useRef(0);
  const prevProjectIdRef = useRef<string | null>(null);
  const [initialCurrentChapterNavigationKey, setInitialCurrentChapterNavigationKey] = useState<
    string | null
  >(null);

  useEffect(() => {
    if (!projectId) return;

    if (prevProjectIdRef.current !== projectId) {
      hasInitialized.current = false;
      prevProjectIdRef.current = projectId;
      setChapterEditorMode("edit");
      setReadModeEntry(null);
      pendingReadModeEntryRef.current = null;
      setPendingReadModeEntry(null);
      setEditModeSeedData(null);
      setReaderJumpRequest(null);
      initialChapterNavigationSequenceRef.current += 1;
      setInitialCurrentChapterNavigationKey(
        `${projectId}:${initialChapterNavigationSequenceRef.current}`,
      );
    }

    const loadProject = async () => {
      await setCurrentProject(projectId);
    };

    loadProject();
  }, [projectId, setChapterEditorMode, setCurrentProject]);

  useEffect(() => {
    if (!isTabsLoaded || isChaptersLoading || !chaptersData) return;
    syncTabsWithChapters(allChapters);
  }, [allChapters, chaptersData, isChaptersLoading, syncTabsWithChapters, isTabsLoaded]);

  useEffect(() => {
    if (!isTabsLoaded || !noteTreeData) return;
    syncTabs(allNotes, "note");
  }, [allNotes, noteTreeData, syncTabs, isTabsLoaded]);

  useEffect(() => {
    if (!isMobile || !isTabsLoaded || tabs.length <= 1) return;

    const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
    if (activeTab.refId) {
      openSingleTab(activeTab.refId, activeTab.title, activeTab.type, {
        customTitle: activeTab.customTitle,
      });
    } else {
      closeAllTabs();
    }
  }, [activeTabId, closeAllTabs, isMobile, isTabsLoaded, openSingleTab, tabs]);

  useEffect(() => {
    if (!projectId || !isTabsLoaded || hasInitialized.current) return;

    if (!activeTabId) setInitialCurrentChapterNavigationKey(null);
    hasInitialized.current = true;
  }, [activeTabId, isTabsLoaded, projectId]);

  // Consume one-shot read->edit seed data right after ChapterEditor mounts with it
  // so subsequent tab switches never reuse a stale snapshot.
  useEffect(() => {
    if (!editModeSeedData || isChapterReadMode) return;
    setEditModeSeedData(null);
  }, [editModeSeedData, isChapterReadMode]);

  useEffect(() => {
    if (isChapterReadMode) return;
    setCurrentChapter(currentChapterId);
  }, [currentChapterId, isChapterReadMode, setCurrentChapter]);

  useEffect(() => {
    if (!isMobile || !currentChapterId) return;

    const frameId = window.requestAnimationFrame(() => {
      // Mobile browsers may restore editor/title focus after chapter navigation.
      blurMobileEditorElement();
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [currentChapterId, isMobile]);

  const handleSelectItem = useCallback(
    (refId: string, title: string, type: "chapter" | "note" = "chapter") => {
      if (isMobile) {
        openSingleTab(refId, title, type);
        setIsSidebarOpen(false);
        return;
      }

      openTab(refId, title, type);
    },
    [openSingleTab, openTab, isMobile],
  );

  const handleChapterSelect = useCallback(
    (chapterId: string, chapterTitle: string) => {
      if (isChapterReadMode) {
        readerJumpSequenceRef.current += 1;
        setReaderJumpRequest({ chapterId, sequence: readerJumpSequenceRef.current });
        if (isMobile) {
          setIsSidebarOpen(false);
        }
        return;
      }
      if (pendingReadModeEntryRef.current) {
        pendingReadModeEntryRef.current = null;
        setPendingReadModeEntry(null);
      }
      handleSelectItem(chapterId, chapterTitle, "chapter");
    },
    [handleSelectItem, isChapterReadMode, isMobile],
  );

  const handleEnterReadMode = useCallback(
    ({
      chapter,
      serverChapter,
      scrollTop,
    }: {
      chapter: Chapter;
      serverChapter?: Chapter;
      scrollTop: number;
    }) => {
      setHasEditorSelection(false);
      setEditModeSeedData(null);
      const nextPending = {
        chapterId: chapter.id,
        scrollTop,
        snapshot: chapter,
        serverChapter: serverChapter ?? null,
      };
      pendingReadModeEntryRef.current = nextPending;
      setPendingReadModeEntry(nextPending);
      setReaderJumpRequest(null);
    },
    [],
  );

  const handleReadModeReady = useCallback(() => {
    const pending = pendingReadModeEntryRef.current;
    if (!pending) return;
    pendingReadModeEntryRef.current = null;
    setPendingReadModeEntry(null);
    // Abort if the user navigated to a different chapter or note while preloading.
    if (activeTypeRef.current !== "chapter" || activeRefIdRef.current !== pending.chapterId) {
      return;
    }
    setReadModeEntry(pending);
    setCurrentChapter(pending.chapterId);
    setChapterEditorMode("read");
  }, [setChapterEditorMode, setCurrentChapter]);

  const handleExitReadMode = useCallback(
    async ({
      chapterId,
      title,
      scrollTop,
      chapter,
    }: {
      chapterId: string;
      title: string;
      scrollTop: number;
      chapter?: Chapter | null;
    }) => {
      const tabActivated = replaceActiveChapterTab(chapterId, title, scrollTop);
      if (tabActivated) {
        const capturedServerChapter =
          readModeEntry?.chapterId === chapterId ? readModeEntry.serverChapter : null;
        const cachedServerChapter = queryClient.getQueryData<Chapter>(["chapter", chapterId]);
        let authoritativeEntity: Chapter | null | undefined =
          capturedServerChapter ?? cachedServerChapter ?? chapter;
        if (capturedServerChapter && cachedServerChapter) {
          const capturedTime = Date.parse(capturedServerChapter.updatedAt);
          const cachedTime = Date.parse(cachedServerChapter.updatedAt);
          if (
            Number.isFinite(cachedTime) &&
            (!Number.isFinite(capturedTime) || cachedTime > capturedTime)
          ) {
            authoritativeEntity = cachedServerChapter;
          }
        }
        const resolvedSeed = authoritativeEntity
          ? await resolveWritingEditorEntityFromSnapshot("chapter", authoritativeEntity, {
              allowDeleteWorkingCopy: false,
            })
          : null;
        setEditModeSeedData(resolvedSeed);
        setCurrentChapter(chapterId);
      } else {
        setEditModeSeedData(null);
      }
      setReadModeEntry(null);
      pendingReadModeEntryRef.current = null;
      setPendingReadModeEntry(null);
      setReaderJumpRequest(null);
      setChapterEditorMode("edit");
    },
    [queryClient, readModeEntry, replaceActiveChapterTab, setChapterEditorMode, setCurrentChapter],
  );

  const handleReaderActiveChapterChange = useCallback(
    (chapterId: string, syncSidebar: boolean) => {
      setCurrentChapter(chapterId);
      if (syncSidebar) {
        requestSidebarSyncToChapter(chapterId);
      }
    },
    [requestSidebarSyncToChapter, setCurrentChapter],
  );

  const handleEditorScrollPositionChange = useCallback(
    (type: "chapter" | "note", entityId: string, scrollTop: number) => {
      updateTabScrollPosition(`${type}:${entityId}`, scrollTop);
    },
    [updateTabScrollPosition],
  );

  const handleChapterScrollPositionChange = useCallback(
    (chapterId: string, scrollTop: number) => {
      handleEditorScrollPositionChange("chapter", chapterId, scrollTop);
    },
    [handleEditorScrollPositionChange],
  );

  const handleNoteScrollPositionChange = useCallback(
    (noteId: string, scrollTop: number) => {
      handleEditorScrollPositionChange("note", noteId, scrollTop);
    },
    [handleEditorScrollPositionChange],
  );

  const handleNoteSelect = useCallback(
    (noteId: string, noteTitle: string) => {
      if (pendingReadModeEntryRef.current) {
        pendingReadModeEntryRef.current = null;
        setPendingReadModeEntry(null);
      }
      if (isChapterReadMode) {
        setChapterEditorMode("edit");
        setReadModeEntry(null);
        setReaderJumpRequest(null);
      }
      handleSelectItem(noteId, noteTitle, "note");
    },
    [handleSelectItem, isChapterReadMode, setChapterEditorMode],
  );

  const handleAddToConversation = useCallback(
    (markup: string) => {
      if (!markup.trim()) return;

      if (isMobile && !isAssistantSidebarOpen) {
        openAssistantSidebar();
        window.requestAnimationFrame(() => {
          appendToAssistant(markup);
        });
        return;
      }

      appendToAssistant(markup);
    },
    [appendToAssistant, isAssistantSidebarOpen, isMobile, openAssistantSidebar],
  );

  const handleEditorScrollRequestHandled = useCallback((seq: number) => {
    setEditorScrollRequest((current) => (current?.seq === seq ? null : current));
  }, []);

  const handleJumpToToolTarget = useCallback(
    async (target: ResolvedToolJumpTarget): Promise<boolean> => {
      if (target.kind !== "chapter" && target.kind !== "note") {
        return false;
      }

      const jumpSeq = ++toolJumpSequenceRef.current;
      let resolvedTitle = target.title;
      if (target.kind === "chapter") {
        let matched = allChapters.find((chapter) => chapter.id === target.entityId);
        if (!matched && projectId) {
          const latestTree = await queryClient.fetchQuery({
            queryKey: ["volume-tree", projectId],
            queryFn: () => fetchChapters(projectId),
          });
          if (jumpSeq !== toolJumpSequenceRef.current) return true;
          matched = latestTree.volumes
            .flatMap((volume) => volume.chapters)
            .find((chapter) => chapter.id === target.entityId);
        }
        if (!matched) {
          toast.error(t("rightSidebar.loadFailed"));
          return true;
        }
        resolvedTitle = matched.title;
      } else {
        let matched = allNotes.find((note) => note.id === target.entityId);
        if (!matched && projectId) {
          const latestTree = await queryClient.fetchQuery({
            queryKey: ["note-tree", projectId],
            queryFn: () => fetchNoteTree(projectId),
          });
          if (jumpSeq !== toolJumpSequenceRef.current) return true;
          const walk = (
            categories: typeof latestTree.categories,
          ): { id: string; title: string }[] =>
            categories.flatMap((cat) => [...cat.notes, ...walk(cat.categories)]);
          const latestNotes = [...walk(latestTree.categories), ...latestTree.rootNotes];
          matched = latestNotes.find((note) => note.id === target.entityId);
        }
        if (!matched) {
          toast.error(t("rightSidebar.loadFailed"));
          return true;
        }
        resolvedTitle = matched.title;
      }

      if (jumpSeq !== toolJumpSequenceRef.current) return true;

      if (pendingReadModeEntryRef.current) {
        pendingReadModeEntryRef.current = null;
        setPendingReadModeEntry(null);
      }
      if (isChapterReadMode) {
        setChapterEditorMode("edit");
        setReadModeEntry(null);
        setReaderJumpRequest(null);
      }

      handleSelectItem(target.entityId, resolvedTitle, target.kind);
      if (target.scrollToLine != null && target.scrollToLine >= 1) {
        editorScrollSequenceRef.current += 1;
        setEditorScrollRequest({
          type: target.kind,
          entityId: target.entityId,
          line: target.scrollToLine,
          seq: editorScrollSequenceRef.current,
        });
      } else {
        setEditorScrollRequest(null);
      }
      if (isMobile) {
        closeAssistantSidebar();
      }
      return true;
    },
    [
      allChapters,
      allNotes,
      closeAssistantSidebar,
      handleSelectItem,
      isChapterReadMode,
      isMobile,
      projectId,
      queryClient,
      setChapterEditorMode,
      t,
    ],
  );

  const handleOpenSummary = useCallback(() => {
    setHasOpenedSummary(true);
    setIsSummaryOpen(true);
  }, []);

  const handleSummaryOpenChange = useCallback((open: boolean) => {
    if (open) setHasOpenedSummary(true);
    setIsSummaryOpen(open);
  }, []);

  if (!projectId) {
    return null;
  }

  const sidebarContent = (
    <WritingSidebar
      projectId={projectId}
      onChapterSelect={handleChapterSelect}
      onNoteSelect={handleNoteSelect}
      isAgentLocked={isAgentLocked}
      onAddToConversation={isViewingSubagent ? undefined : handleAddToConversation}
      initialCurrentChapterNavigationKey={initialCurrentChapterNavigationKey}
      onOpenSummary={handleOpenSummary}
    />
  );

  return (
    <Box
      {...mobileSidebarSwipeRef}
      className="writing-page-root mobile-sidebar-swipe-surface"
    >
      <PageLoadingOverlay isLoading={isPageLoading} />

      <Box className="writing-page-shell">
        {!isMobile && panelLayout.isLoaded ? (
          <Group
            orientation="horizontal"
            className="writing-page-group"
            defaultLayout={panelLayout.defaultLayout}
            onLayoutChanged={panelLayout.onLayoutChanged}
          >
            <Panel
              id="left-sidebar"
              className="editor-sidebar-panel"
              defaultSize={300}
              minSize={250}
              maxSize={400}
              groupResizeBehavior="preserve-pixel-size"
              panelRef={editorSidebarControls.panelRef}
              data-sidebar-transitioning={editorSidebarControls.isLeftTransitioning || undefined}
              collapsible
              collapsedSize={0}
              onResize={editorSidebarControls.onLeftResize}
            >
              <EditorSidebarPanelContent controls={editorSidebarControls}>
                <Box className="writing-page-sidebar writing-page-sidebar--left">
                  {sidebarContent}
                </Box>
              </EditorSidebarPanelContent>
            </Panel>

            <Separator
              className="resize-handle writing-page-separator"
              disabled={!editorSidebarControls.isLeftOpen}
            />

            <Panel
              id="editor"
              minSize={30}
            >
              <EditorSidebarControlsContext.Provider value={editorSidebarControls}>
                <div className="writing-page-editor-shell">
                  {!isChapterReadMode && (
                    <EditorTabs
                      onAddToConversation={isViewingSubagent ? undefined : handleAddToConversation}
                    />
                  )}

                  <Box className="writing-page-content-fill">
                    {(isChapterReadMode || isEnteringReadMode) && (
                      <div
                        className={
                          isChapterReadMode
                            ? "writing-page-reader-layer"
                            : "writing-page-reader-layer writing-page-reader-layer--preloading"
                        }
                      >
                        <ChapterReader
                          key={`reader:${projectId}`}
                          projectId={projectId}
                          chapters={allChapters}
                          initialChapterId={
                            activeReaderEntry?.chapterId ?? activeRefId ?? allChapters[0].id
                          }
                          initialOffsetInChapter={
                            activeReaderEntry?.scrollTop ?? activeEditorScrollTop
                          }
                          initialChapterSnapshot={activeReaderEntry?.snapshot}
                          jumpRequest={readerJumpRequest}
                          isPreloading={isEnteringReadMode}
                          onReady={handleReadModeReady}
                          onExitReadMode={handleExitReadMode}
                          onActiveChapterChange={handleReaderActiveChapterChange}
                        />
                      </div>
                    )}
                    {!isChapterReadMode &&
                      (activeTabId ? (
                        activeType === "note" ? (
                          <NoteEditor
                            noteId={activeRefId}
                            onCloseTab={
                              activeTabId && !activeTab?.isLocked
                                ? () => closeTab(activeTabId)
                                : undefined
                            }
                            scrollTop={activeEditorScrollTop}
                            projectId={projectId}
                            isAgentLocked={isAgentLocked}
                            onScrollPositionChange={handleNoteScrollPositionChange}
                            scrollRequest={
                              editorScrollRequest?.type === "note" &&
                              editorScrollRequest.entityId === activeRefId
                                ? { line: editorScrollRequest.line, seq: editorScrollRequest.seq }
                                : null
                            }
                            onScrollRequestHandled={handleEditorScrollRequestHandled}
                          />
                        ) : (
                          <ChapterEditor
                            chapterId={activeRefId}
                            initialChapterData={
                              editModeSeedData?.entity.id === activeRefId ? editModeSeedData : null
                            }
                            onCloseTab={
                              activeTabId && !activeTab?.isLocked
                                ? () => closeTab(activeTabId)
                                : undefined
                            }
                            scrollTop={activeEditorScrollTop}
                            isAgentLocked={isAgentLocked}
                            onScrollPositionChange={handleChapterScrollPositionChange}
                            scrollRequest={
                              editorScrollRequest?.type === "chapter" &&
                              editorScrollRequest.entityId === activeRefId
                                ? { line: editorScrollRequest.line, seq: editorScrollRequest.seq }
                                : null
                            }
                            onScrollRequestHandled={handleEditorScrollRequestHandled}
                            onEnterReadMode={
                              allChapters.length > 0 ? handleEnterReadMode : undefined
                            }
                            isEnteringReadMode={isEnteringReadMode}
                            onAddToConversation={
                              isViewingSubagent ? undefined : handleAddToConversation
                            }
                          />
                        )
                      ) : (
                        <EmptyEditorTabs />
                      ))}
                  </Box>
                </div>
              </EditorSidebarControlsContext.Provider>
            </Panel>

            <RightSidebarPanel id="right-sidebar">
              <Box className="writing-page-sidebar writing-page-sidebar--right">
                <AssistantSidebarHost
                  projectId={projectId}
                  onStateChange={setAssistantState}
                  onOpenMentionChapter={handleChapterSelect}
                  onJumpToToolTarget={handleJumpToToolTarget}
                  isMobileOverlay={false}
                />
              </Box>
            </RightSidebarPanel>
          </Group>
        ) : isMobile ? (
          <Flex className="writing-page-mobile-layout">
            <div className="writing-page-editor-shell writing-page-editor-shell--mobile">
              {!isChapterReadMode && (
                <Flex
                  align="center"
                  justify="between"
                  px="3"
                  py="2"
                  className="writing-page-mobile-topbar"
                >
                  <Flex
                    align="center"
                    gap="1"
                  >
                    <MobileAppSidebarTrigger />
                    <Tooltip content={t("writing.chapters")}>
                      <IconButton
                        variant="ghost"
                        color="gray"
                        highContrast
                        size="2"
                        aria-label={t("writing.chapters")}
                        onClick={() => setIsSidebarOpen((open) => !open)}
                      >
                        <List size={18} />
                      </IconButton>
                    </Tooltip>
                  </Flex>

                  <Flex
                    align="center"
                    gap="1"
                  >
                    {!isViewingSubagent && hasEditorSelection && (
                      <Tooltip content={t("editor.addSelectedToConversation")}>
                        <IconButton
                          variant="ghost"
                          color="gray"
                          highContrast
                          size="2"
                          aria-label={t("editor.addSelectedToConversation")}
                          onClick={() => addSelectionToConversationRef.current?.()}
                        >
                          <MessageSquareQuote size={18} />
                        </IconButton>
                      </Tooltip>
                    )}
                    <Tooltip content={t("assistant.mobileTitle")}>
                      <IconButton
                        variant="ghost"
                        color="gray"
                        highContrast
                        size="2"
                        aria-label={t("assistant.mobileTitle")}
                        onClick={openAssistantSidebar}
                      >
                        <Bot size={18} />
                      </IconButton>
                    </Tooltip>
                  </Flex>
                </Flex>
              )}

              <Box className="writing-page-content-fill">
                {(isChapterReadMode || isEnteringReadMode) && (
                  <div
                    className={
                      isChapterReadMode
                        ? "writing-page-reader-layer"
                        : "writing-page-reader-layer writing-page-reader-layer--preloading"
                    }
                  >
                    <ChapterReader
                      key={`reader:${projectId}`}
                      projectId={projectId}
                      chapters={allChapters}
                      initialChapterId={
                        activeReaderEntry?.chapterId ?? activeRefId ?? allChapters[0].id
                      }
                      initialOffsetInChapter={activeReaderEntry?.scrollTop ?? activeEditorScrollTop}
                      initialChapterSnapshot={activeReaderEntry?.snapshot}
                      jumpRequest={readerJumpRequest}
                      isMobile
                      isPreloading={isEnteringReadMode}
                      onReady={handleReadModeReady}
                      onExitReadMode={handleExitReadMode}
                      onActiveChapterChange={handleReaderActiveChapterChange}
                    />
                  </div>
                )}
                {!isChapterReadMode &&
                  (activeTabId ? (
                    activeType === "note" ? (
                      <NoteEditor
                        noteId={activeRefId}
                        onCloseTab={
                          activeTabId && !activeTab?.isLocked
                            ? () => closeTab(activeTabId)
                            : undefined
                        }
                        scrollTop={activeEditorScrollTop}
                        projectId={projectId}
                        isAgentLocked={isAgentLocked}
                        onScrollPositionChange={handleNoteScrollPositionChange}
                        scrollRequest={
                          editorScrollRequest?.type === "note" &&
                          editorScrollRequest.entityId === activeRefId
                            ? { line: editorScrollRequest.line, seq: editorScrollRequest.seq }
                            : null
                        }
                        onScrollRequestHandled={handleEditorScrollRequestHandled}
                      />
                    ) : (
                      <ChapterEditor
                        chapterId={activeRefId}
                        initialChapterData={
                          editModeSeedData?.entity.id === activeRefId ? editModeSeedData : null
                        }
                        onCloseTab={
                          activeTabId && !activeTab?.isLocked
                            ? () => closeTab(activeTabId)
                            : undefined
                        }
                        scrollTop={activeEditorScrollTop}
                        isAgentLocked={isAgentLocked}
                        onScrollPositionChange={handleChapterScrollPositionChange}
                        scrollRequest={
                          editorScrollRequest?.type === "chapter" &&
                          editorScrollRequest.entityId === activeRefId
                            ? { line: editorScrollRequest.line, seq: editorScrollRequest.seq }
                            : null
                        }
                        onScrollRequestHandled={handleEditorScrollRequestHandled}
                        onEnterReadMode={allChapters.length > 0 ? handleEnterReadMode : undefined}
                        isEnteringReadMode={isEnteringReadMode}
                        onAddToConversation={
                          isViewingSubagent ? undefined : handleAddToConversation
                        }
                        onSelectionChange={setHasEditorSelection}
                        addSelectionToConversationRef={addSelectionToConversationRef}
                      />
                    )
                  ) : (
                    <EmptyEditorTabs />
                  ))}
              </Box>

              <motion.div
                initial={false}
                animate={{ opacity: isSidebarOpen ? 1 : 0 }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                onClick={() => setIsSidebarOpen(false)}
                className="writing-page-mobile-sidebar-backdrop"
                style={{ pointerEvents: isSidebarOpen ? "auto" : "none" }}
              />

              <Box
                className="mobile-sidebar-sheet writing-page-mobile-sidebar-sheet"
                data-open={String(isSidebarOpen)}
              >
                <WritingSidebar
                  projectId={projectId}
                  onChapterSelect={handleChapterSelect}
                  onNoteSelect={handleNoteSelect}
                  isAgentLocked={isAgentLocked}
                  onAddToConversation={isViewingSubagent ? undefined : handleAddToConversation}
                  compact
                  initialCurrentChapterNavigationKey={initialCurrentChapterNavigationKey}
                  onOpenSummary={handleOpenSummary}
                />
              </Box>
            </div>
          </Flex>
        ) : (
          <PanelLayoutLoading />
        )}
      </Box>

      {isMobile && (
        <AssistantSidebarHost
          projectId={projectId}
          onStateChange={setAssistantState}
          onOpenMentionChapter={handleChapterSelect}
          onJumpToToolTarget={handleJumpToToolTarget}
          isMobileOverlay
        />
      )}

      {hasOpenedSummary && (
        <Suspense fallback={null}>
          <SummaryPanel
            projectId={projectId}
            open={isSummaryOpen}
            onOpenChange={handleSummaryOpenChange}
            trigger={null}
          />
        </Suspense>
      )}
    </Box>
  );
}
