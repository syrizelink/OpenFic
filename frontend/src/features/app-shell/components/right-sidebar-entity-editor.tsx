import { Button, Flex, Text } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

import { Spinner, toast, type EditorScrollRequest } from "@/components";
import { CharacterEditor } from "@/features/characters/components/character-editor";
import { EntryEditor } from "@/features/world-info/components/entry-editor";
import { ChapterEditor } from "@/features/writing/components/chapter-editor";
import { NoteEditor } from "@/features/writing/components/note-editor";
import {
  fetchCharacter,
  fetchWorldInfoEntries,
  fetchWorldInfoEntry,
  updateCharacter,
} from "@/lib/api-client";

export type SidebarEntityKind = "chapter" | "note" | "character" | "world_info_entry";

interface SidebarEntityEditorProps {
  kind: SidebarEntityKind;
  entityId: string;
  projectId: string;
  isAgentLocked: boolean;
  isActive: boolean;
  scrollRequest?: EditorScrollRequest | null;
  onScrollRequestHandled?: (seq: number) => void;
  onCloseTab: () => void;
  onTitleChange: (title: string) => void;
  onAddToConversation: (markup: string) => void;
}

export function SidebarEntityEditor(props: SidebarEntityEditorProps) {
  if (props.kind === "chapter") {
    return (
      <ChapterEditor
        chapterId={props.entityId}
        onCloseTab={props.onCloseTab}
        isAgentLocked={props.isAgentLocked}
        isActive={props.isActive}
        scrollRequest={props.scrollRequest}
        onScrollRequestHandled={props.onScrollRequestHandled}
        onChapterUpdate={(chapter) => props.onTitleChange(chapter.title)}
        onAddToConversation={props.onAddToConversation}
      />
    );
  }
  if (props.kind === "note") {
    return (
      <NoteEditor
        noteId={props.entityId}
        projectId={props.projectId}
        onCloseTab={props.onCloseTab}
        isAgentLocked={props.isAgentLocked}
        isActive={props.isActive}
        scrollRequest={props.scrollRequest}
        onScrollRequestHandled={props.onScrollRequestHandled}
        onNoteUpdate={(note) => props.onTitleChange(note.title)}
        onAddToConversation={props.onAddToConversation}
      />
    );
  }
  if (props.kind === "character") return <SidebarCharacterEditor {...props} />;
  return <SidebarWorldInfoEditor {...props} />;
}

function SidebarCharacterEditor({
  entityId,
  isAgentLocked,
  isActive,
  scrollRequest,
  onScrollRequestHandled,
  onCloseTab,
  onTitleChange,
}: SidebarEntityEditorProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const lockRef = useRef(isAgentLocked);
  lockRef.current = isAgentLocked;
  const query = useQuery({
    queryKey: ["character", entityId, "right-sidebar"],
    queryFn: ({ signal }) => fetchCharacter(entityId, signal),
  });
  const name = query.data?.name;
  useEffect(() => {
    if (name) onTitleChange(name);
  }, [name, onTitleChange]);

  if (query.isPending) return <SidebarEditorLoading />;
  if (query.isError) return <SidebarEditorError onRetry={() => void query.refetch()} />;
  return (
    <CharacterEditor
      key={entityId}
      character={query.data}
      isAgentLocked={isAgentLocked}
      isActive={isActive}
      scrollRequest={scrollRequest}
      onScrollRequestHandled={onScrollRequestHandled}
      canSave={() => !lockRef.current}
      onCloseTab={onCloseTab}
      onSave={async (data) => {
        try {
          const updated = await updateCharacter(entityId, data);
          await queryClient.cancelQueries({ queryKey: ["character", entityId] }, { revert: false });
          queryClient.setQueriesData({ queryKey: ["character", entityId] }, updated);
          void queryClient.invalidateQueries({ queryKey: ["characters", updated.projectId] });
          void queryClient.invalidateQueries({ queryKey: ["character-graph", updated.projectId] });
          return updated;
        } catch (error) {
          const status = (error as { response?: { status?: number } }).response?.status;
          toast.error(status === 409 ? t("characters.nameExists") : t("characters.updateFailed"));
          throw error;
        }
      }}
    />
  );
}

function SidebarWorldInfoEditor({
  entityId,
  projectId,
  isAgentLocked,
  isActive,
  scrollRequest,
  onScrollRequestHandled,
  onCloseTab,
  onTitleChange,
}: SidebarEntityEditorProps) {
  const lockRef = useRef(isAgentLocked);
  lockRef.current = isAgentLocked;
  const query = useQuery({
    queryKey: ["world-info-entry-detail", entityId],
    queryFn: ({ signal }) => fetchWorldInfoEntry(entityId, signal),
  });
  const worldInfoId = query.data?.worldInfoId;
  const entriesQuery = useQuery({
    queryKey: ["world-info-entries", worldInfoId],
    queryFn: () => fetchWorldInfoEntries(worldInfoId!),
    enabled: Boolean(worldInfoId),
  });
  const name = query.data?.name;
  useEffect(() => {
    if (name) onTitleChange(name);
  }, [name, onTitleChange]);

  if (query.isError || entriesQuery.isError) {
    return (
      <SidebarEditorError
        onRetry={() => {
          void query.refetch();
          void entriesQuery.refetch();
        }}
      />
    );
  }
  if (query.isPending || entriesQuery.isPending) return <SidebarEditorLoading />;
  return (
    <EntryEditor
      key={entityId}
      entry={query.data}
      worldInfoId={query.data.worldInfoId}
      projectId={projectId}
      entries={entriesQuery.data.items}
      isAgentLocked={isAgentLocked}
      isActive={isActive}
      scrollRequest={scrollRequest}
      onScrollRequestHandled={onScrollRequestHandled}
      canSave={() => !lockRef.current}
      onCloseTab={onCloseTab}
    />
  );
}

function SidebarEditorLoading() {
  return (
    <Flex
      className="right-sidebar-placeholder"
      align="center"
      justify="center"
    >
      <Spinner />
    </Flex>
  );
}

function SidebarEditorError({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <Flex
      className="right-sidebar-placeholder"
      direction="column"
      align="center"
      justify="center"
      gap="3"
    >
      <Text
        size="2"
        color="gray"
      >
        {t("rightSidebar.loadFailed")}
      </Text>
      <Button
        variant="soft"
        onClick={onRetry}
      >
        {t("common.retry")}
      </Button>
    </Flex>
  );
}
