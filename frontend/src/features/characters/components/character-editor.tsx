import { Box, Flex, Skeleton, Text } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  CollaborationErrorOverlay,
  MarkdownEditor,
  Spinner,
  type EditorScrollRequest,
} from "@/components";
import { toast } from "@/components/toast";
import { fetchSettings } from "@/features/settings/lib/settings-api";
import {
  useDocumentCollaboration,
  type DocumentCollaboration,
} from "@/hooks/use-document-collaboration";
import { useEditorDraft, type EditorDraft } from "@/hooks/use-editor-draft";
import type { Character } from "@/lib/character.types";
import {
  getEditorContentLimit,
  MAX_EDITOR_CONTENT_CHARACTERS,
  MAX_EDITOR_CONTENT_LINES,
} from "@/lib/editor-content-limits";
import { countTokens } from "@/lib/tiktoken-utils";

const COLLAB_CHARACTER_NAME_DRAFT_PREFIX = "openfic-collaboration:title-draft:character:";
const NAME_AUTO_SAVE_DELAY_MS = 1500;

interface CollaborativeNameDraft {
  name: string;
  baseName: string;
}

function readCollaborativeNameDraft(characterId: string): CollaborativeNameDraft | null {
  try {
    const raw = window.localStorage.getItem(`${COLLAB_CHARACTER_NAME_DRAFT_PREFIX}${characterId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CollaborativeNameDraft>;
    if (typeof parsed.name === "string" && typeof parsed.baseName === "string") {
      return { name: parsed.name, baseName: parsed.baseName };
    }
    return null;
  } catch {
    return null;
  }
}

function writeCollaborativeNameDraft(characterId: string, draft: CollaborativeNameDraft): void {
  try {
    window.localStorage.setItem(
      `${COLLAB_CHARACTER_NAME_DRAFT_PREFIX}${characterId}`,
      JSON.stringify(draft),
    );
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function clearCollaborativeNameDraft(characterId: string): void {
  try {
    window.localStorage.removeItem(`${COLLAB_CHARACTER_NAME_DRAFT_PREFIX}${characterId}`);
  } catch {
    // Ignore storage errors.
  }
}

interface CharacterEditorProps {
  character: Character | null;
  isLoading?: boolean;
  isAgentLocked?: boolean;
  canSave: () => boolean;
  onSave: (data: { name: string; description?: string }) => Promise<Character | null>;
  onCloseTab?: () => void;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}

function CharacterEditorSpinner() {
  return (
    <Flex
      align="center"
      justify="center"
      style={{ flex: 1, minHeight: 0, height: "100%" }}
    >
      <Spinner size={18} />
    </Flex>
  );
}

export function CharacterEditor({
  character,
  isLoading = false,
  isAgentLocked = false,
  canSave,
  onSave,
  onCloseTab,
  scrollRequest = null,
  isActive = true,
  onScrollRequestHandled,
}: CharacterEditorProps) {
  const { t } = useTranslation();
  const { data: editorSettings } = useQuery({ queryKey: ["settings"], queryFn: fetchSettings });

  if (isLoading) {
    return (
      <Box className="characters-editor-loading">
        <Flex
          className="characters-editor-loading-content"
          direction="column"
          gap="4"
        >
          <Skeleton
            width="100%"
            height="36px"
          />
          <Skeleton
            width="100%"
            height="36px"
          />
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
    );
  }

  if (!character) {
    return (
      <Flex
        className="characters-editor-empty"
        direction="column"
        align="center"
        justify="center"
      >
        <Text
          size="3"
          weight="medium"
        >
          {t("characters.selectCharacter")}
        </Text>
        <Text
          size="2"
          color="gray"
        >
          {t("characters.selectCharacterHint")}
        </Text>
      </Flex>
    );
  }

  if (!editorSettings) {
    return <CharacterEditorSpinner />;
  }

  if (editorSettings.humanAiCollaboration) {
    return (
      <CollaborativeCharacterEditor
        key={`collaboration:${character.id}`}
        character={character}
        onSave={onSave}
        onCloseTab={onCloseTab}
        scrollRequest={scrollRequest}
        isActive={isActive}
        onScrollRequestHandled={onScrollRequestHandled}
      />
    );
  }

  return (
    <StandardCharacterEditor
      key={character.id}
      character={character}
      isAgentLocked={isAgentLocked}
      canSave={canSave}
      onSave={onSave}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}

function StandardCharacterEditor({
  character,
  isAgentLocked = false,
  canSave,
  onSave,
  scrollRequest = null,
  isActive = true,
  onScrollRequestHandled,
}: {
  character: Character;
  isAgentLocked?: boolean;
  canSave: () => boolean;
  onSave: (data: { name: string; description?: string }) => Promise<Character | null>;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}) {
  const { t } = useTranslation();
  const editorRef = useRef<Editor | null>(null);
  const rejectedContentRef = useRef<string | null>(null);

  const showContentLimitToast = useCallback(
    (content: string) => {
      if (rejectedContentRef.current === content) return;
      rejectedContentRef.current = content;
      const { lineCount, characterCount } = getEditorContentLimit(content);
      toast.error(
        t("common.editorContentTooLarge", {
          lineCount,
          characterCount,
          maxLines: MAX_EDITOR_CONTENT_LINES,
          maxCharacters: MAX_EDITOR_CONTENT_CHARACTERS,
        }),
      );
    },
    [t],
  );

  const saveDraft = useCallback(
    async ({ title, content }: EditorDraft): Promise<EditorDraft | null> => {
      if (!title.trim()) return null;
      if (!getEditorContentLimit(content).isWithinLimit) {
        showContentLimitToast(content);
        return null;
      }
      rejectedContentRef.current = null;
      const updated = await onSave({ name: title.trim(), description: content });
      return updated ? { title: updated.name, content: updated.description } : null;
    },
    [onSave, showContentLimitToast],
  );
  const {
    title: name,
    content: description,
    hasChanges,
    isSaving,
    isSaveBlocked,
    handleTitleChange,
    handleContentChange,
    handleSave,
  } = useEditorDraft({
    key: `character:${character.id}`,
    value: { title: character.name, content: character.description },
    isLocked: isAgentLocked,
    canSave,
    onSave: saveDraft,
  });
  const deferredDescription = useDeferredValue(description);
  const tokenCount = useMemo(() => countTokens(deferredDescription), [deferredDescription]);

  return (
    <MarkdownEditor
      scope="character"
      selectionSource={{ kind: "character", id: character.id, projectId: character.projectId }}
      title={name}
      onTitleChange={handleTitleChange}
      content={description}
      onContentChange={handleContentChange}
      onSave={handleSave}
      isSaving={isSaving}
      isSaveBlocked={isSaveBlocked}
      hasChanges={hasChanges}
      placeholder={t("characters.descriptionPlaceholder")}
      titlePlaceholder={t("characters.namePlaceholder")}
      wordCount={tokenCount}
      wordCountLabel={t("characters.tokenCount")}
      editorRef={editorRef}
      isLocked={isAgentLocked}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}

function CollaborativeCharacterEditor({
  character,
  onSave,
  onCloseTab,
  scrollRequest,
  isActive,
  onScrollRequestHandled,
}: {
  character: Character;
  onSave: (data: { name: string; description?: string }) => Promise<Character | null>;
  onCloseTab?: () => void;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}) {
  const { t } = useTranslation();
  const collaboration = useDocumentCollaboration("character", character.id);
  const { document } = collaboration;

  if (!document) {
    if (collaboration.status !== "offline") return <CharacterEditorSpinner />;
    return (
      <Box className="chapter-editor-shell">
        <CollaborationErrorOverlay
          message={collaboration.error ?? t("writing.collaborationUnavailable")}
          onReconnect={collaboration.reconnect}
          onCloseTab={onCloseTab}
        />
      </Box>
    );
  }

  return (
    <CollaborativeCharacterEditorContent
      character={character}
      onSave={onSave}
      onCloseTab={onCloseTab}
      collaboration={{ ...collaboration, document }}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}

function CollaborativeCharacterEditorContent({
  character,
  onSave,
  onCloseTab,
  collaboration,
  scrollRequest = null,
  isActive = true,
  onScrollRequestHandled,
}: {
  character: Character;
  onSave: (data: { name: string; description?: string }) => Promise<Character | null>;
  onCloseTab?: () => void;
  collaboration: DocumentCollaboration;
  scrollRequest?: EditorScrollRequest | null;
  isActive?: boolean;
  onScrollRequestHandled?: (seq: number) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const editorRef = useRef<Editor | null>(null);
  const rejectedContentRef = useRef<string | null>(null);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const hasCollaborationError = Boolean(collaboration.error);
  const isCollaborationReadOnly = Boolean(collaboration.isReadOnly);

  const initialName = useMemo(() => {
    const recovered = readCollaborativeNameDraft(character.id);
    if (!recovered) return character.name;
    if (recovered.baseName === character.name && recovered.name !== character.name) {
      return recovered.name;
    }
    clearCollaborativeNameDraft(character.id);
    return character.name;
  }, [character.id, character.name]);

  const [name, setName] = useState(initialName);
  const nameRef = useRef(initialName);
  const lastSavedNameRef = useRef(character.name);
  const [hasNameChanges, setHasNameChanges] = useState(
    initialName.trim() !== character.name.trim(),
  );
  const hasNameChangesRef = useRef(initialName.trim() !== character.name.trim());
  const [isSaving, setIsSaving] = useState(false);
  const [isSaveBlocked, setIsSaveBlocked] = useState(false);
  const savingNameRef = useRef(false);

  const [liveDescription, setLiveDescription] = useState(() =>
    collaboration.document.getText("markdown").toString(),
  );
  const deferredLiveDescription = useDeferredValue(liveDescription);
  const tokenCount = useMemo(() => countTokens(deferredLiveDescription), [deferredLiveDescription]);

  const showContentLimitToast = useCallback(
    (content: string) => {
      if (rejectedContentRef.current === content) return;
      rejectedContentRef.current = content;
      const { lineCount, characterCount } = getEditorContentLimit(content);
      toast.error(
        t("common.editorContentTooLarge", {
          lineCount,
          characterCount,
          maxLines: MAX_EDITOR_CONTENT_LINES,
          maxCharacters: MAX_EDITOR_CONTENT_CHARACTERS,
        }),
      );
    },
    [t],
  );

  const handleSave = useCallback(async () => {
    if (hasCollaborationError || isCollaborationReadOnly) return;
    collaboration.flush();
    const newName = nameRef.current.trim();
    if (!newName || newName === lastSavedNameRef.current.trim() || savingNameRef.current) return;

    savingNameRef.current = true;
    setIsSaving(true);
    setIsSaveBlocked(false);
    try {
      const updated = await onSaveRef.current({ name: newName });
      if (!updated) {
        setIsSaveBlocked(true);
        return;
      }
      lastSavedNameRef.current = updated.name;
      if (nameRef.current.trim() === updated.name.trim()) {
        clearCollaborativeNameDraft(character.id);
      } else {
        writeCollaborativeNameDraft(character.id, {
          name: nameRef.current,
          baseName: updated.name,
        });
      }
      const dirty = nameRef.current.trim() !== lastSavedNameRef.current.trim();
      hasNameChangesRef.current = dirty;
      setHasNameChanges(dirty);
    } catch {
      setIsSaveBlocked(true);
    } finally {
      savingNameRef.current = false;
      setIsSaving(false);
    }
  }, [character.id, collaboration, hasCollaborationError, isCollaborationReadOnly]);

  const handleTitleChange = useCallback(
    (nextName: string) => {
      if (hasCollaborationError || isCollaborationReadOnly) return;
      setName(nextName);
      nameRef.current = nextName;
      setIsSaveBlocked(false);
      const dirty = nextName.trim() !== lastSavedNameRef.current.trim();
      hasNameChangesRef.current = dirty;
      setHasNameChanges(dirty);
      if (dirty) {
        writeCollaborativeNameDraft(character.id, {
          name: nextName,
          baseName: lastSavedNameRef.current,
        });
      } else {
        clearCollaborativeNameDraft(character.id);
      }
    },
    [character.id, hasCollaborationError, isCollaborationReadOnly],
  );

  const handleContentChange = useCallback((markdown: string) => {
    rejectedContentRef.current = null;
    setLiveDescription(markdown);
  }, []);

  useEffect(() => {
    if (hasNameChangesRef.current || character.name === lastSavedNameRef.current) return;
    lastSavedNameRef.current = character.name;
    nameRef.current = character.name;
    setName(character.name);
  }, [character.name]);

  useEffect(() => {
    if (
      !hasNameChanges ||
      isSaving ||
      isSaveBlocked ||
      hasCollaborationError ||
      isCollaborationReadOnly
    ) {
      return;
    }
    const timer = setTimeout(() => {
      void handleSave();
    }, NAME_AUTO_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [
    handleSave,
    hasCollaborationError,
    hasNameChanges,
    isCollaborationReadOnly,
    isSaveBlocked,
    isSaving,
  ]);

  useEffect(() => {
    return () => {
      const nextName = nameRef.current.trim();
      const baseName = lastSavedNameRef.current;
      if (!nextName || nextName === baseName.trim() || savingNameRef.current) return;
      writeCollaborativeNameDraft(character.id, { name: nameRef.current, baseName });
      void onSaveRef
        .current({ name: nextName })
        .then((updated) => {
          if (!updated) return;
          const latest = readCollaborativeNameDraft(character.id);
          if (latest && latest.name.trim() === updated.name.trim()) {
            clearCollaborativeNameDraft(character.id);
          }
        })
        .catch(() => {
          // Keep draft for recovery when reopened.
        });
    };
  }, [character.id]);

  const collaborationSyncVersion = collaboration.syncVersion;
  const lastInvalidatedSyncVersionRef = useRef(collaborationSyncVersion);
  const pendingInvalidationRef = useRef(false);

  const invalidateSyncedCharacter = useCallback(() => {
    if (!pendingInvalidationRef.current) return;
    pendingInvalidationRef.current = false;
    void queryClient.invalidateQueries({ queryKey: ["characters", character.projectId] });
    void queryClient.invalidateQueries({ queryKey: ["character", character.id] });
  }, [character.id, character.projectId, queryClient]);

  useEffect(() => {
    if (collaborationSyncVersion === lastInvalidatedSyncVersionRef.current) return;
    lastInvalidatedSyncVersionRef.current = collaborationSyncVersion;
    pendingInvalidationRef.current = true;
    const timer = setTimeout(invalidateSyncedCharacter, 1500);
    return () => clearTimeout(timer);
  }, [collaborationSyncVersion, invalidateSyncedCharacter]);

  useEffect(() => {
    return invalidateSyncedCharacter;
  }, [invalidateSyncedCharacter]);

  return (
    <MarkdownEditor
      scope="character"
      selectionSource={{ kind: "character", id: character.id, projectId: character.projectId }}
      title={name}
      onTitleChange={handleTitleChange}
      content={liveDescription}
      onContentChange={handleContentChange}
      onSave={handleSave}
      isSaving={isSaving}
      isSaveBlocked={isSaveBlocked}
      hasChanges={hasNameChanges}
      collaboration={collaboration}
      onCloseTab={onCloseTab}
      onContentLimitExceeded={showContentLimitToast}
      placeholder={t("characters.descriptionPlaceholder")}
      titlePlaceholder={t("characters.namePlaceholder")}
      wordCount={tokenCount}
      wordCountLabel={t("characters.tokenCount")}
      editorRef={editorRef}
      isLocked={false}
      scrollRequest={scrollRequest}
      isActive={isActive}
      onScrollRequestHandled={onScrollRequestHandled}
    />
  );
}
