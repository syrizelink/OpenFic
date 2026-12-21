import { useEffect, useRef, useState } from "react";

import { registerPluginTabHost, type PluginTabInfo } from "@/features/plugins/plugin-tabs-host";
import { getPreference, setPreference } from "@/lib/local-db";

import type { EditorTab } from "../lib/tab.types";

const EMPTY_TABS: EditorTab[] = [];

export function useEntityTabs(
  kind: "characters" | "world-info",
  projectId: string | null,
  selectedId: string | null,
  items: { id: string; name: string }[],
  isLoaded: boolean,
  select: (id: string | null) => void,
) {
  const [state, setState] = useState<{
    projectId: string | null;
    tabs: EditorTab[];
    isLoaded: boolean;
    hasSaved: boolean;
  }>({
    projectId,
    tabs: [],
    isLoaded: false,
    hasSaved: false,
  });
  const selectRef = useRef(select);
  selectRef.current = select;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const tabs = state.projectId === projectId ? state.tabs : EMPTY_TABS;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const customTitlesRef = useRef(new Map<string, string>());
  const isHydrated = state.projectId === projectId && state.isLoaded;

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const initialSelection = selectedIdRef.current;
    void getPreference(`editor-tabs.${kind}.${projectId}`).then((value) => {
      if (cancelled) return;
      let saved: { tabs: EditorTab[]; activeTabId: string | null } | null = null;
      try {
        const parsed = value ? JSON.parse(value) : null;
        if (parsed && Array.isArray(parsed.tabs)) {
          saved = {
            tabs: parsed.tabs.filter(
              (tab: EditorTab) => typeof tab?.id === "string" && typeof tab.title === "string",
            ),
            activeTabId: typeof parsed.activeTabId === "string" ? parsed.activeTabId : null,
          };
        }
      } catch {
        saved = null;
      }
      setState({ projectId, tabs: saved?.tabs ?? [], isLoaded: true, hasSaved: saved !== null });
      if (saved && selectedIdRef.current === initialSelection) {
        selectRef.current(
          saved.tabs.some((tab) => tab.id === saved?.activeTabId) ? saved.activeTabId : null,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [kind, projectId]);

  useEffect(() => {
    if (!isHydrated) return;
    setState((previous) => {
      let next = previous.projectId === projectId ? previous.tabs : [];
      if (isLoaded) {
        next = next.filter((tab) => items.some((item) => item.id === tab.id));
        next = next.map((tab) => ({
          ...tab,
          title:
            customTitlesRef.current.get(tab.id) ??
            items.find((item) => item.id === tab.id)?.name ??
            tab.title,
        }));
      }
      const selected = items.find((item) => item.id === selectedId);
      if (selected && !next.some((tab) => tab.id === selected.id)) {
        next = [
          ...next,
          {
            id: selected.id,
            type: "note",
            refId: selected.id,
            title: selected.name,
            isLocked: false,
            scrollTop: 0,
          },
        ];
      }
      if (
        previous.projectId === projectId &&
        next.length === previous.tabs.length &&
        next.every(
          (tab, index) =>
            tab.id === previous.tabs[index].id &&
            tab.title === previous.tabs[index].title &&
            tab.isLocked === previous.tabs[index].isLocked,
        )
      )
        return previous;
      return { ...previous, projectId, tabs: next };
    });
  }, [projectId, selectedId, items, isLoaded, isHydrated]);

  useEffect(() => {
    if (!projectId || !isHydrated || (selectedId && !tabs.some((tab) => tab.id === selectedId)))
      return;
    void setPreference(
      `editor-tabs.${kind}.${projectId}`,
      JSON.stringify({ tabs, activeTabId: selectedId }),
    );
  }, [kind, projectId, isHydrated, selectedId, tabs]);

  const commitTabs = (next: EditorTab[]) => {
    tabsRef.current = next;
    setState((previous) => ({
      ...previous,
      projectId,
      tabs: next,
    }));
  };
  const commitSelection = (id: string | null) => {
    selectedIdRef.current = id;
    selectRef.current(id);
  };
  const update = (fn: (tabs: EditorTab[]) => EditorTab[]) => commitTabs(fn(tabsRef.current));
  const closeTab = (id: string) => {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === id);
    if (index < 0 || current[index].isLocked) return;
    customTitlesRef.current.delete(id);
    const remaining = current.filter((tab) => tab.id !== id);
    commitTabs(remaining);
    if (selectedIdRef.current === id) {
      commitSelection(remaining[Math.min(index, remaining.length - 1)]?.id ?? null);
    }
  };
  const openTab = (
    id: string,
    title: string,
    activate = true,
    options?: { customTitle?: boolean },
  ) => {
    if (options?.customTitle) customTitlesRef.current.set(id, title);
    else customTitlesRef.current.delete(id);
    const current = tabsRef.current;
    const next = current.some((tab) => tab.id === id)
      ? current.map((tab) => (tab.id === id && title ? { ...tab, title } : tab))
      : [
          ...current,
          {
            id,
            type: "note" as const,
            refId: id,
            title,
            isLocked: false,
            scrollTop: 0,
          },
        ];
    commitTabs(next);
    if (activate) commitSelection(id);
    return next;
  };
  return {
    tabs,
    tabsRef,
    selectedIdRef,
    isLoaded: isHydrated,
    hasSaved: isHydrated && state.hasSaved,
    activeTabId: selectedId,
    setActiveTab: (id: string) => commitSelection(id),
    openTab,
    closeTab,
    closeOtherTabs: (id: string) => {
      for (const tab of tabsRef.current) {
        if (tab.id !== id && !tab.isLocked) customTitlesRef.current.delete(tab.id);
      }
      update((current) => current.filter((tab) => tab.id === id || tab.isLocked));
      commitSelection(id);
    },
    closeAllTabs: () => {
      for (const tab of tabsRef.current) {
        if (!tab.isLocked) customTitlesRef.current.delete(tab.id);
      }
      const remaining = tabsRef.current.filter((tab) => tab.isLocked);
      commitTabs(remaining);
      commitSelection(remaining[0]?.id ?? null);
    },
    toggleLock: (id: string) =>
      update((current) =>
        current.map((tab) => (tab.id === id ? { ...tab, isLocked: !tab.isLocked } : tab)),
      ),
    setLocked: (id: string, locked: boolean) =>
      update((current) =>
        current.map((tab) => (tab.id === id ? { ...tab, isLocked: locked } : tab)),
      ),
    reorderTabs: (activeId: string, overId: string) =>
      update((current) => {
        const from = current.findIndex((tab) => tab.id === activeId);
        const to = current.findIndex((tab) => tab.id === overId);
        if (from < 0 || to < 0) return current;
        const next = [...current];
        next.splice(to, 0, next.splice(from, 1)[0]);
        return next;
      }),
  };
}

export function useEntityPluginTabHost({
  enabled,
  projectId,
  entityKind,
  entityTabs,
  resolveEntity,
}: {
  enabled: boolean;
  projectId: string | null;
  entityKind: "character" | "world_info_entry";
  entityTabs: ReturnType<typeof useEntityTabs>;
  resolveEntity: (entityId: string) => Promise<{ id: string; title: string } | null>;
}) {
  const callbacksRef = useRef({ entityTabs, resolveEntity });
  callbacksRef.current = { entityTabs, resolveEntity };

  useEffect(() => {
    if (!enabled || !projectId) return;
    let active = true;
    const toInfo = (tab: EditorTab, activeId: string | null): PluginTabInfo => ({
      id: tab.id,
      area: "editor",
      kind: entityKind,
      entityId: tab.id,
      title: tab.title,
      active: tab.id === activeId,
      locked: tab.isLocked,
    });
    const list = () => {
      const { tabsRef, selectedIdRef } = callbacksRef.current.entityTabs;
      const activeId = selectedIdRef.current;
      return tabsRef.current.map((tab) => toInfo(tab, activeId));
    };
    const unregister = registerPluginTabHost("editor", {
      projectId,
      supportedKinds: [entityKind],
      list,
      getActiveTabId: () => callbacksRef.current.entityTabs.selectedIdRef.current,
      open: async ({ entityId, title, activate }) => {
        if (!entityId) throw new Error("Missing entityId");
        const matched = await callbacksRef.current.resolveEntity(entityId);
        if (!active) {
          throw new Error("Tab host changed while opening tab");
        }
        if (!matched) {
          throw new Error(
            entityKind === "character"
              ? "Character not found in the current project"
              : "World info entry not found in the current project",
          );
        }
        const resolvedTitle = title ?? matched.title;
        const nextTabs = callbacksRef.current.entityTabs.openTab(
          matched.id,
          resolvedTitle,
          activate !== false,
          { customTitle: title !== undefined },
        );
        const activeId = callbacksRef.current.entityTabs.selectedIdRef.current;
        const target = nextTabs.find((tab) => tab.id === matched.id);
        if (!target) throw new Error("Failed to open tab");
        return toInfo(target, activeId);
      },
      activate: (tabId) => {
        const { tabsRef, setActiveTab } = callbacksRef.current.entityTabs;
        const target = tabsRef.current.find((tab) => tab.id === tabId);
        if (!target) throw new Error("Tab not found");
        setActiveTab(tabId);
        return toInfo(target, tabId);
      },
      close: (tabId) => {
        const { tabsRef, selectedIdRef, closeTab } = callbacksRef.current.entityTabs;
        const target = tabsRef.current.find((tab) => tab.id === tabId);
        if (!target) throw new Error("Tab not found");
        if (target.isLocked) throw new Error("Locked tab cannot be closed");
        closeTab(tabId);
        return { closedIds: [tabId], activeTabId: selectedIdRef.current };
      },
      closeOthers: (tabId) => {
        const { tabsRef, selectedIdRef, closeOtherTabs } = callbacksRef.current.entityTabs;
        const current = tabsRef.current;
        if (!current.some((tab) => tab.id === tabId)) throw new Error("Tab not found");
        const closedIds = current
          .filter((tab) => tab.id !== tabId && !tab.isLocked)
          .map((tab) => tab.id);
        closeOtherTabs(tabId);
        return { closedIds, activeTabId: selectedIdRef.current };
      },
      closeAll: () => {
        const { tabsRef, selectedIdRef, closeAllTabs } = callbacksRef.current.entityTabs;
        const closedIds = tabsRef.current.filter((tab) => !tab.isLocked).map((tab) => tab.id);
        closeAllTabs();
        return { closedIds, activeTabId: selectedIdRef.current };
      },
      reorder: (activeId, overId) => {
        const { tabsRef, selectedIdRef, reorderTabs } = callbacksRef.current.entityTabs;
        const current = tabsRef.current;
        if (
          !current.some((tab) => tab.id === activeId) ||
          !current.some((tab) => tab.id === overId)
        ) {
          throw new Error("Tab not found");
        }
        reorderTabs(activeId, overId);
        const activeTabId = selectedIdRef.current;
        return tabsRef.current.map((tab) => toInfo(tab, activeTabId));
      },
      setLocked: (tabId, locked) => {
        const { tabsRef, selectedIdRef, setLocked } = callbacksRef.current.entityTabs;
        if (!tabsRef.current.some((tab) => tab.id === tabId)) throw new Error("Tab not found");
        setLocked(tabId, locked);
        const updated = tabsRef.current.find((tab) => tab.id === tabId)!;
        return toInfo(updated, selectedIdRef.current);
      },
    });
    return () => {
      active = false;
      unregister();
    };
  }, [enabled, projectId, entityKind]);
}
