/**
 * World Info Page
 *
 * 世界书主页面，按项目展示对应世界书条目与编辑器。
 */

import { Box, Flex, Text, Dialog, Button, Skeleton, IconButton, Tooltip } from "@radix-ui/themes";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, List } from "lucide-react";
import { motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Panel, Group, Separator } from "react-resizable-panels";
import { useSearchParams } from "react-router";

import "./world-info-page.css";

import { PanelLayoutLoading, type EditorScrollRequest } from "@/components";
import {
  EditorSidebarControlsContext,
  useEditorSidebarControls,
} from "@/components/editor-sidebar-controls";
import { EditorSidebarPanelContent } from "@/components/editor-sidebar-panel-content";
import { toast } from "@/components/toast";
import { AssistantSidebarHost, MobileAppSidebarTrigger, useAppShell } from "@/features/app-shell";
import { RightSidebarPanel } from "@/features/app-shell/components/right-sidebar-panel";
import type { AssistantSidebarState, ResolvedToolJumpTarget } from "@/features/assistant";
import { EditorTabBar, EmptyEditorTabs } from "@/features/writing/components/editor-tabs";
import { PageLoadingOverlay } from "@/features/writing/components/page-loading-overlay";
import {
  useEntityPluginTabHost,
  useEntityTabs,
} from "@/features/writing/components/use-entity-tabs";
import { useMobileSidebarSwipe } from "@/hooks/use-mobile-sidebar-swipe";
import { usePersistedPanelLayout } from "@/hooks/use-persisted-panel-layout";
import {
  fetchWorldInfoByProject,
  fetchProjects,
  fetchWorldInfoEntries,
  fetchWorldInfoEntry,
  createWorldInfoEntry,
  toggleWorldInfoEntry,
  deleteWorldInfoEntry,
  moveWorldInfoEntry,
  batchDeleteWorldInfoEntries,
  batchToggleWorldInfoEntries,
} from "@/lib/api-client";
import { getPreference, setPreference } from "@/lib/local-db";
import type {
  WorldInfoEntry,
  WorldInfoEntryBrief,
  WorldInfoEntryBriefListResponse,
} from "@/lib/world-info.types";

import { EntryEditor } from "../components/entry-editor";
import { EntryList } from "../components/entry-list";
import { ImportWorldInfoDialog } from "../components/import-world-info-dialog";
import { useWorldInfoStore } from "../store/use-world-info-store";
import {
  mergeWorldInfoEntryOrder,
  updateWorldInfoEntryBrief,
  updateWorldInfoEntryBriefs,
} from "./world-info-entry-cache";

const LAST_PROJECT_KEY = "worldInfo.lastProjectId";
const LAST_ENTRY_KEY = "worldInfo.lastEntryId";
const PANEL_LAYOUT_KEY = "panel-layout.world-info";
const PANEL_IDS = ["left-sidebar", "editor", "right-sidebar"];

function generateUniqueEntryName(baseName: string, entries: WorldInfoEntryBrief[]): string {
  const normalizedName = baseName.trim();
  const existingNames = new Set(entries.map((entry) => entry.name));
  if (!existingNames.has(normalizedName)) return normalizedName;

  let counter = 1;
  while (existingNames.has(`${normalizedName} (${counter})`)) {
    counter += 1;
  }
  return `${normalizedName} (${counter})`;
}

export function WorldInfoPage() {
  const { t } = useTranslation();
  const editorSidebarControls = useEditorSidebarControls();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { closeAssistantSidebar, isMobile, openAssistantSidebar } = useAppShell();

  const {
    currentWorldInfoId,
    currentProjectId,
    setCurrentProject,
    setCurrentWorldInfo,
    currentEntryId,
    setCurrentEntry,
    sidebarOpen,
    setSidebarOpen,
    setFromWriting,
  } = useWorldInfoStore();
  const mobileSidebarSwipeRef = useMobileSidebarSwipe({
    isEnabled: isMobile && Boolean(currentProjectId),
    isOpen: sidebarOpen,
    onOpen: () => setSidebarOpen(true),
    onClose: () => setSidebarOpen(false),
  });

  // 删除确认对话框状态
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [entryToDelete, setEntryToDelete] = useState<WorldInfoEntryBrief | null>(null);
  const panelLayout = usePersistedPanelLayout(PANEL_LAYOUT_KEY, PANEL_IDS, !isMobile);

  // 排序状态
  type SortField = "order" | "uid" | "tokenCount" | "name";
  type SortDirection = "asc" | "desc";
  const [sortField, setSortField] = useState<SortField>("order");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");
  const [isCreatingEntry, setIsCreatingEntry] = useState(false);
  const [scrollToLine, setScrollToLine] = useState<number | null>(null);
  const [editorScrollRequest, setEditorScrollRequest] = useState<
    (EditorScrollRequest & { entryId: string }) | null
  >(null);
  const editorScrollSequenceRef = useRef(0);
  const toolJumpSequenceRef = useRef(0);
  const skipEntryRestoreWorldInfoIdRef = useRef<string | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [assistantState, setAssistantState] = useState<AssistantSidebarState>({
    agentStatus: "idle",
    isAgentRunning: false,
  });
  const assistantStateRef = useRef(assistantState);
  assistantStateRef.current = assistantState;

  // 从 URL 参数初始化状态
  useEffect(() => {
    const projectId = searchParams.get("projectId");
    const from = searchParams.get("from");

    if (from === "writing" && projectId) {
      setFromWriting(true, projectId);
    }
  }, [searchParams, setFromWriting]);

  const { data: projectsData, isLoading: isProjectsLoading } = useQuery({
    queryKey: ["projects", "world-info-page"],
    queryFn: () => fetchProjects({ page: 1, pageSize: 100 }),
  });

  const projects = useMemo(() => projectsData?.items ?? [], [projectsData?.items]);
  const projectIdFromUrl = searchParams.get("projectId");

  useEffect(() => {
    const initProject = async () => {
      if (currentProjectId || projects.length === 0) return;
      const cachedProjectId = await getPreference(LAST_PROJECT_KEY);
      const nextProjectId =
        (projectIdFromUrl && projects.some((project) => project.id === projectIdFromUrl)
          ? projectIdFromUrl
          : null) ??
        (cachedProjectId && projects.some((project) => project.id === cachedProjectId)
          ? cachedProjectId
          : null) ??
        projects[0]?.id ??
        null;
      setCurrentProject(nextProjectId);
    };

    void initProject();
  }, [currentProjectId, projectIdFromUrl, projects, setCurrentProject]);

  useEffect(() => {
    if (currentProjectId) void setPreference(LAST_PROJECT_KEY, currentProjectId);
  }, [currentProjectId]);

  const { data: projectWorldInfo, isLoading: isWorldInfoLoading } = useQuery({
    queryKey: ["world-info-by-project", currentProjectId],
    queryFn: () => fetchWorldInfoByProject(currentProjectId!),
    enabled: !!currentProjectId,
  });

  useEffect(() => {
    setCurrentWorldInfo(projectWorldInfo?.id ?? null);
  }, [projectWorldInfo?.id, setCurrentWorldInfo]);

  useEffect(() => {
    if (!currentProjectId) {
      setCurrentWorldInfo(null);
      setCurrentEntry(null);
    }
  }, [currentProjectId, setCurrentEntry, setCurrentWorldInfo]);

  useEffect(() => {
    if (skipEntryRestoreWorldInfoIdRef.current !== currentWorldInfoId) {
      skipEntryRestoreWorldInfoIdRef.current = null;
    }
  }, [currentWorldInfoId]);

  useEffect(() => {
    if (currentEntryId) void setPreference(LAST_ENTRY_KEY, currentEntryId);
  }, [currentEntryId]);

  // 获取条目列表（轻量，不含 content）
  const { data: entriesData, isLoading: entriesLoading } = useQuery({
    queryKey: ["world-info-entries", currentWorldInfoId],
    queryFn: () => fetchWorldInfoEntries(currentWorldInfoId!),
    enabled: !!currentWorldInfoId,
    staleTime: 0,
  });

  // 获取当前选中条目的完整数据
  const { data: selectedEntry, isLoading: isEntryLoading } = useQuery({
    queryKey: ["world-info-entry-detail", currentEntryId],
    queryFn: ({ signal }) => fetchWorldInfoEntry(currentEntryId!, signal),
    enabled: !!currentEntryId,
    staleTime: 0,
  });

  const entries = useMemo(() => entriesData?.items ?? [], [entriesData?.items]);
  const entityTabs = useEntityTabs(
    "world-info",
    currentProjectId,
    currentEntryId,
    entries,
    Boolean(entriesData && projectWorldInfo?.id === currentWorldInfoId),
    (id) => {
      if (!id) skipEntryRestoreWorldInfoIdRef.current = currentWorldInfoId;
      setCurrentEntry(id);
    },
  );
  useEntityPluginTabHost({
    enabled: !isMobile && Boolean(currentProjectId) && entityTabs.isLoaded,
    projectId: currentProjectId,
    entityKind: "world_info_entry",
    entityTabs,
    resolveEntity: async (entityId) => {
      let matched = entries.find((entry) => entry.id === entityId);
      if (!matched && currentWorldInfoId) {
        const latest = await queryClient.fetchQuery({
          queryKey: ["world-info-entries", currentWorldInfoId],
          queryFn: () => fetchWorldInfoEntries(currentWorldInfoId),
          staleTime: 0,
        });
        matched = latest.items.find((entry) => entry.id === entityId);
      }
      return matched ? { id: matched.id, title: matched.name } : null;
    },
  });

  useEffect(() => {
    const restoreEntry = async () => {
      if (
        !entityTabs.isLoaded ||
        entityTabs.hasSaved ||
        !currentWorldInfoId ||
        currentEntryId ||
        entries.length === 0 ||
        skipEntryRestoreWorldInfoIdRef.current === currentWorldInfoId
      )
        return;
      const cachedEntryId = await getPreference(LAST_ENTRY_KEY);
      if (cachedEntryId && entries.some((entry) => entry.id === cachedEntryId)) {
        setCurrentEntry(cachedEntryId);
      }
    };

    void restoreEntry();
  }, [
    currentEntryId,
    currentWorldInfoId,
    entries,
    entityTabs.isLoaded,
    entityTabs.hasSaved,
    setCurrentEntry,
  ]);

  useEffect(() => {
    if (!currentEntryId || !entriesData) return;
    if (!entries.some((entry) => entry.id === currentEntryId)) {
      setCurrentEntry(null);
    }
  }, [currentEntryId, entries, entriesData, setCurrentEntry]);

  /** 从完整条目提取轻量字段，用于更新列表缓存 */
  const extractBrief = useCallback(
    (entry: WorldInfoEntry): WorldInfoEntryBrief => ({
      id: entry.id,
      worldInfoId: entry.worldInfoId,
      uid: entry.uid,
      name: entry.name,
      order: entry.order,
      tokenCount: entry.tokenCount,
      isEnabled: entry.isEnabled,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }),
    [],
  );

  const removeEntryCaches = useCallback(
    async (worldInfoId: string, entryIds: string[]) => {
      const deletedEntryIds = new Set(entryIds);
      await queryClient.cancelQueries({
        queryKey: ["world-info-entries", worldInfoId],
        exact: true,
      });
      await Promise.all(
        entryIds.map((entryId) =>
          queryClient.cancelQueries({
            queryKey: ["world-info-entry-detail", entryId],
            exact: true,
          }),
        ),
      );
      queryClient.setQueryData(
        ["world-info-entries", worldInfoId],
        (oldData: WorldInfoEntryBriefListResponse | undefined) => {
          if (!oldData) return oldData;
          const items = oldData.items.filter((entry) => !deletedEntryIds.has(entry.id));
          if (items.length === oldData.items.length) return oldData;
          return {
            ...oldData,
            items,
            total: oldData.total - (oldData.items.length - items.length),
          };
        },
      );
      entryIds.forEach((entryId) => {
        queryClient.removeQueries({
          queryKey: ["world-info-entry-detail", entryId],
          exact: true,
        });
      });
    },
    [queryClient],
  );

  // 创建条目
  const createEntryMutation = useMutation({
    mutationFn: (name: string) =>
      createWorldInfoEntry(currentWorldInfoId!, {
        name,
      }),
    onSuccess: (newEntry) => {
      const brief = extractBrief(newEntry);
      queryClient.setQueryData(
        ["world-info-entries", currentWorldInfoId],
        (oldData: WorldInfoEntryBriefListResponse | undefined) => {
          if (!oldData) {
            return {
              items: [brief],
              total: 1,
            };
          }

          return {
            ...oldData,
            items: [...oldData.items, brief],
            total: oldData.total + 1,
          };
        },
      );
      queryClient.setQueryData(["world-info-entry-detail", newEntry.id], newEntry);
      setCurrentEntry(newEntry.id);
    },
    onError: () => {
      toast.error(t("worldInfo.createFailed"));
    },
    onSettled: () => {
      setIsCreatingEntry(false);
    },
  });

  // 切换条目启用状态
  const toggleEntryMutation = useMutation({
    mutationFn: (entryId: string) => toggleWorldInfoEntry(entryId),
    mutationKey: ["world-info-entry-toggle", currentWorldInfoId],
    scope: { id: `world-info-entry-state-${currentWorldInfoId ?? ""}` },
    onMutate: async (entryId) => {
      const queryKey = ["world-info-entries", currentWorldInfoId] as const;
      await queryClient.cancelQueries({ queryKey });
      const previousEntries = queryClient.getQueryData<WorldInfoEntryBriefListResponse>(queryKey);

      queryClient.setQueryData(queryKey, (data: WorldInfoEntryBriefListResponse | undefined) =>
        updateWorldInfoEntryBrief(data, entryId, (entry) => ({
          ...entry,
          isEnabled: !entry.isEnabled,
        })),
      );

      return { previousEntries, queryKey };
    },
    onSuccess: (updatedEntry, _entryId, context) => {
      toast.success(t("worldInfo.entryStatusUpdated"));
      const brief = extractBrief(updatedEntry);
      queryClient.setQueryData(
        context.queryKey,
        (oldData: WorldInfoEntryBriefListResponse | undefined) => {
          return updateWorldInfoEntryBrief(oldData, updatedEntry.id, () => brief);
        },
      );
      queryClient.setQueryData(["world-info-entry-detail", updatedEntry.id], updatedEntry);
    },
    onError: (_error, _entryId, context) => {
      toast.error(t("worldInfo.entryStatusUpdateFailed"));
      if (context?.previousEntries) {
        queryClient.setQueryData(context.queryKey, context.previousEntries);
      }
    },
    onSettled: (_data, _error, _entryId, context) =>
      context ? queryClient.invalidateQueries({ queryKey: context.queryKey }) : undefined,
  });

  // 删除条目
  const deleteEntryMutation = useMutation({
    mutationFn: (entryId: string) => deleteWorldInfoEntry(entryId),
    onSuccess: async (_data, entryId) => {
      if (!currentWorldInfoId) return;
      if (useWorldInfoStore.getState().currentEntryId === entryId) {
        skipEntryRestoreWorldInfoIdRef.current = currentWorldInfoId;
        setCurrentEntry(null);
      }
      await removeEntryCaches(currentWorldInfoId, [entryId]);
      queryClient.invalidateQueries({
        queryKey: ["world-info-entries", currentWorldInfoId],
      });
      toast.success(t("worldInfo.entryDeleted"));
      setEntryToDelete(null);
      setDeleteDialogOpen(false);
    },
    onError: () => {
      toast.error(t("worldInfo.deleteFailed"));
      setDeleteDialogOpen(false);
    },
  });

  const handleSelectProject = useCallback(
    (projectId: string) => {
      setCurrentProject(projectId || null);
      setIsCreatingEntry(false);
      setSidebarOpen(false);
      closeAssistantSidebar();
    },
    [closeAssistantSidebar, setCurrentProject, setSidebarOpen],
  );

  /** 处理创建条目 */
  const handleCreateEntry = useCallback(() => {
    if (currentWorldInfoId) {
      const name = generateUniqueEntryName(t("worldInfo.newEntry"), entries);
      setCurrentEntry(null);
      setIsCreatingEntry(true);
      createEntryMutation.mutate(name);
    }
  }, [currentWorldInfoId, createEntryMutation, entries, setCurrentEntry, t]);

  /** 处理选择条目 */
  const handleSelectEntry = useCallback(
    (entryId: string) => {
      setCurrentEntry(entryId);
      setSidebarOpen(false);
    },
    [setCurrentEntry, setSidebarOpen],
  );

  /** 处理切换条目启用状态 */
  const handleToggleEntry = useCallback(
    (entryId: string) => {
      toggleEntryMutation.mutate(entryId);
    },
    [toggleEntryMutation],
  );

  /** 处理删除条目确认 */
  const handleDeleteEntry = useCallback((entry: WorldInfoEntryBrief) => {
    setEntryToDelete(entry);
    setDeleteDialogOpen(true);
  }, []);

  /** 确认删除 */
  const handleConfirmDelete = useCallback(() => {
    if (entryToDelete) {
      deleteEntryMutation.mutate(entryToDelete.id);
    }
  }, [entryToDelete, deleteEntryMutation]);

  /** 乐观更新条目顺序 */
  const handleReorderEntries = useCallback(
    (reorderedEntries: WorldInfoEntryBrief[]) => {
      queryClient.setQueryData(
        ["world-info-entries", currentWorldInfoId],
        (oldData: WorldInfoEntryBriefListResponse | undefined) => {
          if (!oldData) {
            return {
              items: reorderedEntries,
              total: reorderedEntries.length,
            };
          }
          return {
            ...oldData,
            items: mergeWorldInfoEntryOrder(oldData, reorderedEntries)?.items ?? oldData.items,
          };
        },
      );
    },
    [currentWorldInfoId, queryClient],
  );

  /** 保存单条拖拽排序 */
  const handleSaveDragOrder = useCallback(
    async (entryId: string, newOrder: number) => {
      try {
        await moveWorldInfoEntry(entryId, newOrder);
        toast.success(t("worldInfo.entryOrderUpdated"));
      } catch (error) {
        console.error("Failed to save drag order:", error);
        toast.error(t("worldInfo.entryOrderUpdateFailed"));
        queryClient.invalidateQueries({
          queryKey: ["world-info-entries", currentWorldInfoId],
        });
      }
    },
    [currentWorldInfoId, queryClient, t],
  );

  /** 处理排序切换 */
  const handleSortChange = useCallback(
    (field: SortField) => {
      if (sortField === field) {
        setSortDirection((prev) => (prev === "asc" ? "desc" : "asc"));
      } else {
        setSortField(field);
        setSortDirection("asc");
      }
    },
    [sortField],
  );

  /** 将条目置顶，本质为一次排序操作 */
  const handlePinEntry = useCallback(
    (entry: WorldInfoEntryBrief) => {
      const orderedEntries = [...entries].sort((a, b) => a.order - b.order);
      const currentIndex = orderedEntries.findIndex((item) => item.id === entry.id);
      if (currentIndex <= 0) return;

      const pinnedEntries = [
        orderedEntries[currentIndex],
        ...orderedEntries.slice(0, currentIndex),
        ...orderedEntries.slice(currentIndex + 1),
      ].map((item, index) => ({
        ...item,
        order: index + 1,
      }));

      handleReorderEntries(pinnedEntries);
      void handleSaveDragOrder(entry.id, 1);
    },
    [entries, handleReorderEntries, handleSaveDragOrder],
  );

  /** 批量删除条目 */
  const handleBatchDelete = useCallback(
    async (entryIds: string[]) => {
      if (!currentWorldInfoId) return;
      try {
        const count = await batchDeleteWorldInfoEntries(currentWorldInfoId, entryIds);
        const currentEntryId = useWorldInfoStore.getState().currentEntryId;
        if (currentEntryId && entryIds.includes(currentEntryId)) {
          skipEntryRestoreWorldInfoIdRef.current = currentWorldInfoId;
          setCurrentEntry(null);
        }
        await removeEntryCaches(currentWorldInfoId, entryIds);
        queryClient.invalidateQueries({
          queryKey: ["world-info-entries", currentWorldInfoId],
        });
        toast.success(t("worldInfo.batchDeleted", { count }));
      } catch {
        toast.error(t("worldInfo.deleteFailed"));
      }
    },
    [currentWorldInfoId, queryClient, removeEntryCaches, setCurrentEntry, t],
  );

  const batchToggleMutation = useMutation({
    mutationFn: ({ entryIds, isEnabled }: { entryIds: string[]; isEnabled: boolean }) =>
      batchToggleWorldInfoEntries(currentWorldInfoId!, entryIds, isEnabled),
    mutationKey: ["world-info-entry-batch-toggle", currentWorldInfoId],
    scope: { id: `world-info-entry-state-${currentWorldInfoId ?? ""}` },
    onMutate: async ({ entryIds, isEnabled }) => {
      const queryKey = ["world-info-entries", currentWorldInfoId] as const;
      await queryClient.cancelQueries({ queryKey });
      const previousEntries = queryClient.getQueryData<WorldInfoEntryBriefListResponse>(queryKey);

      queryClient.setQueryData(queryKey, (data: WorldInfoEntryBriefListResponse | undefined) =>
        updateWorldInfoEntryBriefs(data, entryIds, (entry) => ({ ...entry, isEnabled })),
      );

      return { previousEntries, queryKey };
    },
    onSuccess: (count) => {
      toast.success(t("worldInfo.batchToggled", { count }));
    },
    onError: (_error, _variables, context) => {
      toast.error(t("worldInfo.entryStatusUpdateFailed"));
      if (context?.previousEntries) {
        queryClient.setQueryData(context.queryKey, context.previousEntries);
      }
    },
    onSettled: (_data, _error, _variables, context) =>
      context ? queryClient.invalidateQueries({ queryKey: context.queryKey }) : undefined,
  });

  /** 批量切换条目开关 */
  const handleBatchToggle = useCallback(
    (entryIds: string[], isEnabled: boolean) => {
      if (!currentWorldInfoId) return;
      batchToggleMutation.mutate({ entryIds, isEnabled });
    },
    [batchToggleMutation, currentWorldInfoId],
  );

  /** 处理从搜索面板导航到匹配行 */
  const handleNavigateToMatch = useCallback(
    (entryId: string, lineNumber: number) => {
      setCurrentEntry(entryId);
      setScrollToLine(lineNumber);
    },
    [setCurrentEntry],
  );

  /** 滚动完成后清除 */
  const handleScrollComplete = useCallback(() => {
    setScrollToLine(null);
  }, []);

  const handleEditorScrollRequestHandled = useCallback((seq: number) => {
    setEditorScrollRequest((current) => (current?.seq === seq ? null : current));
  }, []);

  const handleJumpToToolTarget = useCallback(
    async (target: ResolvedToolJumpTarget): Promise<boolean> => {
      if (target.kind !== "world_info_entry") {
        return false;
      }

      const jumpSeq = ++toolJumpSequenceRef.current;
      let matched = entries.find((entry) => entry.id === target.entityId);
      if (!matched && currentWorldInfoId) {
        const latestEntries = await queryClient.fetchQuery({
          queryKey: ["world-info-entries", currentWorldInfoId],
          queryFn: () => fetchWorldInfoEntries(currentWorldInfoId),
        });
        if (jumpSeq !== toolJumpSequenceRef.current) return true;
        matched = latestEntries.items.find((entry) => entry.id === target.entityId);
      }
      if (!matched) {
        toast.error(t("rightSidebar.loadFailed"));
        return true;
      }
      if (jumpSeq !== toolJumpSequenceRef.current) return true;

      setCurrentEntry(matched.id);
      if (target.scrollToLine != null && target.scrollToLine >= 1) {
        editorScrollSequenceRef.current += 1;
        setEditorScrollRequest({
          entryId: matched.id,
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
    [closeAssistantSidebar, currentWorldInfoId, entries, isMobile, queryClient, setCurrentEntry, t],
  );

  // 当前选中的条目（从详情查询获取完整数据）
  // selectedEntry 来自 useQuery，已在上方声明

  const isAgentLocked = Boolean(currentProjectId && assistantState.isAgentRunning);

  // 侧边栏内容
  const sidebarContent = currentProjectId ? (
    <EntryList
      projects={projects}
      currentProjectId={currentProjectId}
      onSelectProject={handleSelectProject}
      onImport={() => setImportDialogOpen(true)}
      entries={entries}
      onCreateEntry={handleCreateEntry}
      onSelectEntry={handleSelectEntry}
      onToggleEntry={handleToggleEntry}
      onDeleteEntry={handleDeleteEntry}
      onPinEntry={handlePinEntry}
      onReorderEntries={handleReorderEntries}
      onSaveDragOrder={handleSaveDragOrder}
      isLoading={entriesLoading}
      sortField={sortField}
      sortDirection={sortDirection}
      onSortChange={handleSortChange}
      onBatchDelete={handleBatchDelete}
      onBatchToggle={handleBatchToggle}
      onNavigateToMatch={handleNavigateToMatch}
    />
  ) : (
    <Flex
      align="center"
      justify="center"
      height="100%"
      p="4"
    >
      <Text
        size="2"
        color="gray"
        align="center"
      >
        {t("worldInfo.noProject")}
      </Text>
    </Flex>
  );

  const agentSidebarContent = currentProjectId ? (
    <AssistantSidebarHost
      projectId={currentProjectId}
      onStateChange={setAssistantState}
      onJumpToToolTarget={handleJumpToToolTarget}
      isMobileOverlay={isMobile}
    />
  ) : (
    <Flex
      align="center"
      justify="center"
      height="100%"
      p="4"
    >
      <Text
        size="2"
        color="gray"
        align="center"
      >
        {t("worldInfo.noProject")}
      </Text>
    </Flex>
  );

  const editorContent = isCreatingEntry ? (
    <Box p="4">
      <Flex
        direction="column"
        gap="4"
        style={{ maxWidth: 800, margin: "0 auto" }}
      >
        <Skeleton
          width="120px"
          height="14px"
        />
        <Skeleton
          width="100%"
          height="36px"
        />
        <Flex gap="4">
          <Skeleton
            style={{ flex: 1 }}
            height="36px"
          />
          <Skeleton
            style={{ flex: 1 }}
            height="36px"
          />
        </Flex>
        <Skeleton
          width="100%"
          height="200px"
        />
        <Skeleton
          width="100%"
          height="80px"
        />
      </Flex>
    </Box>
  ) : currentEntryId && selectedEntry ? (
    <EntryEditor
      key={selectedEntry.id}
      entry={selectedEntry}
      worldInfoId={currentWorldInfoId!}
      projectId={currentProjectId ?? undefined}
      entries={entries}
      scrollToLine={scrollToLine}
      onScrollComplete={handleScrollComplete}
      scrollRequest={
        editorScrollRequest?.entryId === selectedEntry.id
          ? { line: editorScrollRequest.line, seq: editorScrollRequest.seq }
          : null
      }
      onScrollRequestHandled={handleEditorScrollRequestHandled}
      isAgentLocked={isAgentLocked}
      canSave={() => !assistantStateRef.current.isAgentRunning}
    />
  ) : currentEntryId && isEntryLoading ? (
    <Box p="4">
      <Flex
        direction="column"
        gap="4"
        style={{ maxWidth: 800, margin: "0 auto" }}
      >
        <Skeleton
          width="120px"
          height="14px"
        />
        <Skeleton
          width="100%"
          height="36px"
        />
        <Flex gap="4">
          <Skeleton
            style={{ flex: 1 }}
            height="36px"
          />
          <Skeleton
            style={{ flex: 1 }}
            height="36px"
          />
        </Flex>
        <Skeleton
          width="100%"
          height="200px"
        />
        <Skeleton
          width="100%"
          height="80px"
        />
      </Flex>
    </Box>
  ) : (
    <EmptyEditorTabs />
  );

  return (
    <Flex
      {...mobileSidebarSwipeRef}
      className="world-info-page mobile-sidebar-swipe-surface"
      direction="column"
      style={{
        height: "100%",
        minHeight: 0,
        overflow: "hidden",
      }}
    >
      <PageLoadingOverlay
        isLoading={
          isProjectsLoading ||
          Boolean(!currentProjectId && projects.length > 0) ||
          Boolean(
            currentProjectId &&
            (!entityTabs.isLoaded ||
              (!isMobile && !panelLayout.isLoaded) ||
              isWorldInfoLoading ||
              entriesLoading ||
              (projectWorldInfo && projectWorldInfo.id !== currentWorldInfoId)),
          )
        }
      />
      <Flex
        direction="column"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
        }}
      >
        <Flex
          direction="column"
          style={{ height: "100%", minHeight: 0 }}
        >
          {!isMobile && currentProjectId && panelLayout.isLoaded ? (
            <Group
              orientation="horizontal"
              className="world-info-page-group"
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
                  <Box className="world-info-page-sidebar world-info-page-sidebar--left">
                    {sidebarContent}
                  </Box>
                </EditorSidebarPanelContent>
              </Panel>

              <Separator
                className="resize-handle world-info-page-separator"
                disabled={!editorSidebarControls.isLeftOpen}
              />

              <Panel
                id="editor"
                minSize={30}
              >
                <EditorSidebarControlsContext.Provider value={editorSidebarControls}>
                  <Box
                    data-scroll-container
                    className="world-info-page-editor-shell"
                  >
                    {entityTabs.isLoaded && <EditorTabBar {...entityTabs} />}
                    <Box className="world-info-page-content-fill">{editorContent}</Box>
                  </Box>
                </EditorSidebarControlsContext.Provider>
              </Panel>

              <RightSidebarPanel id="right-sidebar">
                <Box className="world-info-page-sidebar world-info-page-sidebar--right">
                  {agentSidebarContent}
                </Box>
              </RightSidebarPanel>
            </Group>
          ) : currentProjectId && isMobile ? (
            <Flex className="world-info-page-mobile-layout">
              <Box className="world-info-page-editor-shell world-info-page-editor-shell--mobile">
                <Flex
                  align="center"
                  justify="between"
                  px="3"
                  py="2"
                  className="world-info-page-mobile-topbar"
                >
                  <Flex
                    align="center"
                    gap="1"
                  >
                    <MobileAppSidebarTrigger />
                    <Tooltip content={t("worldInfo.entries")}>
                      <IconButton
                        variant="ghost"
                        color="gray"
                        highContrast
                        size="2"
                        aria-label={t("worldInfo.entries")}
                        onClick={() => setSidebarOpen(!sidebarOpen)}
                      >
                        <List size={18} />
                      </IconButton>
                    </Tooltip>
                  </Flex>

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

                <Box
                  data-scroll-container
                  className="world-info-page-content-fill"
                >
                  {editorContent}
                </Box>

                <motion.div
                  initial={false}
                  animate={{ opacity: sidebarOpen ? 1 : 0 }}
                  transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                  onClick={() => setSidebarOpen(false)}
                  className="world-info-page-mobile-sidebar-backdrop"
                  style={{ pointerEvents: sidebarOpen ? "auto" : "none" }}
                />

                <Box
                  className="mobile-sidebar-sheet world-info-page-mobile-sidebar-sheet"
                  data-open={String(sidebarOpen)}
                >
                  {sidebarContent}
                </Box>
              </Box>
            </Flex>
          ) : currentProjectId ? (
            <PanelLayoutLoading />
          ) : (
            <Flex
              align="center"
              justify="center"
              height="100%"
              direction="column"
              gap="2"
            >
              <Text
                size="3"
                weight="medium"
              >
                {t("worldInfo.noProject")}
              </Text>
              <Text
                size="2"
                color="gray"
              >
                {t("worldInfo.noProjectHint")}
              </Text>
            </Flex>
          )}
        </Flex>
      </Flex>

      {isMobile && currentProjectId ? agentSidebarContent : null}

      <ImportWorldInfoDialog
        open={importDialogOpen}
        worldInfoId={currentWorldInfoId}
        onOpenChange={setImportDialogOpen}
        onSuccess={() => {
          queryClient.invalidateQueries({ queryKey: ["world-info-entries", currentWorldInfoId] });
        }}
      />

      {/* 删除确认对话框 */}
      <Dialog.Root
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
      >
        <Dialog.Content style={{ maxWidth: 400 }}>
          <Dialog.Title>{t("worldInfo.deleteEntry")}</Dialog.Title>
          <Dialog.Description
            size="2"
            mb="4"
          >
            {t("worldInfo.deleteEntryConfirm", { name: entryToDelete?.name })}
          </Dialog.Description>
          <Flex
            gap="3"
            justify="end"
          >
            <Dialog.Close>
              <Button
                variant="soft"
                color="gray"
              >
                {t("common.cancel")}
              </Button>
            </Dialog.Close>
            <Button
              variant="solid"
              color="red"
              onClick={handleConfirmDelete}
              disabled={deleteEntryMutation.isPending}
            >
              {t("common.delete")}
            </Button>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>
    </Flex>
  );
}
