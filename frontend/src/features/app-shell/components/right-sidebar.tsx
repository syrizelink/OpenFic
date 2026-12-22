import { arrayMove } from "@dnd-kit/sortable";
import { Button, Dialog, Flex, Text, TextField } from "@radix-ui/themes";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  NotebookText,
  Search,
  UserRound,
} from "lucide-react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Virtuoso } from "react-virtuoso";

import { Spinner, toast, type EditorScrollRequest } from "@/components";
import {
  AssistantSidebar,
  ToolJumpProvider,
  type AssistantSidebarHandle,
  type AssistantSidebarState,
  type ResolvedToolJumpTarget,
  type ToolJumpTarget,
} from "@/features/assistant";
import { resolveToolJumpTarget } from "@/features/assistant/lib/tool-jump-target";
import {
  registerPluginTabHost,
  type PluginTabInfo,
  type PluginTabKind,
} from "@/features/plugins/plugin-tabs-host";
import {
  fetchChapters,
  fetchCharactersByProject,
  fetchNoteTree,
  fetchTask,
  fetchWorldInfoByProject,
  fetchWorldInfoEntries,
  subscribeBackgroundEvents,
} from "@/lib/api-client";
import { getPreference, setPreference } from "@/lib/local-db";
import type { NoteCategoryItem } from "@/lib/note.types";

import { useAppShell } from "./app-shell-context";
import { SidebarEntityEditor, type SidebarEntityKind } from "./right-sidebar-entity-editor";
import { RightSidebarTabs, type SidebarTab } from "./right-sidebar-tabs";

import "./right-sidebar.css";

interface RightSidebarProps {
  projectId: string;
  isActive?: boolean;
  getIsOpen?: () => boolean;
  onStateChange?: (state: AssistantSidebarState) => void;
  onOpenMentionChapter?: (id: string, title: string) => void;
  onJumpToToolTarget?: (target: ResolvedToolJumpTarget) => boolean | Promise<boolean>;
}

interface RightSidebarScrollRequest extends EditorScrollRequest {
  tabId: string;
}

const INITIAL_TAB: SidebarTab = { id: "agent:initial", kind: "agent", title: "" };
const MAX_LOADED_TABS = 5;
const IDLE_STATE: AssistantSidebarState = { agentStatus: "idle", isAgentRunning: false };

export const RightSidebar = memo(
  forwardRef<AssistantSidebarHandle, RightSidebarProps>(function RightSidebar(
    {
      projectId,
      isActive = true,
      getIsOpen,
      onStateChange,
      onOpenMentionChapter,
      onJumpToToolTarget,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const queryClient = useQueryClient();
    const { isMobile, closeAssistantSidebar, openAssistantSidebar } = useAppShell();
    const [tabs, setTabs] = useState<SidebarTab[]>([INITIAL_TAB]);
    const [activeId, setActiveId] = useState(INITIAL_TAB.id);
    const [loadedTabIds, setLoadedTabIds] = useState<string[]>([INITIAL_TAB.id]);
    const [pickerKind, setPickerKind] = useState<SidebarEntityKind | null>(null);
    const [agentStates, setAgentStates] = useState<Record<string, AssistantSidebarState>>({});
    const [isHydrated, setIsHydrated] = useState(false);
    const [scrollRequest, setScrollRequest] = useState<RightSidebarScrollRequest | null>(null);
    const scrollSeqRef = useRef(0);
    const jumpRequestSeqRef = useRef(0);
    const onJumpToToolTargetRef = useRef(onJumpToToolTarget);
    onJumpToToolTargetRef.current = onJumpToToolTarget;
    const agentRefs = useRef(new Map<string, AssistantSidebarHandle>());
    const pendingMarkup = useRef<{ markup: string; position?: "end" | "last-caret" }[]>([]);
    const lastAgentId = useRef(INITIAL_TAB.id);
    const tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    const activeIdRef = useRef(activeId);
    activeIdRef.current = activeId;
    const getIsOpenRef = useRef(getIsOpen);
    getIsOpenRef.current = getIsOpen;
    const prefix = useId();
    const hasUnloadedAgents = tabs.some(
      (tab) => tab.kind === "agent" && !loadedTabIds.includes(tab.id),
    );
    const unloadedAgentTabs = tabs.filter(
      (tab) =>
        tab.kind === "agent" &&
        tab.taskId &&
        !loadedTabIds.includes(tab.id) &&
        !agentStates[tab.id],
    );
    const unloadedTaskIds = [...new Set(unloadedAgentTabs.map((tab) => tab.taskId!))];
    const unloadedTaskQueries = useQueries({
      queries: unloadedTaskIds.map((taskId) => ({
        queryKey: ["task", taskId],
        queryFn: () => fetchTask(taskId),
        enabled: isHydrated,
      })),
    });
    const runningTabIds = tabs
      .filter((tab) => {
        if (tab.kind !== "agent") return false;
        const state = agentStates[tab.id];
        if (state) return state.isAgentRunning;
        const index = tab.taskId ? unloadedTaskIds.indexOf(tab.taskId) : -1;
        return index >= 0 && unloadedTaskQueries[index].data?.isRunning === true;
      })
      .map((tab) => tab.id);
    const unknownStatusTabIds = tabs
      .filter((tab) => {
        if (tab.kind !== "agent" || !tab.taskId || agentStates[tab.id]) return false;
        const index = unloadedTaskIds.indexOf(tab.taskId);
        if (index < 0) return true;
        const query = unloadedTaskQueries[index];
        if (query.isPending) return true;
        if (query.isError) {
          const status = (query.error as { response?: { status?: number } } | null)?.response
            ?.status;
          return status !== 404;
        }
        return false;
      })
      .map((tab) => tab.id);
    const runningTabIdsRef = useRef<string[]>([]);
    const unknownStatusTabIdsRef = useRef<string[]>([]);
    const agentRunningByIdRef = useRef<Record<string, boolean>>({});
    const agentStatesRef = useRef(agentStates);
    const isAgentRunning = runningTabIds.length > 0;
    useLayoutEffect(() => {
      runningTabIdsRef.current = runningTabIds;
      unknownStatusTabIdsRef.current = unknownStatusTabIds;
      agentStatesRef.current = agentStates;
    });
    const isTabRunning = useCallback((id: string) => {
      if (Object.hasOwn(agentRunningByIdRef.current, id)) {
        return agentRunningByIdRef.current[id];
      }
      return runningTabIdsRef.current.includes(id);
    }, []);
    const isTabStatusUnknown = useCallback((id: string) => {
      if (Object.hasOwn(agentRunningByIdRef.current, id)) return false;
      return unknownStatusTabIdsRef.current.includes(id);
    }, []);
    const mobileAgent =
      tabs.find((tab) => tab.id === lastAgentId.current && tab.kind === "agent") ??
      tabs.find((tab) => tab.kind === "agent");
    const visibleTabId = isMobile ? (mobileAgent?.id ?? "") : activeId;

    useEffect(() => {
      let cancelled = false;
      void getPreference(`right-sidebar.tabs.${projectId}`).then((value) => {
        if (cancelled) return;
        try {
          const saved = value ? JSON.parse(value) : null;
          if (saved && Array.isArray(saved.tabs)) {
            const restored: SidebarTab[] = saved.tabs.filter(
              (tab: SidebarTab) =>
                typeof tab?.id === "string" &&
                typeof tab.title === "string" &&
                (tab.kind === "agent" ||
                  ((tab.kind === "chapter" ||
                    tab.kind === "note" ||
                    tab.kind === "character" ||
                    tab.kind === "world_info_entry") &&
                    typeof tab.entityId === "string")),
            );
            const active = restored.some((tab) => tab.id === saved.activeId)
              ? saved.activeId
              : (restored[0]?.id ?? "");
            setTabs(restored);
            setActiveId(active);
            setLoadedTabIds([
              ...restored
                .filter((tab) => tab.kind === "agent" && tab.id !== active)
                .slice(-(MAX_LOADED_TABS - 1))
                .map((tab) => tab.id),
              ...(active ? [active] : []),
            ]);
            lastAgentId.current =
              restored.find((tab) => tab.id === saved.lastAgentId && tab.kind === "agent")?.id ??
              restored.find((tab) => tab.kind === "agent")?.id ??
              "";
          }
        } catch {
          // Ignore invalid saved layout and keep the default tab.
        }
        setIsHydrated(true);
      });
      return () => {
        cancelled = true;
      };
    }, [projectId]);

    useEffect(() => {
      if (!isHydrated) return;
      void setPreference(
        `right-sidebar.tabs.${projectId}`,
        JSON.stringify({ tabs, activeId, lastAgentId: lastAgentId.current }),
      );
    }, [projectId, isHydrated, tabs, activeId]);

    useEffect(() => {
      if (!isMobile || !isHydrated || mobileAgent) return;
      lastAgentId.current = INITIAL_TAB.id;
      setTabs((current) =>
        current.some((tab) => tab.kind === "agent") ? current : [...current, INITIAL_TAB],
      );
    }, [isMobile, isHydrated, mobileAgent]);
    const activateTab = useCallback((id: string) => {
      activeIdRef.current = id;
      setActiveId(id);
      if (!id) return;
      setLoadedTabIds((current) =>
        current.includes(id) ? current : [...current, id].slice(-MAX_LOADED_TABS),
      );
    }, []);

    const handleScrollRequestHandled = useCallback((seq: number) => {
      setScrollRequest((current) => (current?.seq === seq ? null : current));
    }, []);

    const handleToolJump = useCallback(
      async (rawTarget: ToolJumpTarget) => {
        if (isMobile) return;
        const jumpSeq = ++jumpRequestSeqRef.current;
        try {
          const resolved = await resolveToolJumpTarget(projectId, rawTarget, queryClient);
          if (jumpSeq !== jumpRequestSeqRef.current) return;
          if (!resolved) {
            toast.error(t("rightSidebar.loadFailed"));
            return;
          }

          const handledByPage = await onJumpToToolTargetRef.current?.(resolved);
          if (jumpSeq !== jumpRequestSeqRef.current) return;
          if (handledByPage) {
            setScrollRequest(null);
            return;
          }

          const tabId = `${resolved.kind}:${resolved.entityId}`;
          setTabs((current) =>
            current.some((tab) => tab.id === tabId)
              ? current
              : [
                  ...current,
                  {
                    id: tabId,
                    kind: resolved.kind,
                    entityId: resolved.entityId,
                    title: resolved.title,
                  },
                ],
          );
          activateTab(tabId);
          openAssistantSidebar();

          if (resolved.scrollToLine != null && resolved.scrollToLine >= 1) {
            scrollSeqRef.current += 1;
            setScrollRequest({
              tabId,
              line: resolved.scrollToLine,
              seq: scrollSeqRef.current,
            });
          } else {
            setScrollRequest(null);
          }
        } catch {
          if (jumpSeq === jumpRequestSeqRef.current) {
            toast.error(t("rightSidebar.loadFailed"));
          }
        }
      },
      [activateTab, isMobile, openAssistantSidebar, projectId, queryClient, t],
    );

    useEffect(() => {
      if (!hasUnloadedAgents) return;
      const subscription = subscribeBackgroundEvents(projectId, (event) => {
        if (event.type !== "task_run_status_updated" || !event.task_id) return;
        const isRunning = event.is_running === true;
        for (const tab of tabsRef.current) {
          const state = agentStatesRef.current[tab.id];
          if (
            tab.kind !== "agent" ||
            (state?.taskId ?? tab.taskId) !== event.task_id ||
            agentRefs.current.has(tab.id)
          )
            continue;
          agentRunningByIdRef.current[tab.id] = isRunning;
        }
        setAgentStates((current) => {
          const next = { ...current };
          for (const tab of tabsRef.current) {
            const state = current[tab.id];
            if (
              tab.kind !== "agent" ||
              (state?.taskId ?? tab.taskId) !== event.task_id ||
              agentRefs.current.has(tab.id)
            )
              continue;
            next[tab.id] = {
              ...IDLE_STATE,
              ...state,
              taskId: event.task_id,
              isAgentRunning: isRunning,
              agentStatus: isRunning ? "running" : "idle",
            };
          }
          return next;
        });
      });
      return () => subscription.close();
    }, [hasUnloadedAgents, projectId]);

    const handleAgentStateChange = useCallback((id: string, state: AssistantSidebarState) => {
      agentRunningByIdRef.current[id] = state.isAgentRunning;
      agentStatesRef.current = { ...agentStatesRef.current, [id]: state };
      setAgentStates((current) => ({ ...current, [id]: state }));
      setTabs((current) =>
        current.map((tab) =>
          tab.id === id && tab.kind === "agent" && tab.taskId !== (state.taskId ?? null)
            ? { ...tab, taskId: state.taskId ?? null }
            : tab,
        ),
      );
    }, []);
    const handleTitleChange = useCallback((id: string, title: string) => {
      setTabs((current) =>
        current.map((tab) =>
          tab.id === id && !tab.customTitle && tab.title !== title ? { ...tab, title } : tab,
        ),
      );
    }, []);
    const handleAppend = useCallback(
      (markup: string) => {
        if (!markup.trim()) return;
        openAssistantSidebar();
        const agentTab =
          tabs.find((tab) => tab.id === lastAgentId.current && tab.kind === "agent") ??
          tabs.find((tab) => tab.kind === "agent");
        const id = agentTab?.id ?? `agent:${crypto.randomUUID()}`;
        if (!agentTab) setTabs((current) => [...current, { id, kind: "agent", title: "" }]);
        lastAgentId.current = id;
        if (!isMobile) activateTab(id);
        const agent = agentRefs.current.get(id);
        if (agent) agent.appendToComposer(markup);
        else pendingMarkup.current.push({ markup });
      },
      [activateTab, isMobile, openAssistantSidebar, tabs],
    );
    useImperativeHandle(ref, () => ({ appendToComposer: handleAppend }), [handleAppend]);

    useEffect(() => {
      const listener = (event: Event) => {
        const detail = (
          event as CustomEvent<{
            projectId: string;
            tabId: string;
            taskId: string | null;
            markup: string;
            position?: "end" | "last-caret";
            handled: boolean;
          }>
        ).detail;
        if (
          detail.projectId !== projectId ||
          !tabsRef.current.some(
            (tab) =>
              tab.kind === "agent" &&
              tab.id === detail.tabId &&
              (tab.taskId ?? null) === detail.taskId,
          )
        )
          return;
        const agent = agentRefs.current.get(detail.tabId);
        if (!agent) return;
        agent.appendToComposer(detail.markup, { position: detail.position });
        detail.handled = true;
        lastAgentId.current = detail.tabId;
        if (!isMobile) activateTab(detail.tabId);
        openAssistantSidebar();
      };
      window.addEventListener("openfic:assistant-quote", listener);
      return () => window.removeEventListener("openfic:assistant-quote", listener);
    }, [activateTab, isMobile, openAssistantSidebar, projectId]);

    useEffect(() => {
      const agent = agentRefs.current.get(visibleTabId);
      if (!agent || pendingMarkup.current.length === 0) return;
      pendingMarkup.current
        .splice(0)
        .forEach(({ markup, position }) => agent.appendToComposer(markup, { position }));
    }, [visibleTabId]);

    useEffect(() => {
      if (!isHydrated) return;
      const state = agentStates[visibleTabId] ?? agentStates[lastAgentId.current] ?? IDLE_STATE;
      onStateChange?.({ ...state, isAgentRunning });
    }, [visibleTabId, agentStates, isAgentRunning, onStateChange, isHydrated]);

    function handleCloseTabs(ids: string[], options?: { protectUnknownStatus?: boolean }) {
      const currentTabs = tabsRef.current;
      const currentActiveId = activeIdRef.current;
      const closedIds = new Set(
        ids.filter(
          (id) => !isTabRunning(id) && !(options?.protectUnknownStatus && isTabStatusUnknown(id)),
        ),
      );
      const index = currentTabs.findIndex((tab) => tab.id === currentActiveId);
      const remaining = currentTabs.filter((tab) => !closedIds.has(tab.id));
      tabsRef.current = remaining;
      setTabs((current) => current.filter((tab) => !closedIds.has(tab.id)));
      setLoadedTabIds((current) => current.filter((id) => !closedIds.has(id)));
      if (closedIds.has(currentActiveId)) {
        const nextId = remaining[Math.min(index, remaining.length - 1)]?.id ?? "";
        activateTab(nextId);
        requestAnimationFrame(() => document.getElementById(`${prefix}-tab-${nextId}`)?.focus());
      }
      if (closedIds.has(lastAgentId.current))
        lastAgentId.current = remaining.find((tab) => tab.kind === "agent")?.id ?? "";
      for (const id of closedIds) delete agentRunningByIdRef.current[id];
      setAgentStates((current) => {
        const next = { ...current };
        for (const id of closedIds) delete next[id];
        return next;
      });
      return { closedIds: [...closedIds], activeTabId: activeIdRef.current || null };
    }

    function handleReorder(activeTabId: string, overTabId: string) {
      const current = tabsRef.current;
      const from = current.findIndex((tab) => tab.id === activeTabId);
      const to = current.findIndex((tab) => tab.id === overTabId);
      const next = from < 0 || to < 0 ? current : arrayMove(current, from, to);
      tabsRef.current = next;
      setTabs((prev) => {
        const prevFrom = prev.findIndex((tab) => tab.id === activeTabId);
        const prevTo = prev.findIndex((tab) => tab.id === overTabId);
        return prevFrom < 0 || prevTo < 0 ? prev : arrayMove(prev, prevFrom, prevTo);
      });
      return next;
    }

    function handleActivateTab(tab: SidebarTab) {
      activateTab(tab.id);
      if (tab.kind === "agent") lastAgentId.current = tab.id;
    }

    function handleNewAgent() {
      const id = `agent:${crypto.randomUUID()}`;
      const next = [...tabsRef.current, { id, kind: "agent" as const, title: "" }];
      tabsRef.current = next;
      setTabs(next);
      activateTab(id);
      lastAgentId.current = id;
    }

    const pluginTabCallbacksRef = useRef({
      activateTab,
      openAssistantSidebar,
      queryClient,
      handleCloseTabs,
      handleReorder,
      isTabRunning,
      isTabStatusUnknown,
    });
    pluginTabCallbacksRef.current = {
      activateTab,
      openAssistantSidebar,
      queryClient,
      handleCloseTabs,
      handleReorder,
      isTabRunning,
      isTabStatusUnknown,
    };

    useEffect(() => {
      if (isMobile || !isHydrated || !isActive) return;
      let active = true;
      const supportedKinds: PluginTabKind[] = [
        "agent",
        "chapter",
        "note",
        "character",
        "world_info_entry",
      ];
      const toInfo = (tab: SidebarTab, currentActiveId: string): PluginTabInfo => ({
        id: tab.id,
        area: "sidebar",
        kind: tab.kind,
        ...(tab.entityId !== undefined ? { entityId: tab.entityId } : {}),
        ...(tab.kind === "agent" ? { taskId: tab.taskId ?? null } : {}),
        title: tab.title,
        active: tab.id === currentActiveId,
        ...(tab.kind === "agent"
          ? { running: pluginTabCallbacksRef.current.isTabRunning(tab.id) }
          : {}),
      });
      const resolveEntityTitle = async (
        kind: SidebarEntityKind,
        entityId: string,
      ): Promise<string | null> => {
        const { queryClient: client } = pluginTabCallbacksRef.current;
        if (kind === "chapter") {
          const opts = {
            queryKey: ["volume-tree", projectId] as const,
            queryFn: () => fetchChapters(projectId),
          };
          const cached = await client.ensureQueryData(opts);
          let match = cached.volumes
            .flatMap((volume) => volume.chapters)
            .find((item) => item.id === entityId);
          if (!match) {
            const fresh = await client.fetchQuery({ ...opts, staleTime: 0 });
            match = fresh.volumes
              .flatMap((volume) => volume.chapters)
              .find((item) => item.id === entityId);
          }
          return match?.title ?? null;
        }
        if (kind === "note") {
          const opts = {
            queryKey: ["note-tree", projectId] as const,
            queryFn: () => fetchNoteTree(projectId),
          };
          const findNote = (tree: Awaited<ReturnType<typeof fetchNoteTree>>) => {
            const walk = (categories: NoteCategoryItem[]): { id: string; title: string }[] =>
              categories.flatMap((cat) => [...cat.notes, ...walk(cat.categories)]);
            return [...tree.rootNotes, ...walk(tree.categories)].find(
              (item) => item.id === entityId,
            );
          };
          const cached = await client.ensureQueryData(opts);
          const match =
            findNote(cached) ?? findNote(await client.fetchQuery({ ...opts, staleTime: 0 }));
          return match?.title ?? null;
        }
        if (kind === "character") {
          const opts = {
            queryKey: ["characters", projectId] as const,
            queryFn: () => fetchCharactersByProject(projectId),
          };
          const cached = await client.ensureQueryData(opts);
          let match = cached.items.find((item) => item.id === entityId);
          if (!match) {
            const fresh = await client.fetchQuery({ ...opts, staleTime: 0 });
            match = fresh.items.find((item) => item.id === entityId);
          }
          return match?.name ?? null;
        }
        const worldInfo = await client.ensureQueryData({
          queryKey: ["world-info-by-project", projectId] as const,
          queryFn: () => fetchWorldInfoByProject(projectId),
        });
        const entriesOpts = {
          queryKey: ["world-info-entries", worldInfo.id] as const,
          queryFn: () => fetchWorldInfoEntries(worldInfo.id),
        };
        const cached = await client.ensureQueryData(entriesOpts);
        let match = cached.items.find((item) => item.id === entityId);
        if (!match) {
          const fresh = await client.fetchQuery({ ...entriesOpts, staleTime: 0 });
          match = fresh.items.find((item) => item.id === entityId);
        }
        return match?.name ?? null;
      };
      const unregister = registerPluginTabHost("sidebar", {
        projectId,
        supportedKinds,
        isOpen: () => getIsOpenRef.current?.() ?? true,
        list: () => tabsRef.current.map((tab) => toInfo(tab, activeIdRef.current)),
        getActiveTabId: () => activeIdRef.current || null,
        open: async ({ kind, entityId, title, activate }) => {
          const shouldActivate = activate !== false;
          if (kind === "agent") {
            const id = `agent:${crypto.randomUUID()}`;
            const tab: SidebarTab = {
              id,
              kind: "agent",
              title: title ?? "",
              ...(title !== undefined ? { customTitle: true } : {}),
            };
            const next = [...tabsRef.current, tab];
            tabsRef.current = next;
            setTabs((current) =>
              current.some((item) => item.id === id) ? current : [...current, tab],
            );
            if (shouldActivate) {
              pluginTabCallbacksRef.current.activateTab(id);
              lastAgentId.current = id;
              pluginTabCallbacksRef.current.openAssistantSidebar();
            }
            return toInfo(tab, activeIdRef.current);
          }
          if (!entityId) throw new Error("Missing entityId");
          const tabId = `${kind}:${entityId}`;
          const existing = tabsRef.current.find((tab) => tab.id === tabId);
          if (existing) {
            const updatedExisting =
              title !== undefined ? { ...existing, title, customTitle: true } : existing;
            if (title !== undefined) {
              tabsRef.current = tabsRef.current.map((tab) =>
                tab.id === tabId ? updatedExisting : tab,
              );
              setTabs((current) =>
                current.map((tab) =>
                  tab.id === tabId ? { ...tab, title, customTitle: true } : tab,
                ),
              );
            }
            if (shouldActivate) {
              pluginTabCallbacksRef.current.activateTab(tabId);
              pluginTabCallbacksRef.current.openAssistantSidebar();
            }
            return toInfo(updatedExisting, activeIdRef.current);
          }
          const matchedTitle = await resolveEntityTitle(kind, entityId);
          if (!active) {
            throw new Error("Tab host changed while opening tab");
          }
          if (matchedTitle === null) {
            throw new Error("Entity not found in the current project");
          }
          const latestExisting = tabsRef.current.find((tab) => tab.id === tabId);
          if (latestExisting) {
            const updatedExisting =
              title !== undefined
                ? { ...latestExisting, title, customTitle: true }
                : latestExisting;
            if (title !== undefined) {
              tabsRef.current = tabsRef.current.map((tab) =>
                tab.id === tabId ? updatedExisting : tab,
              );
              setTabs((current) =>
                current.map((tab) =>
                  tab.id === tabId ? { ...tab, title, customTitle: true } : tab,
                ),
              );
            }
            if (shouldActivate) {
              pluginTabCallbacksRef.current.activateTab(tabId);
              pluginTabCallbacksRef.current.openAssistantSidebar();
            }
            return toInfo(updatedExisting, activeIdRef.current);
          }
          const tab: SidebarTab = {
            id: tabId,
            kind,
            entityId,
            title: title ?? matchedTitle,
            ...(title !== undefined ? { customTitle: true } : {}),
          };
          const next = [...tabsRef.current, tab];
          tabsRef.current = next;
          setTabs((current) =>
            current.some((item) => item.id === tabId) ? current : [...current, tab],
          );
          if (shouldActivate) {
            pluginTabCallbacksRef.current.activateTab(tabId);
            pluginTabCallbacksRef.current.openAssistantSidebar();
          }
          return toInfo(tab, activeIdRef.current);
        },
        activate: (tabId) => {
          const target = tabsRef.current.find((tab) => tab.id === tabId);
          if (!target) throw new Error("Tab not found");
          pluginTabCallbacksRef.current.activateTab(tabId);
          if (target.kind === "agent") lastAgentId.current = tabId;
          pluginTabCallbacksRef.current.openAssistantSidebar();
          return toInfo(target, activeIdRef.current);
        },
        close: (tabId) => {
          const target = tabsRef.current.find((tab) => tab.id === tabId);
          if (!target) throw new Error("Tab not found");
          if (pluginTabCallbacksRef.current.isTabRunning(tabId)) {
            throw new Error("Running agent tab cannot be closed");
          }
          if (pluginTabCallbacksRef.current.isTabStatusUnknown(tabId)) {
            throw new Error("Agent tab status is still loading");
          }
          return pluginTabCallbacksRef.current.handleCloseTabs([tabId], {
            protectUnknownStatus: true,
          });
        },
        closeOthers: (tabId) => {
          const current = tabsRef.current;
          if (!current.some((tab) => tab.id === tabId)) throw new Error("Tab not found");
          const otherIds = current.filter((tab) => tab.id !== tabId).map((tab) => tab.id);
          return pluginTabCallbacksRef.current.handleCloseTabs(otherIds, {
            protectUnknownStatus: true,
          });
        },
        closeAll: () =>
          pluginTabCallbacksRef.current.handleCloseTabs(
            tabsRef.current.map((tab) => tab.id),
            { protectUnknownStatus: true },
          ),
        reorder: (activeTabId, overTabId) => {
          const current = tabsRef.current;
          if (
            !current.some((tab) => tab.id === activeTabId) ||
            !current.some((tab) => tab.id === overTabId)
          ) {
            throw new Error("Tab not found");
          }
          const next = pluginTabCallbacksRef.current.handleReorder(activeTabId, overTabId);
          return next.map((tab) => toInfo(tab, activeIdRef.current));
        },
      });
      return () => {
        active = false;
        unregister();
      };
    }, [isActive, isHydrated, isMobile, projectId]);

    if (!isHydrated) return null;

    return (
      <ToolJumpProvider value={isMobile ? null : handleToolJump}>
        <div className="right-sidebar">
          {!isMobile && (
            <RightSidebarTabs
              tabs={tabs}
              activeId={activeId}
              prefix={prefix}
              runningTabIds={runningTabIds}
              onActivate={handleActivateTab}
              onClose={handleCloseTabs}
              onReorder={handleReorder}
              onNewAgent={handleNewAgent}
              onSelectKind={setPickerKind}
            />
          )}
          <div className="right-sidebar-body">
            {tabs
              .filter(
                (tab) => loadedTabIds.includes(tab.id) || (isMobile && tab.id === visibleTabId),
              )
              .toSorted((a, b) => a.id.localeCompare(b.id))
              .map((tab) => (
                <SidebarTabPanel
                  key={tab.id}
                  tab={tab}
                  prefix={prefix}
                  isActive={visibleTabId === tab.id}
                  scrollRequest={
                    scrollRequest?.tabId === tab.id
                      ? { line: scrollRequest.line, seq: scrollRequest.seq }
                      : null
                  }
                  onScrollRequestHandled={handleScrollRequestHandled}
                  initialTaskId={agentStates[tab.id]?.taskId ?? tab.taskId}
                  projectId={projectId}
                  isMobile={isMobile}
                  onClose={closeAssistantSidebar}
                  onCloseTab={() => handleCloseTabs([tab.id])}
                  isAgentLocked={isAgentRunning}
                  agentRefs={agentRefs.current}
                  onStateChange={handleAgentStateChange}
                  onTitleChange={handleTitleChange}
                  onAddToConversation={handleAppend}
                  onOpenMentionChapter={onOpenMentionChapter}
                />
              ))}
            {!isMobile && tabs.length === 0 && (
              <Flex
                className="right-sidebar-placeholder"
                direction="column"
                align="center"
                justify="center"
                gap="2"
              >
                <Text
                  size="2"
                  color="gray"
                >
                  {t("rightSidebar.empty")}
                </Text>
                <Text
                  size="1"
                  color="gray"
                >
                  {t("rightSidebar.emptyHint")}
                </Text>
              </Flex>
            )}
          </div>
          {!isMobile && pickerKind && (
            <SidebarEntityPicker
              projectId={projectId}
              kind={pickerKind}
              onClose={() => setPickerKind(null)}
              onSelect={(entityId, title) => {
                const id = `${pickerKind}:${entityId}`;
                setTabs((current) =>
                  current.some((tab) => tab.id === id)
                    ? current
                    : [...current, { id, kind: pickerKind, entityId, title }],
                );
                activateTab(id);
                setPickerKind(null);
              }}
            />
          )}
        </div>
      </ToolJumpProvider>
    );
  }),
);

interface SidebarTabPanelProps {
  tab: SidebarTab;
  prefix: string;
  isActive: boolean;
  scrollRequest: EditorScrollRequest | null;
  onScrollRequestHandled: (seq: number) => void;
  initialTaskId?: string | null;
  projectId: string;
  isMobile: boolean;
  onClose: () => void;
  onCloseTab: () => void;
  isAgentLocked: boolean;
  agentRefs: Map<string, AssistantSidebarHandle>;
  onStateChange: (id: string, state: AssistantSidebarState) => void;
  onTitleChange: (id: string, title: string) => void;
  onAddToConversation: (markup: string) => void;
  onOpenMentionChapter?: (id: string, title: string) => void;
}

function SidebarTabPanel({
  tab,
  prefix,
  isActive,
  scrollRequest,
  onScrollRequestHandled,
  initialTaskId,
  projectId,
  isMobile,
  onClose,
  onCloseTab,
  isAgentLocked,
  agentRefs,
  onStateChange,
  onTitleChange,
  onAddToConversation,
  onOpenMentionChapter,
}: SidebarTabPanelProps) {
  const handleStateChange = useCallback(
    (state: AssistantSidebarState) => {
      onStateChange(tab.id, state);
      onTitleChange(tab.id, state.taskTitle ?? "");
    },
    [onStateChange, onTitleChange, tab.id],
  );
  const handleTitleChange = useCallback(
    (title: string) => onTitleChange(tab.id, title),
    [onTitleChange, tab.id],
  );
  const handleRef = useCallback(
    (handle: AssistantSidebarHandle | null) => {
      if (handle) agentRefs.set(tab.id, handle);
      else agentRefs.delete(tab.id);
    },
    [agentRefs, tab.id],
  );
  return (
    <div
      role={isMobile ? undefined : "tabpanel"}
      id={`${prefix}-panel-${tab.id}`}
      aria-labelledby={isMobile ? undefined : `${prefix}-tab-${tab.id}`}
      hidden={!isActive}
      className="right-sidebar-tab-panel"
      inert={!isActive}
      data-plugin-agent-tab={tab.kind === "agent" ? tab.id : undefined}
      data-plugin-agent-project={tab.kind === "agent" ? projectId : undefined}
      data-plugin-agent-active={tab.kind === "agent" && isActive ? "true" : undefined}
      data-plugin-agent-task={tab.kind === "agent" ? (tab.taskId ?? "") : undefined}
    >
      {tab.kind === "agent" ? (
        <AssistantSidebar
          ref={handleRef}
          projectId={projectId}
          isMobileOverlay={isMobile}
          onClose={onClose}
          initialTaskId={initialTaskId}
          onStateChange={handleStateChange}
          onOpenMentionChapter={onOpenMentionChapter}
        />
      ) : (
        <SidebarEntityEditor
          kind={tab.kind}
          entityId={tab.entityId!}
          projectId={projectId}
          isAgentLocked={isAgentLocked}
          isActive={isActive}
          scrollRequest={scrollRequest}
          onScrollRequestHandled={onScrollRequestHandled}
          onCloseTab={onCloseTab}
          onTitleChange={handleTitleChange}
          onAddToConversation={onAddToConversation}
        />
      )}
    </div>
  );
}

function SidebarEntityPicker({
  projectId,
  kind,
  onClose,
  onSelect,
}: {
  projectId: string;
  kind: SidebarEntityKind;
  onClose: () => void;
  onSelect: (id: string, title: string) => void;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [expansion, setExpansion] = useState<{ query: string; values: Record<string, boolean> }>({
    query: "",
    values: {},
  });
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);
  const results = useQuery({
    queryKey: ["right-sidebar-picker", projectId, kind, query],
    refetchOnMount: "always",
    queryFn: async ({
      signal,
    }): Promise<
      {
        id: string;
        title: string;
        count: number;
        children?: { id: string; title: string; count: number }[];
      }[]
    > => {
      if (kind === "chapter") {
        const tree = await fetchChapters(projectId, query, signal);
        return tree.volumes.map((volume) => ({
          id: volume.id,
          title: volume.title,
          count: volume.chapterCount,
          children: volume.chapters.map((chapter) => ({
            id: chapter.id,
            title: chapter.title,
            count: chapter.wordCount,
          })),
        }));
      }
      if (kind === "note") {
        const tree = await fetchNoteTree(projectId);
        const normalizedQuery = query.toLowerCase();
        const collectNotes = (
          categories: NoteCategoryItem[],
          prefixPath = "",
        ): { id: string; title: string; count: number }[] => {
          const collected: { id: string; title: string; count: number }[] = [];
          for (const category of categories) {
            const nextPath = prefixPath ? `${prefixPath} / ${category.title}` : category.title;
            for (const note of category.notes) {
              const displayTitle = `${nextPath} / ${note.title}`;
              if (!normalizedQuery || displayTitle.toLowerCase().includes(normalizedQuery)) {
                collected.push({ id: note.id, title: note.title, count: 0 });
              }
            }
            collected.push(...collectNotes(category.categories, nextPath));
          }
          return collected;
        };
        const rootItems = tree.rootNotes
          .filter((note) => !normalizedQuery || note.title.toLowerCase().includes(normalizedQuery))
          .map((note) => ({ id: note.id, title: note.title, count: 0 }));
        return [...rootItems, ...collectNotes(tree.categories)];
      }
      if (kind === "character") {
        const characters = await fetchCharactersByProject(projectId, query, signal);
        return characters.items.map((character) => ({
          id: character.id,
          title: character.name,
          count: character.tokenCount,
        }));
      }
      const worldInfo = await fetchWorldInfoByProject(projectId);
      const entries = await fetchWorldInfoEntries(worldInfo.id, query, signal);
      return entries.items.map((entry) => ({
        id: entry.id,
        title: entry.name,
        count: entry.tokenCount,
      }));
    },
  });
  const items = (results.data ?? []).flatMap((item) => {
    if (!item.children) return [{ ...item, isFolder: false, isChild: false, isExpanded: false }];
    const isExpanded =
      (expansion.query === query ? expansion.values[item.id] : undefined) ?? Boolean(query);
    return [
      { ...item, isFolder: true, isChild: false, isExpanded },
      ...(isExpanded
        ? item.children.map((child) => ({
            ...child,
            isFolder: false,
            isChild: true,
            isExpanded: false,
          }))
        : []),
    ];
  });
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content
        maxWidth="360px"
        className="right-sidebar-picker"
        aria-describedby={undefined}
      >
        <Dialog.Title className="right-sidebar-picker-title">
          {t("rightSidebar.selectItem", { type: t(`rightSidebar.${kind}`) })}
        </Dialog.Title>
        <TextField.Root
          placeholder={t("rightSidebar.search")}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          aria-label={t("rightSidebar.search")}
        >
          <TextField.Slot>
            <Search size={16} />
          </TextField.Slot>
        </TextField.Root>
        <div
          className="right-sidebar-picker-results"
          aria-busy={results.isFetching}
        >
          {results.isFetching || results.isPending ? (
            <Flex
              className="right-sidebar-picker-status"
              align="center"
              justify="center"
              direction="column"
              gap="2"
            >
              <Spinner
                size={18}
                aria-label={t("rightSidebar.loading")}
              />
              <Text
                size="1"
                color="gray"
              >
                {t("rightSidebar.loading")}
              </Text>
            </Flex>
          ) : results.isError ? (
            <Flex
              className="right-sidebar-picker-status"
              align="center"
              justify="center"
              direction="column"
              gap="2"
            >
              <Text
                color="gray"
                size="2"
              >
                {t("rightSidebar.loadFailed")}
              </Text>
              <Button
                variant="soft"
                onClick={() => void results.refetch()}
              >
                {t("common.retry")}
              </Button>
            </Flex>
          ) : items.length === 0 ? (
            <Flex
              className="right-sidebar-picker-status"
              align="center"
              justify="center"
            >
              <Text
                color="gray"
                size="2"
              >
                {t("rightSidebar.noResults")}
              </Text>
            </Flex>
          ) : (
            <Virtuoso
              className="right-sidebar-picker-list"
              data={items}
              computeItemKey={(_index, item) => `${item.isFolder ? "folder" : "item"}:${item.id}`}
              itemContent={(_index, item) => (
                <button
                  type="button"
                  className="right-sidebar-picker-item"
                  data-child={item.isChild}
                  aria-expanded={item.isFolder ? item.isExpanded : undefined}
                  onClick={() => {
                    if (!item.isFolder) return onSelect(item.id, item.title);
                    setExpansion((current) => ({
                      query,
                      values: {
                        ...(current.query === query ? current.values : {}),
                        [item.id]: !item.isExpanded,
                      },
                    }));
                  }}
                >
                  {item.isFolder ? (
                    item.isExpanded ? (
                      <ChevronDown size={14} />
                    ) : (
                      <ChevronRight size={14} />
                    )
                  ) : null}
                  {item.isFolder ? (
                    <Folder size={14} />
                  ) : kind === "chapter" ? (
                    <FileText size={14} />
                  ) : kind === "note" ? (
                    <NotebookText size={14} />
                  ) : kind === "character" ? (
                    <UserRound size={14} />
                  ) : (
                    <BookOpen size={14} />
                  )}
                  <span className="right-sidebar-picker-item-title">{item.title}</span>
                  {kind !== "note" && (
                    <span className="right-sidebar-picker-item-count">
                      {t(
                        item.isFolder
                          ? "rightSidebar.chapterCount"
                          : kind === "chapter"
                            ? "rightSidebar.wordCount"
                            : "rightSidebar.tokenCount",
                        { count: item.count },
                      )}
                    </span>
                  )}
                </button>
              )}
            />
          )}
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
