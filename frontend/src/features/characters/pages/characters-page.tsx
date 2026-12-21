import { AlertDialog, Box, Button, Flex, IconButton, Tooltip, Text } from "@radix-ui/themes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, List } from "lucide-react";
import { motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Group, Panel, Separator } from "react-resizable-panels";
import { useSearchParams } from "react-router";

import { PanelLayoutLoading, type EditorScrollRequest } from "@/components";
import {
  EditorSidebarControlsContext,
  useEditorSidebarControls,
} from "@/components/editor-sidebar-controls";
import { EditorSidebarPanelContent } from "@/components/editor-sidebar-panel-content";
import { EditorStatusBar } from "@/components/editor-status-bar";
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
  batchDeleteCharacters,
  batchFavoriteCharacters,
  createCharacter,
  deleteCharacter,
  fetchCharacter,
  fetchCharacterGraph,
  fetchCharactersByProject,
  fetchProjects,
  updateCharacter,
} from "@/lib/api-client";
import type { Character, CharacterListItem, CharacterListResponse } from "@/lib/character.types";
import { getPreference, setPreference } from "@/lib/local-db";
import { countTokens } from "@/lib/tiktoken-utils";

import { CharacterEditor } from "../components/character-editor";
import { CharacterGraphView } from "../components/character-graph";
import { CharacterList } from "../components/character-list";
import { CharacterProfileDialog } from "../components/character-profile-dialog";
import { useCharactersStore } from "../store/use-characters-store";
import { shouldShowCharacterEditorLoading } from "./character-editor-loading-state";

import "./characters-page.css";

const LAST_PROJECT_KEY = "characters.lastProjectId";
const LAST_CHARACTER_KEY = "characters.lastCharacterId";
const PANEL_LAYOUT_KEY = "panel-layout.characters";
const PANEL_IDS = ["characters-list", "characters-editor", "characters-right"];

function toCharacterListItem(character: Character): CharacterListItem {
  return {
    id: character.id,
    projectId: character.projectId,
    name: character.name,
    imageUrl: character.imageUrl,
    tokenCount: countTokens(character.description),
    isFavorited: character.isFavorited,
    createdAt: character.createdAt,
    updatedAt: character.updatedAt,
    relationshipCount: character.relationshipCount,
  };
}

function sortCharacters(characters: CharacterListItem[]): CharacterListItem[] {
  return [...characters].sort((a, b) => {
    const favoriteComparison = Number(b.isFavorited) - Number(a.isFavorited);
    if (favoriteComparison !== 0) return favoriteComparison;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function CharactersPage() {
  const { t } = useTranslation();
  const editorSidebarControls = useEditorSidebarControls();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { closeAssistantSidebar, isMobile, openAssistantSidebar } = useAppShell();
  const {
    currentProjectId,
    currentCharacterId,
    isListOpen,
    setCurrentProject,
    setCurrentCharacter,
    setListOpen,
  } = useCharactersStore();
  const [view, setView] = useState<"editor" | "graph">("editor");
  const mobileSidebarSwipeRef = useMobileSidebarSwipe({
    isEnabled: isMobile && Boolean(currentProjectId) && view === "editor",
    isOpen: isListOpen,
    onOpen: () => setListOpen(true),
    onClose: () => setListOpen(false),
  });
  const [profileCharacter, setProfileCharacter] = useState<CharacterListItem | null>(null);
  const [deleteCharacterTarget, setDeleteCharacterTarget] = useState<CharacterListItem | null>(
    null,
  );
  const [assistantState, setAssistantState] = useState<AssistantSidebarState>({
    agentStatus: "idle",
    isAgentRunning: false,
  });
  const assistantStateRef = useRef(assistantState);
  assistantStateRef.current = assistantState;
  const [selectedCharacterLoadVersion, setSelectedCharacterLoadVersion] = useState(0);
  const [editorScrollRequest, setEditorScrollRequest] = useState<
    (EditorScrollRequest & { characterId: string }) | null
  >(null);
  const editorScrollSequenceRef = useRef(0);
  const toolJumpSequenceRef = useRef(0);
  const panelLayout = usePersistedPanelLayout(PANEL_LAYOUT_KEY, PANEL_IDS, !isMobile);
  const isCreatingCharacterRef = useRef(false);
  const skipCharacterRestoreProjectIdRef = useRef<string | null>(null);

  const { data: projectsData, isLoading: isProjectsLoading } = useQuery({
    queryKey: ["projects", "characters-page"],
    queryFn: () => fetchProjects({ page: 1, pageSize: 100 }),
  });

  const projects = useMemo(() => projectsData?.items ?? [], [projectsData?.items]);

  useEffect(() => {
    const initProject = async () => {
      if (currentProjectId || projects.length === 0) return;
      const projectIdFromUrl = searchParams.get("projectId");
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
  }, [currentProjectId, projects, searchParams, setCurrentProject]);

  useEffect(() => {
    if (currentProjectId) void setPreference(LAST_PROJECT_KEY, currentProjectId);
  }, [currentProjectId]);

  useEffect(() => {
    if (skipCharacterRestoreProjectIdRef.current !== currentProjectId) {
      skipCharacterRestoreProjectIdRef.current = null;
    }
  }, [currentProjectId]);

  const { data: charactersData, isLoading: isCharactersLoading } = useQuery({
    queryKey: ["characters", currentProjectId],
    queryFn: () => fetchCharactersByProject(currentProjectId!),
    enabled: !!currentProjectId,
    staleTime: 0,
  });

  const characters = useMemo(() => charactersData?.items ?? [], [charactersData?.items]);
  const entityTabs = useEntityTabs(
    "characters",
    currentProjectId,
    currentCharacterId,
    characters,
    Boolean(charactersData),
    (id) => {
      if (!id) skipCharacterRestoreProjectIdRef.current = currentProjectId;
      setCurrentCharacter(id);
      setView("editor");
    },
  );
  useEntityPluginTabHost({
    enabled: !isMobile && Boolean(currentProjectId) && entityTabs.isLoaded,
    projectId: currentProjectId,
    entityKind: "character",
    entityTabs,
    resolveEntity: async (entityId) => {
      let matched = characters.find((character) => character.id === entityId);
      if (!matched && currentProjectId) {
        const latest = await queryClient.fetchQuery({
          queryKey: ["characters", currentProjectId],
          queryFn: () => fetchCharactersByProject(currentProjectId),
          staleTime: 0,
        });
        matched = latest.items.find((character) => character.id === entityId);
      }
      return matched ? { id: matched.id, title: matched.name } : null;
    },
  });
  const { data: graphData } = useQuery({
    queryKey: ["character-graph", currentProjectId],
    queryFn: () => fetchCharacterGraph(currentProjectId!),
    enabled: !!currentProjectId,
  });

  useEffect(() => {
    const restoreCharacter = async () => {
      if (
        !entityTabs.isLoaded ||
        entityTabs.hasSaved ||
        !currentProjectId ||
        currentCharacterId ||
        characters.length === 0 ||
        skipCharacterRestoreProjectIdRef.current === currentProjectId
      )
        return;
      const cachedCharacterId = await getPreference(LAST_CHARACTER_KEY);
      const nextCharacterId =
        (cachedCharacterId && characters.some((character) => character.id === cachedCharacterId)
          ? cachedCharacterId
          : null) ?? characters[0].id;
      setCurrentCharacter(nextCharacterId);
    };

    void restoreCharacter();
  }, [
    characters,
    currentCharacterId,
    currentProjectId,
    entityTabs.isLoaded,
    entityTabs.hasSaved,
    setCurrentCharacter,
  ]);

  useEffect(() => {
    if (currentCharacterId) void setPreference(LAST_CHARACTER_KEY, currentCharacterId);
  }, [currentCharacterId]);

  useEffect(() => {
    if (!currentCharacterId || characters.length === 0) return;
    if (!characters.some((character) => character.id === currentCharacterId)) {
      setCurrentCharacter(characters[0]?.id ?? null);
    }
  }, [characters, currentCharacterId, setCurrentCharacter]);

  const { data: selectedCharacter, isLoading: isCharacterLoading } = useQuery({
    queryKey: ["character", currentCharacterId, selectedCharacterLoadVersion],
    queryFn: ({ signal }) => fetchCharacter(currentCharacterId!, signal),
    enabled: !!currentCharacterId,
    staleTime: 0,
    gcTime: 0,
  });

  const upsertCharacterCache = useCallback(
    (updated: CharacterListItem) => {
      queryClient.setQueryData(
        ["characters", updated.projectId],
        (old: CharacterListResponse | undefined) => {
          if (!old) return old;
          const exists = old.items.some((character) => character.id === updated.id);
          const items = exists
            ? old.items.map((character) => (character.id === updated.id ? updated : character))
            : [updated, ...old.items];
          return {
            ...old,
            items: sortCharacters(items),
            total: exists ? old.total : old.total + 1,
          };
        },
      );
    },
    [queryClient],
  );

  const removeCharacterCaches = useCallback(
    async (projectId: string, characterIds: string[]) => {
      const deletedCharacterIds = new Set(characterIds);
      await queryClient.cancelQueries({ queryKey: ["characters", projectId], exact: true });
      await Promise.all(
        characterIds.map((characterId) =>
          queryClient.cancelQueries({ queryKey: ["character", characterId] }),
        ),
      );
      queryClient.setQueryData(
        ["characters", projectId],
        (old: CharacterListResponse | undefined) => {
          if (!old) return old;
          const items = old.items.filter((character) => !deletedCharacterIds.has(character.id));
          if (items.length === old.items.length) return old;
          return {
            ...old,
            items,
            total: old.total - (old.items.length - items.length),
          };
        },
      );
      characterIds.forEach((characterId) => {
        queryClient.removeQueries({ queryKey: ["character", characterId] });
      });
    },
    [queryClient],
  );

  const createMutation = useMutation({
    mutationFn: () =>
      createCharacter(currentProjectId!, {
        name: t("characters.untitledCharacter"),
      }),
    onSuccess: (character) => {
      upsertCharacterCache(toCharacterListItem(character));
      queryClient.setQueryData(
        ["character", character.id, selectedCharacterLoadVersion],
        character,
      );
      queryClient.invalidateQueries({ queryKey: ["characters", currentProjectId] });
      queryClient.invalidateQueries({ queryKey: ["character-graph", currentProjectId] });
      setCurrentCharacter(character.id);
      toast.success(t("characters.created"));
    },
    onSettled: () => {
      isCreatingCharacterRef.current = false;
    },
  });

  const handleCreateCharacter = () => {
    if (isCreatingCharacterRef.current) return;
    isCreatingCharacterRef.current = true;
    createMutation.mutate();
  };

  const updateMutation = useMutation({
    mutationFn: ({
      characterId,
      data,
    }: {
      characterId: string;
      data: Parameters<typeof updateCharacter>[1];
    }) => updateCharacter(characterId, data),
    onSuccess: async (character) => {
      await queryClient.cancelQueries({ queryKey: ["character", character.id] }, { revert: false });
      upsertCharacterCache(toCharacterListItem(character));
      queryClient.setQueriesData({ queryKey: ["character", character.id] }, character);
      queryClient.setQueryData(
        ["character", character.id, selectedCharacterLoadVersion],
        character,
      );
      queryClient.invalidateQueries({ queryKey: ["characters", character.projectId] });
      queryClient.invalidateQueries({ queryKey: ["character-graph", character.projectId] });
      setProfileCharacter(null);
    },
    onError: (error) => {
      const status = (error as { response?: { status?: number } }).response?.status;
      toast.error(status === 409 ? t("characters.nameExists") : t("characters.updateFailed"));
    },
  });

  const favoriteMutation = useMutation({
    mutationFn: ({
      character,
      isFavorited,
    }: {
      character: CharacterListItem;
      isFavorited: boolean;
    }) => updateCharacter(character.id, { isFavorited }),
    onMutate: ({ character, isFavorited }) => {
      upsertCharacterCache({
        ...character,
        isFavorited,
        updatedAt: new Date().toISOString(),
      });
    },
    onSuccess: (character) => {
      upsertCharacterCache(toCharacterListItem(character));
      queryClient.invalidateQueries({ queryKey: ["characters", character.projectId] });
      toast.success(
        character.isFavorited ? t("characters.favorited") : t("characters.unfavorited"),
      );
    },
    onError: (_error, { character }) => {
      upsertCharacterCache(character);
      toast.error(t("characters.favoriteFailed"));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (characterId: string) => deleteCharacter(characterId),
    onSuccess: async (_data, characterId) => {
      if (!currentProjectId) return;
      if (useCharactersStore.getState().currentCharacterId === characterId) {
        skipCharacterRestoreProjectIdRef.current = currentProjectId;
        setCurrentCharacter(null);
      }
      await removeCharacterCaches(currentProjectId, [characterId]);
      queryClient.invalidateQueries({ queryKey: ["characters", currentProjectId] });
      queryClient.invalidateQueries({ queryKey: ["character-graph", currentProjectId] });
      setDeleteCharacterTarget(null);
      toast.success(t("characters.deleted"));
    },
  });

  const batchDeleteMutation = useMutation({
    mutationFn: (characterIds: string[]) => batchDeleteCharacters(currentProjectId!, characterIds),
    onSuccess: async (_deletedCount, characterIds) => {
      if (!currentProjectId) return;
      const currentCharacterId = useCharactersStore.getState().currentCharacterId;
      if (currentCharacterId && characterIds.includes(currentCharacterId)) {
        skipCharacterRestoreProjectIdRef.current = currentProjectId;
        setCurrentCharacter(null);
      }
      await removeCharacterCaches(currentProjectId, characterIds);
      queryClient.invalidateQueries({ queryKey: ["characters", currentProjectId] });
      queryClient.invalidateQueries({ queryKey: ["character-graph", currentProjectId] });
      toast.success(t("characters.deleted"));
    },
  });

  const batchFavoriteMutation = useMutation({
    mutationFn: ({ characterIds, isFavorited }: { characterIds: string[]; isFavorited: boolean }) =>
      batchFavoriteCharacters(currentProjectId!, characterIds, isFavorited),
    onMutate: ({ characterIds, isFavorited }) => {
      characters
        .filter((character) => characterIds.includes(character.id))
        .forEach((character) => {
          upsertCharacterCache({
            ...character,
            isFavorited,
            updatedAt: new Date().toISOString(),
          });
        });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["characters", currentProjectId] });
      toast.success(t("characters.favoriteUpdated"));
    },
    onError: () => {
      queryClient.invalidateQueries({ queryKey: ["characters", currentProjectId] });
      toast.error(t("characters.favoriteFailed"));
    },
  });

  const handleSelectProject = (projectId: string) => {
    setCurrentProject(projectId || null);
  };

  const handleSelectCharacter = (characterId: string) => {
    queryClient.removeQueries({ queryKey: ["character", characterId] });
    setCurrentCharacter(characterId);
    setSelectedCharacterLoadVersion((prev) => prev + 1);
    setView("editor");
    setListOpen(false);
  };

  const handleEditorScrollRequestHandled = useCallback((seq: number) => {
    setEditorScrollRequest((current) => (current?.seq === seq ? null : current));
  }, []);

  const handleJumpToToolTarget = useCallback(
    async (target: ResolvedToolJumpTarget): Promise<boolean> => {
      if (target.kind !== "character") {
        return false;
      }

      const jumpSeq = ++toolJumpSequenceRef.current;
      let matched = characters.find((character) => character.id === target.entityId);
      if (!matched && currentProjectId) {
        const latestCharacters = await queryClient.fetchQuery({
          queryKey: ["characters", currentProjectId],
          queryFn: () => fetchCharactersByProject(currentProjectId),
        });
        if (jumpSeq !== toolJumpSequenceRef.current) return true;
        matched = latestCharacters.items.find((character) => character.id === target.entityId);
      }
      if (!matched) {
        toast.error(t("rightSidebar.loadFailed"));
        return true;
      }
      if (jumpSeq !== toolJumpSequenceRef.current) return true;

      if (currentCharacterId !== matched.id) {
        setCurrentCharacter(matched.id);
      }
      setView("editor");
      setListOpen(false);
      if (target.scrollToLine != null && target.scrollToLine >= 1) {
        editorScrollSequenceRef.current += 1;
        setEditorScrollRequest({
          characterId: matched.id,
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
      characters,
      closeAssistantSidebar,
      currentCharacterId,
      currentProjectId,
      isMobile,
      queryClient,
      setCurrentCharacter,
      setListOpen,
      t,
    ],
  );

  const list = (
    <CharacterList
      characters={characters}
      graph={graphData}
      view={view}
      projectId={currentProjectId ?? ""}
      selectedCharacterId={view === "graph" ? null : currentCharacterId}
      isLoading={isCharactersLoading}
      isCreating={createMutation.isPending}
      projects={projects}
      currentProjectId={currentProjectId ?? ""}
      onSelectProject={handleSelectProject}
      onCreateCharacter={handleCreateCharacter}
      onToggleView={() => setView((previous) => (previous === "editor" ? "graph" : "editor"))}
      onSelectCharacter={handleSelectCharacter}
      onEditProfile={setProfileCharacter}
      onDeleteCharacter={setDeleteCharacterTarget}
      onToggleFavorite={(character, isFavorited) => {
        favoriteMutation.mutate({ character, isFavorited });
      }}
      onBatchDelete={(characterIds) => batchDeleteMutation.mutate(characterIds)}
      onBatchFavorite={(characterIds, isFavorited) => {
        batchFavoriteMutation.mutate({ characterIds, isFavorited });
      }}
    />
  );

  const editorContent = (
    <Flex
      direction="column"
      className="characters-main-view"
    >
      {!isMobile && entityTabs.isLoaded && <EditorTabBar {...entityTabs} />}
      {view === "graph" && currentProjectId ? (
        <>
          <CharacterGraphView
            projectId={currentProjectId}
            isLocked={assistantState.isAgentRunning}
            onSelectCharacter={(id) => {
              handleSelectCharacter(id);
              setView("editor");
            }}
          />
          {!isMobile && <EditorStatusBar />}
        </>
      ) : (
        <Flex
          direction="column"
          className="characters-main-editor"
        >
          <Box className="characters-editor-content">
            {currentCharacterId ? (
              <CharacterEditor
                key={selectedCharacter?.id ?? "empty"}
                character={selectedCharacter ?? null}
                isLoading={shouldShowCharacterEditorLoading(
                  Boolean(selectedCharacter),
                  isCharacterLoading,
                )}
                scrollRequest={
                  selectedCharacter && editorScrollRequest?.characterId === selectedCharacter.id
                    ? { line: editorScrollRequest.line, seq: editorScrollRequest.seq }
                    : null
                }
                onScrollRequestHandled={handleEditorScrollRequestHandled}
                isAgentLocked={Boolean(currentProjectId && assistantState.isAgentRunning)}
                canSave={() => !assistantStateRef.current.isAgentRunning}
                onSave={async (data) => {
                  if (!selectedCharacter) return null;
                  return updateMutation.mutateAsync({ characterId: selectedCharacter.id, data });
                }}
              />
            ) : (
              <EmptyEditorTabs />
            )}
          </Box>
        </Flex>
      )}
    </Flex>
  );

  return (
    <Flex
      {...mobileSidebarSwipeRef}
      className="characters-page mobile-sidebar-swipe-surface"
      direction="column"
    >
      <PageLoadingOverlay
        isLoading={
          isProjectsLoading ||
          Boolean(!currentProjectId && projects.length > 0) ||
          Boolean(
            currentProjectId &&
            (!entityTabs.isLoaded || isCharactersLoading || (!isMobile && !panelLayout.isLoaded)),
          )
        }
      />
      {currentProjectId && !isMobile && panelLayout.isLoaded ? (
        <Group
          orientation="horizontal"
          className="characters-page-body"
          defaultLayout={panelLayout.defaultLayout}
          onLayoutChanged={panelLayout.onLayoutChanged}
        >
          <Panel
            id="characters-list"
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
              <Box className="characters-panel characters-page-list-panel">{list}</Box>
            </EditorSidebarPanelContent>
          </Panel>

          <Separator
            className="resize-handle characters-page-separator"
            disabled={!editorSidebarControls.isLeftOpen}
          />

          <Panel
            id="characters-editor"
            minSize={30}
          >
            <EditorSidebarControlsContext.Provider value={editorSidebarControls}>
              <Box className="characters-panel characters-editor-shell">{editorContent}</Box>
            </EditorSidebarControlsContext.Provider>
          </Panel>

          <RightSidebarPanel id="characters-right">
            <Box className="characters-panel">
              <AssistantSidebarHost
                projectId={currentProjectId}
                onStateChange={setAssistantState}
                onJumpToToolTarget={handleJumpToToolTarget}
                isMobileOverlay={false}
              />
            </Box>
          </RightSidebarPanel>
        </Group>
      ) : currentProjectId && isMobile ? (
        <Box className="characters-page-body characters-page-body--mobile">
          <Box className="characters-panel characters-editor-shell characters-editor-shell--mobile">
            <Flex
              align="center"
              justify="between"
              px="3"
              py="2"
              className="characters-page-mobile-topbar"
            >
              <Flex
                align="center"
                gap="1"
              >
                <MobileAppSidebarTrigger />
                <Tooltip content={t("characters.listTitle")}>
                  <IconButton
                    variant="ghost"
                    color="gray"
                    highContrast
                    size="2"
                    aria-label={t("characters.listTitle")}
                    onClick={() => setListOpen(!isListOpen)}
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

            <Box className="characters-page-content-fill">{editorContent}</Box>

            <motion.div
              initial={false}
              animate={{ opacity: isListOpen ? 1 : 0 }}
              transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
              onClick={() => setListOpen(false)}
              className="characters-page-mobile-sidebar-backdrop"
              style={{ pointerEvents: isListOpen ? "auto" : "none" }}
            />

            <Box
              className="mobile-sidebar-sheet characters-page-mobile-sidebar-sheet"
              data-open={String(isListOpen)}
            >
              {list}
            </Box>
          </Box>
        </Box>
      ) : currentProjectId ? (
        <PanelLayoutLoading />
      ) : (
        <Flex
          className="characters-project-empty"
          align="center"
          justify="center"
          direction="column"
          gap="2"
        >
          <Text
            size="3"
            weight="medium"
          >
            {t("characters.noProject")}
          </Text>
          <Text
            size="2"
            color="gray"
          >
            {t("characters.noProjectHint")}
          </Text>
        </Flex>
      )}

      {isMobile && currentProjectId && (
        <AssistantSidebarHost
          projectId={currentProjectId}
          onStateChange={setAssistantState}
          onJumpToToolTarget={handleJumpToToolTarget}
          isMobileOverlay
        />
      )}

      <CharacterProfileDialog
        character={profileCharacter}
        open={!!profileCharacter}
        isSaving={updateMutation.isPending}
        onOpenChange={(open) => {
          if (!open) setProfileCharacter(null);
        }}
        onSubmit={(data) => {
          if (!profileCharacter) return;
          updateMutation.mutate({ characterId: profileCharacter.id, data });
        }}
      />

      <AlertDialog.Root
        open={!!deleteCharacterTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteCharacterTarget(null);
        }}
      >
        <AlertDialog.Content maxWidth="420px">
          <AlertDialog.Title>{t("characters.deleteCharacter")}</AlertDialog.Title>
          <AlertDialog.Description>
            {t("characters.deleteConfirm", { name: deleteCharacterTarget?.name ?? "" })}
          </AlertDialog.Description>
          <Flex
            justify="end"
            gap="3"
            mt="5"
          >
            <AlertDialog.Cancel>
              <Button
                variant="soft"
                color="gray"
              >
                {t("common.cancel")}
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action>
              <Button
                color="red"
                disabled={deleteMutation.isPending}
                onClick={() => {
                  if (deleteCharacterTarget) deleteMutation.mutate(deleteCharacterTarget.id);
                }}
              >
                {t("common.delete")}
              </Button>
            </AlertDialog.Action>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </Flex>
  );
}
