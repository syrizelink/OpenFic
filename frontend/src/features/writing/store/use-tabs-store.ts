/**
 * Editor Tabs Store
 *
 * 编辑器标签页状态管理，使用 Zustand + Dexie (IndexedDB) 持久化。
 * 按项目 ID 隔离存储，切换项目时自动加载对应的标签页状态。
 */

import { create } from "zustand";

import { getProjectTabs, setProjectTabs, type EditorTabRecord } from "@/lib/local-db";

import type { EditorTab } from "../lib/tab.types";
import { MAX_TABS } from "../lib/tab.types";

interface TabsState {
  currentProjectId: string | null;
  tabs: EditorTab[];
  activeTabId: string | null;
  isLoaded: boolean;
}

interface TabsActions {
  setCurrentProject: (projectId: string) => Promise<void>;
  openTab: (
    refId: string,
    title: string,
    type?: "chapter" | "note",
    options?: { activate?: boolean; customTitle?: boolean },
  ) => void;
  openSingleTab: (
    refId: string,
    title: string,
    type?: "chapter" | "note",
    options?: { customTitle?: boolean },
  ) => void;
  replaceActiveChapterTab: (chapterId: string, title: string, scrollTop: number) => boolean;
  closeTab: (tabId: string) => void;
  closeOtherTabs: (tabId: string) => void;
  closeAllTabs: () => void;
  setActiveTab: (tabId: string | null) => void;
  toggleLock: (tabId: string) => void;
  updateTabTitle: (
    tabId: string,
    title: string,
    options?: { preserveCustomTitle?: boolean },
  ) => void;
  updateTabScrollPosition: (tabId: string, scrollTop: number) => void;
  syncTabsWithChapters: (chapters: { id: string; title: string }[]) => void;
  syncTabs: (items: { id: string; title: string }[], type: "chapter" | "note") => void;
  removeTabsByReference: (type: "chapter" | "note", refId: string) => void;
  reorderTabs: (activeId: string, overId: string) => void;
}

type TabsStore = TabsState & TabsActions;

export function removeTabsByReference(
  tabs: EditorTab[],
  activeTabId: string | null,
  type: "chapter" | "note",
  refId: string,
): { tabs: EditorTab[]; activeTabId: string | null } {
  const nextTabs = tabs.filter((tab) => tab.type !== type || tab.refId !== refId);
  const nextActiveTabId = nextTabs.some((tab) => tab.id === activeTabId)
    ? activeTabId
    : (nextTabs[0]?.id ?? null);

  return { tabs: nextTabs, activeTabId: nextActiveTabId };
}

function toRecord(tab: EditorTab): EditorTabRecord {
  return {
    id: tab.id,
    refId: tab.refId,
    type: tab.type,
    title: tab.title,
    isLocked: tab.isLocked,
    scrollTop: tab.scrollTop,
    ...(tab.customTitle ? { customTitle: true } : {}),
  };
}

function fromRecord(record: EditorTabRecord): EditorTab {
  const type = (record.type as "chapter" | "note") || "chapter";
  const refId = record.refId ?? record.chapterId ?? null;
  const scrollTop = Number.isFinite(record.scrollTop) ? Math.max(0, record.scrollTop!) : 0;
  return {
    id: record.id,
    type,
    refId,
    title: record.title,
    isLocked: record.isLocked,
    scrollTop,
    ...(record.customTitle ? { customTitle: true } : {}),
  };
}

async function persistTabs(
  projectId: string | null,
  tabs: EditorTab[],
  activeTabId: string | null,
): Promise<void> {
  if (!projectId) return;
  await setProjectTabs(projectId, tabs.map(toRecord), activeTabId);
}

export const useTabsStore = create<TabsStore>()((set, get) => ({
  currentProjectId: null,
  tabs: [],
  activeTabId: null,
  isLoaded: false,

  setCurrentProject: async (projectId) => {
    const state = get();

    if (state.currentProjectId === projectId && state.isLoaded) return;

    if (state.currentProjectId !== projectId) {
      set({
        currentProjectId: projectId,
        tabs: [],
        activeTabId: null,
        isLoaded: false,
      });
    }

    const saved = await getProjectTabs(projectId);
    if (get().currentProjectId !== projectId) return;
    if (saved) {
      const tabs = saved.tabs.map(fromRecord).filter((tab) => tab.refId !== null);
      const activeTabId = tabs.some((tab) => tab.id === saved.activeTabId)
        ? saved.activeTabId
        : (tabs[0]?.id ?? null);
      set({
        currentProjectId: projectId,
        tabs,
        activeTabId,
        isLoaded: true,
      });
      if (tabs.length !== saved.tabs.length || activeTabId !== saved.activeTabId) {
        void persistTabs(projectId, tabs, activeTabId);
      }
    } else {
      set({
        currentProjectId: projectId,
        tabs: [],
        activeTabId: null,
        isLoaded: true,
      });
    }
  },

  openTab: (refId, title, type = "chapter", options) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const shouldActivate = options?.activate !== false;
    const isCustomTitle = options?.customTitle === true;

    const existingTab = tabs.find((t) => t.refId === refId && t.type === type);
    if (existingTab) {
      const nextTabs = isCustomTitle
        ? tabs.map((t) => (t.id === existingTab.id ? { ...t, title, customTitle: true } : t))
        : tabs;
      const nextActiveId = shouldActivate ? existingTab.id : activeTabId;
      if (isCustomTitle || shouldActivate) {
        set({ tabs: nextTabs, activeTabId: nextActiveId });
        persistTabs(currentProjectId, nextTabs, nextActiveId);
      }
      return;
    }

    let newTabs = [...tabs];

    if (tabs.length >= MAX_TABS) {
      const unlockIndex = tabs.findIndex(
        (t) => !t.isLocked && (shouldActivate || t.id !== activeTabId),
      );
      if (unlockIndex === -1) {
        return;
      }
      const tabToRemove = tabs[unlockIndex];
      newTabs = tabs.filter((t) => t.id !== tabToRemove.id);
    }

    const newTab: EditorTab = {
      id: `${type}:${refId}`,
      type,
      refId,
      title,
      isLocked: false,
      scrollTop: 0,
      ...(isCustomTitle ? { customTitle: true } : {}),
    };
    newTabs.push(newTab);
    const nextActiveId = shouldActivate ? newTab.id : activeTabId;

    set({
      tabs: newTabs,
      activeTabId: nextActiveId,
    });
    persistTabs(currentProjectId, newTabs, nextActiveId);
  },

  openSingleTab: (refId, title, type = "chapter", options) => {
    const { currentProjectId } = get();
    const newTab: EditorTab = {
      id: `${type}:${refId}`,
      type,
      refId,
      title,
      isLocked: false,
      scrollTop: 0,
      ...(options?.customTitle ? { customTitle: true } : {}),
    };

    set({
      tabs: [newTab],
      activeTabId: newTab.id,
    });
    persistTabs(currentProjectId, [newTab], newTab.id);
  },

  replaceActiveChapterTab: (chapterId, title, scrollTop) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const nextScrollTop = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
    const targetTabId = `chapter:${chapterId}`;

    // If the target chapter is already open in a tab, activate it and update its scroll position.
    const existingTab = tabs.find((t) => t.id === targetTabId);
    if (existingTab) {
      const newTabs = tabs.map((t) =>
        t.id === targetTabId
          ? { ...t, title: t.customTitle ? t.title : title, scrollTop: nextScrollTop }
          : t,
      );
      set({ tabs: newTabs, activeTabId: targetTabId });
      persistTabs(currentProjectId, newTabs, targetTabId);
      return true;
    }

    const activeIndex = tabs.findIndex((t) => t.id === activeTabId);
    const activeTab = activeIndex >= 0 ? tabs[activeIndex] : undefined;

    // Replace the active unlocked chapter tab in-place so returning from reading mode
    // turns the current tab into the chapter the user is now viewing.
    if (activeTab && activeTab.type === "chapter" && !activeTab.isLocked) {
      const replacementTab: EditorTab = {
        id: targetTabId,
        type: "chapter",
        refId: chapterId,
        title,
        isLocked: false,
        scrollTop: nextScrollTop,
      };
      const newTabs = [...tabs];
      newTabs[activeIndex] = replacementTab;
      set({ tabs: newTabs, activeTabId: targetTabId });
      persistTabs(currentProjectId, newTabs, targetTabId);
      return true;
    }

    // Fallback (e.g. active tab is locked or none): open a new tab with the target scroll position.
    let newTabs = [...tabs];
    if (tabs.length >= MAX_TABS) {
      const unlockIndex = tabs.findIndex((t) => !t.isLocked);
      if (unlockIndex === -1) return false;
      const tabToRemove = tabs[unlockIndex];
      newTabs = tabs.filter((t) => t.id !== tabToRemove.id);
    }

    const newTab: EditorTab = {
      id: targetTabId,
      type: "chapter",
      refId: chapterId,
      title,
      isLocked: false,
      scrollTop: nextScrollTop,
    };
    newTabs.push(newTab);
    set({ tabs: newTabs, activeTabId: targetTabId });
    persistTabs(currentProjectId, newTabs, targetTabId);
    return true;
  },

  closeTab: (tabId) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const tabToClose = tabs.find((t) => t.id === tabId);

    if (!tabToClose || tabToClose.isLocked) {
      return;
    }

    const tabIndex = tabs.findIndex((t) => t.id === tabId);
    const newTabs = tabs.filter((t) => t.id !== tabId);

    let newActiveId = activeTabId;
    if (activeTabId === tabId) {
      newActiveId = newTabs[Math.min(tabIndex, newTabs.length - 1)]?.id ?? null;
    }

    set({
      tabs: newTabs,
      activeTabId: newActiveId,
    });
    persistTabs(currentProjectId, newTabs, newActiveId);
  },

  closeOtherTabs: (tabId) => {
    const { tabs, currentProjectId } = get();
    const newTabs = tabs.filter((t) => t.id === tabId || t.isLocked);
    set({
      tabs: newTabs,
      activeTabId: tabId,
    });
    persistTabs(currentProjectId, newTabs, tabId);
  },

  closeAllTabs: () => {
    const { tabs, currentProjectId } = get();
    const lockedTabs = tabs.filter((t) => t.isLocked);
    const activeTabId = lockedTabs[0]?.id ?? null;
    set({ tabs: lockedTabs, activeTabId });
    persistTabs(currentProjectId, lockedTabs, activeTabId);
  },

  setActiveTab: (tabId) => {
    const { tabs, currentProjectId } = get();
    set({ activeTabId: tabId });
    persistTabs(currentProjectId, tabs, tabId);
  },

  toggleLock: (tabId) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const newTabs = tabs.map((t) => (t.id === tabId ? { ...t, isLocked: !t.isLocked } : t));
    set({ tabs: newTabs });
    persistTabs(currentProjectId, newTabs, activeTabId);
  },

  updateTabTitle: (tabId, title, options) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const newTabs = tabs.map((t) => {
      if (t.id !== tabId) return t;
      if (options?.preserveCustomTitle && t.customTitle) return t;
      const nextTab = { ...t, title };
      delete nextTab.customTitle;
      return nextTab;
    });
    set({ tabs: newTabs });
    persistTabs(currentProjectId, newTabs, activeTabId);
  },

  updateTabScrollPosition: (tabId, scrollTop) => {
    if (!Number.isFinite(scrollTop)) return;

    const { tabs, activeTabId, currentProjectId } = get();
    const nextScrollTop = Math.max(0, scrollTop);
    const tab = tabs.find((item) => item.id === tabId);
    if (!tab || tab.scrollTop === nextScrollTop) return;

    const newTabs = tabs.map((item) =>
      item.id === tabId ? { ...item, scrollTop: nextScrollTop } : item,
    );
    set({ tabs: newTabs });
    persistTabs(currentProjectId, newTabs, activeTabId);
  },

  syncTabsWithChapters: (chapters) => {
    get().syncTabs(chapters, "chapter");
  },

  syncTabs: (items, type) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const titleMap = new Map(items.map((item) => [item.id, item.title]));
    const newTabs = tabs.flatMap((tab) => {
      if (!tab.refId) return [tab];
      if (tab.type !== type) return [tab];

      const latestTitle = titleMap.get(tab.refId);
      if (latestTitle === undefined) return [];
      if (tab.customTitle || tab.title === latestTitle) return [tab];

      return [{ ...tab, title: latestTitle }];
    });

    let newActiveId = activeTabId;
    if (activeTabId) {
      const activeTab = tabs.find((t) => t.id === activeTabId);
      if (activeTab?.type === type && activeTab.refId && !titleMap.has(activeTab.refId)) {
        newActiveId = newTabs.length > 0 ? newTabs[0].id : null;
      }
    }

    const hasTabChanges =
      newTabs.length !== tabs.length ||
      newTabs.some((tab, index) => tab.title !== tabs[index]?.title);

    if (hasTabChanges || newActiveId !== activeTabId) {
      set({
        tabs: newTabs,
        activeTabId: newActiveId,
      });
      persistTabs(currentProjectId, newTabs, newActiveId);
    }
  },

  removeTabsByReference: (type, refId) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const next = removeTabsByReference(tabs, activeTabId, type, refId);
    if (next.tabs.length === tabs.length) return;

    set(next);
    persistTabs(currentProjectId, next.tabs, next.activeTabId);
  },

  reorderTabs: (activeId, overId) => {
    const { tabs, activeTabId, currentProjectId } = get();
    const oldIndex = tabs.findIndex((t) => t.id === activeId);
    const newIndex = tabs.findIndex((t) => t.id === overId);

    if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) {
      return;
    }

    const newTabs = [...tabs];
    const [removed] = newTabs.splice(oldIndex, 1);
    newTabs.splice(newIndex, 0, removed);

    set({ tabs: newTabs });
    persistTabs(currentProjectId, newTabs, activeTabId);
  },
}));

export const useActiveTabId = () => useTabsStore((s) => s.activeTabId);
export const useTabs = () => useTabsStore((s) => s.tabs);
export const useTabsLoaded = () => useTabsStore((s) => s.isLoaded);
