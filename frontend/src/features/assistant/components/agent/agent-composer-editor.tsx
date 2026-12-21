import { useQuery } from "@tanstack/react-query";
import type { JSONContent } from "@tiptap/core";
import Placeholder from "@tiptap/extension-placeholder";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useAppShell } from "@/features/app-shell/components/app-shell-context";
import {
  buildSkillCommandTag,
  findActiveCommandQuery,
} from "@/features/assistant/lib/command-text";
import type { AssistantMentionCandidate } from "@/features/assistant/lib/mention-text";
import {
  buildCharacterMentionTag,
  buildChapterMentionTag,
  buildNoteCategoryMentionTag,
  buildNoteMentionTag,
  buildVolumeMentionTag,
  buildWorldInfoEntryMentionTag,
  findActiveMentionQuery,
  getMentionDisplayLabel,
  mentionTextToHtml,
  parseAssistantMarkup,
} from "@/features/assistant/lib/mention-text";
import { registerSelectionRangeProvider } from "@/features/plugins/selection";
import { fetchQuickPrompts, searchCommands, searchMentionCandidates } from "@/lib/api-client";
import type { AssistantCommandCandidate } from "@/lib/command.types";
import {
  computeProseMirrorTextSelectionRange,
  resolveEditorPositionsFromDomRange,
} from "@/lib/editor-selection-range";

import type { AgentInputHistoryDirection } from "../../lib/agent-input-history-state";
import { CommandNode } from "./extensions/command-node";
import type { AssistantCommandNodeAttributes } from "./extensions/command-node";
import { MentionNode } from "./extensions/mention-node";
import type { AssistantMentionNodeAttributes } from "./extensions/mention-node";

export type AgentComposerSuggestionStatus = "idle" | "loading" | "empty" | "ready";
export type AgentComposerSuggestionMode = "mention" | "command";
interface QuickPromptCandidate {
  kind: "quick_prompt";
  id: string;
  name: string;
  content: string;
}
export type AgentComposerSuggestionItem =
  | AssistantMentionCandidate
  | AssistantCommandCandidate
  | QuickPromptCandidate;

const EMPTY_SUGGESTION_ITEMS: AgentComposerSuggestionItem[] = [];

export interface AgentComposerSuggestionState {
  mode: AgentComposerSuggestionMode;
  items: AgentComposerSuggestionItem[];
  selectedIndex: number;
  status: AgentComposerSuggestionStatus;
  onClose: () => void;
  onSelect: (item: AgentComposerSuggestionItem, index: number) => void;
  onSelectedIndexChange: (index: number) => void;
}

export interface AgentComposerActions {
  insertCandidate: (candidate: AgentComposerSuggestionItem) => void;
  insertTrigger: (trigger: "/" | "@") => void;
  insertMarkup: (markup: string, position?: "end" | "last-caret") => boolean;
}

interface AgentComposerEditorProps {
  projectId: string;
  sessionKey?: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  onOpenMentionChapter?: (chapterId: string, chapterTitle: string) => void;
  onMentionSuggestionsChange?: (state: AgentComposerSuggestionState | null) => void;
  onComposerActionsChange?: (actions: AgentComposerActions | null) => void;
  onPasteFiles?: (dataTransfer: DataTransfer) => void;
  onDropFiles?: (dataTransfer: DataTransfer) => void;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onHistoryNavigate?: (direction: AgentInputHistoryDirection) => boolean;
}

interface MentionQueryState {
  mode: AgentComposerSuggestionMode;
  query: string;
  replaceFrom: number;
  visible: boolean;
}

function createClosedMentionQueryState(): MentionQueryState {
  return {
    mode: "mention",
    query: "",
    replaceFrom: -1,
    visible: false,
  };
}

function hasFiles(dataTransfer: DataTransfer): boolean {
  return (
    dataTransfer.files.length > 0 ||
    Array.from(dataTransfer.items).some((item) => item.kind === "file")
  );
}

function docToCanonicalText(doc: ProseMirrorNode): string {
  const paragraphs: string[] = [];

  doc.forEach((node) => {
    let current = "";
    node.forEach((child) => {
      if (child.isText) {
        current += child.text ?? "";
        return;
      }
      if (child.type.name === "assistantMention") {
        current += String(child.attrs.mentionRaw ?? "");
        return;
      }
      if (child.type.name === "assistantCommand") {
        current += String(child.attrs.commandRaw ?? "");
      }
    });
    paragraphs.push(current);
  });

  return paragraphs.join("\n");
}

function createMentionNodeAttrs(
  candidate: AssistantMentionCandidate,
): AssistantMentionNodeAttributes {
  const mentionRaw =
    candidate.kind === "volume"
      ? buildVolumeMentionTag({
          volumeId: candidate.id,
          label: candidate.label,
        })
      : candidate.kind === "character"
        ? buildCharacterMentionTag({
            characterId: candidate.id,
            label: candidate.label,
          })
        : candidate.kind === "note"
          ? buildNoteMentionTag({
              noteId: candidate.id,
              label: candidate.label,
            })
          : candidate.kind === "world_info_entry"
            ? buildWorldInfoEntryMentionTag({
                worldInfoEntryId: candidate.id,
                label: candidate.label,
              })
            : candidate.kind === "note_category"
              ? buildNoteCategoryMentionTag({
                  categoryId: candidate.id,
                  label: candidate.label,
                })
              : buildChapterMentionTag({
                  chapterId: candidate.id,
                  label: candidate.label,
                });

  return {
    mentionKind: candidate.kind,
    mentionLabel: candidate.label,
    mentionRaw,
    mentionBody: "",
    volumeId: candidate.kind === "volume" ? candidate.id : "",
    chapterId: candidate.kind === "chapter" ? candidate.id : "",
    noteId: candidate.kind === "note" ? candidate.id : "",
    noteCategoryId: candidate.kind === "note_category" ? candidate.id : "",
    worldInfoEntryId: candidate.kind === "world_info_entry" ? candidate.id : "",
    characterId: candidate.kind === "character" ? candidate.id : "",
    lineStart: "",
    lineEnd: "",
  };
}

function createCommandNodeAttrs(
  candidate: AssistantCommandCandidate,
): AssistantCommandNodeAttributes {
  const commandRaw = buildSkillCommandTag(candidate.id, candidate.name);
  return {
    commandKind: candidate.kind,
    commandLabel: candidate.name,
    commandRaw,
    commandId: candidate.id,
    commandName: candidate.name,
  };
}

function markupToInlineNodes(markup: string): JSONContent[] {
  const segments = parseAssistantMarkup(markup);
  const nodes: JSONContent[] = [];

  for (const segment of segments) {
    if (typeof segment === "string") {
      if (segment) nodes.push({ type: "text", text: segment });
      continue;
    }
    if (segment.markup === "command") {
      nodes.push({
        type: "assistantCommand",
        attrs: {
          commandKind: segment.kind,
          commandLabel: segment.attrs.name ?? segment.kind,
          commandRaw: segment.raw,
          commandId: segment.attrs.id ?? "",
          commandName: segment.attrs.name ?? "",
        },
      });
      continue;
    }
    nodes.push({
      type: "assistantMention",
      attrs: {
        mentionKind: segment.kind,
        mentionLabel: getMentionDisplayLabel(segment),
        mentionRaw: segment.raw,
        mentionBody: segment.body,
        volumeId: segment.attrs.volume_id ?? "",
        chapterId: segment.attrs.chapter_id ?? "",
        noteId: segment.attrs.note_id ?? "",
        noteCategoryId: segment.attrs.note_category_id ?? "",
        worldInfoEntryId: segment.attrs.world_info_entry_id ?? "",
        characterId: segment.attrs.character_id ?? "",
        lineStart: segment.attrs.line_start ?? "",
        lineEnd: segment.attrs.line_end ?? "",
      },
    });
  }

  return nodes;
}

export const AgentComposerEditor = memo(function AgentComposerEditor({
  projectId,
  sessionKey = "draft",
  value,
  placeholder,
  disabled,
  onOpenMentionChapter,
  onMentionSuggestionsChange,
  onComposerActionsChange,
  onPasteFiles,
  onDropFiles,
  onChange,
  onSubmit,
  onHistoryNavigate,
}: AgentComposerEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const isApplyingExternalValueRef = useRef(false);
  const lastDocRef = useRef<ProseMirrorNode | null>(null);
  const lastEditorValueRef = useRef(value);
  const valueRef = useRef(value);
  valueRef.current = value;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const caretBySessionRef = useRef(new Map<string, { from: number; to: number; value: string }>());
  const getCanonicalText = useCallback((doc: ProseMirrorNode) => {
    if (lastDocRef.current === doc) return lastEditorValueRef.current;
    const text = docToCanonicalText(doc);
    lastDocRef.current = doc;
    lastEditorValueRef.current = text;
    return text;
  }, []);
  const recordCaret = useCallback(
    (instance: Editor, canonicalValue?: string) => {
      const valueText = canonicalValue ?? getCanonicalText(instance.state.doc);
      caretBySessionRef.current.set(sessionKeyRef.current, {
        from: instance.state.selection.from,
        to: instance.state.selection.to,
        value: valueText,
      });
    },
    [getCanonicalText],
  );
  const [initialContent] = useState(() => mentionTextToHtml(value));
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [mentionQuery, setMentionQuery] = useState<MentionQueryState>(
    createClosedMentionQueryState,
  );
  const { isMobile } = useAppShell();

  const normalizedQuery = mentionQuery.query.trim();
  const shouldSearchSuggestionItems =
    mentionQuery.visible &&
    projectId.trim().length > 0 &&
    (mentionQuery.mode === "command" || normalizedQuery.length > 0);
  const { data: remoteSuggestionItems, isFetching: isSearchingSuggestionItems } = useQuery<
    AgentComposerSuggestionItem[]
  >({
    queryKey: ["assistant-composer-candidates", projectId, mentionQuery.mode, normalizedQuery],
    queryFn: async ({ signal }): Promise<AgentComposerSuggestionItem[]> => {
      if (mentionQuery.mode !== "command")
        return searchMentionCandidates(projectId, normalizedQuery, 20, undefined, signal);
      const [skills, prompts] = await Promise.all([
        searchCommands(projectId, normalizedQuery, 20, "skill", signal),
        fetchQuickPrompts(projectId),
      ]);
      const query = normalizedQuery.toLocaleLowerCase();
      return [
        ...skills,
        ...prompts
          .filter((prompt) => prompt.command.toLocaleLowerCase().includes(query))
          .map(
            (prompt): QuickPromptCandidate => ({
              kind: "quick_prompt",
              id: prompt.id,
              name: prompt.command,
              content: prompt.content,
            }),
          ),
      ];
    },
    enabled: shouldSearchSuggestionItems,
    staleTime: 0,
  });
  const suggestionItems = shouldSearchSuggestionItems
    ? (remoteSuggestionItems ?? EMPTY_SUGGESTION_ITEMS)
    : EMPTY_SUGGESTION_ITEMS;
  const suggestionStatus: AgentComposerSuggestionStatus | null = !mentionQuery.visible
    ? null
    : isSearchingSuggestionItems
      ? "loading"
      : suggestionItems.length > 0
        ? "ready"
        : normalizedQuery.length === 0 && mentionQuery.mode === "mention"
          ? "idle"
          : "empty";
  const effectiveSelectedIndex =
    suggestionStatus === "ready" && suggestionItems.length > 0
      ? Math.min(selectedIndex, suggestionItems.length - 1)
      : 0;

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: false,
        bold: false,
        italic: false,
        strike: false,
        code: false,
        codeBlock: false,
        blockquote: false,
        horizontalRule: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
        hardBreak: false,
      }),
      Placeholder.configure({
        placeholder,
        showOnlyWhenEditable: false,
      }),
      MentionNode.configure({
        onOpenMentionChapter,
      }),
      CommandNode,
    ],
    [onOpenMentionChapter, placeholder],
  );

  const editor = useEditor({
    extensions,
    content: initialContent,
    editable: !disabled,
    editorProps: {
      attributes: {
        class: "agent-composer-prosemirror",
      },
    },
    onCreate: ({ editor: instance }) => {
      const next = docToCanonicalText(instance.state.doc);
      if (next !== value) {
        isApplyingExternalValueRef.current = true;
        instance.commands.setContent(mentionTextToHtml(value), { emitUpdate: false });
        isApplyingExternalValueRef.current = false;
      }
      lastEditorValueRef.current = value;
    },
    onUpdate: ({ editor: instance }) => {
      if (isApplyingExternalValueRef.current) return;
      const nextValue = getCanonicalText(instance.state.doc);
      if (instance.isFocused) {
        recordCaret(instance, nextValue);
      }
      onChange(nextValue);
      updateMentionQuery(instance);
    },
    onFocus: ({ editor: instance }) => {
      recordCaret(instance);
    },
    onBlur: ({ editor: instance }) => {
      recordCaret(instance);
    },
    onSelectionUpdate: ({ editor: instance }) => {
      if (!isApplyingExternalValueRef.current && instance.isFocused) {
        recordCaret(instance);
      }
      updateMentionQuery(instance);
    },
  });

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      if (suggestionStatus !== "ready" || suggestionItems.length === 0) {
        setSelectedIndex(0);
        return;
      }
      setSelectedIndex((current) => Math.min(current, suggestionItems.length - 1));
    });
    return () => {
      cancelled = true;
    };
  }, [suggestionItems.length, suggestionStatus]);

  const updateMentionQuery = useCallback(
    (instance: Editor) => {
      if (disabled) {
        setMentionQuery((current) => (current.visible ? createClosedMentionQueryState() : current));
        return;
      }

      const selection = instance.state.selection;
      if (!selection.empty) {
        setMentionQuery((current) => (current.visible ? createClosedMentionQueryState() : current));
        return;
      }

      const { from, $from } = selection;
      const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
      const activeCommandQuery = findActiveCommandQuery(textBefore);
      const activeMentionQuery = findActiveMentionQuery(textBefore);
      const activeQuery = activeCommandQuery ?? activeMentionQuery;
      if (!activeQuery) {
        setMentionQuery((current) => (current.visible ? createClosedMentionQueryState() : current));
        return;
      }

      const nextMode: AgentComposerSuggestionMode = activeCommandQuery ? "command" : "mention";
      const nextQuery = activeQuery.query;
      const nextReplaceFrom = from - activeQuery.replaceLength;
      setMentionQuery((current) =>
        current.visible &&
        current.mode === nextMode &&
        current.query === nextQuery &&
        current.replaceFrom === nextReplaceFrom
          ? current
          : {
              mode: nextMode,
              query: nextQuery,
              replaceFrom: nextReplaceFrom,
              visible: true,
            },
      );
    },
    [disabled],
  );

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  useEffect(() => {
    if (!editor) return;
    if (lastEditorValueRef.current === value) return;
    const savedCaret = caretBySessionRef.current.get(sessionKey);
    if (!value || (savedCaret && savedCaret.value !== value)) {
      caretBySessionRef.current.delete(sessionKey);
    }
    isApplyingExternalValueRef.current = true;
    editor.commands.setContent(mentionTextToHtml(value), { emitUpdate: false });
    isApplyingExternalValueRef.current = false;
    lastDocRef.current = editor.state.doc;
    lastEditorValueRef.current = value;
    updateMentionQuery(editor);
  }, [editor, sessionKey, updateMentionQuery, value]);

  useEffect(() => {
    if (!editor) return;
    if (!value.trim() || editor.isFocused) return;
    const parsedSegments = parseAssistantMarkup(value);
    const hasOnlyMentions =
      parsedSegments.length > 0 &&
      parsedSegments.every((segment) => typeof segment !== "string" || !segment.trim());
    if (hasOnlyMentions && !value.includes("\n")) {
      editor.commands.focus("end");
    }
  }, [editor, value]);

  const closeSuggestions = useCallback(() => {
    setMentionQuery(createClosedMentionQueryState());
    setSelectedIndex(0);
  }, []);

  const insertCandidate = useCallback(
    (candidate: AgentComposerSuggestionItem) => {
      if (!editor) return;
      const chain = editor.chain().focus();
      if (candidate.kind === "quick_prompt") {
        chain
          .command(({ tr }) => {
            tr.insertText(candidate.content);
            return true;
          })
          .run();
        closeSuggestions();
        return;
      } else if (candidate.kind === "skill") {
        chain.insertAssistantCommand(createCommandNodeAttrs(candidate));
      } else {
        chain.insertAssistantMention(createMentionNodeAttrs(candidate));
      }
      chain.insertContent(" ").run();
      closeSuggestions();
    },
    [closeSuggestions, editor],
  );

  const insertTrigger = useCallback(
    (trigger: "/" | "@") => {
      editor?.chain().focus().insertContent(trigger).run();
    },
    [editor],
  );

  const insertMarkup = useCallback(
    (markup: string, position: "end" | "last-caret" = "end"): boolean => {
      if (!editor || editor.isDestroyed || disabled || position !== "last-caret") {
        return false;
      }
      const savedCaret = caretBySessionRef.current.get(sessionKeyRef.current);
      const currentValue = docToCanonicalText(editor.state.doc);
      if (!savedCaret || savedCaret.value !== currentValue || valueRef.current !== currentValue) {
        return false;
      }

      const nodes = markupToInlineNodes(markup);
      if (nodes.length === 0) return false;

      const maxPos = editor.state.doc.content.size;
      const resolvedFrom = TextSelection.near(
        editor.state.doc.resolve(Math.max(0, Math.min(savedCaret.from, maxPos))),
      ).from;
      const resolvedTo = TextSelection.near(
        editor.state.doc.resolve(Math.max(0, Math.min(savedCaret.to, maxPos))),
      ).to;
      const safeFrom = Math.min(resolvedFrom, resolvedTo);
      const safeTo = Math.max(resolvedFrom, resolvedTo);

      const inserted = editor
        .chain()
        .setTextSelection({ from: safeFrom, to: safeTo })
        .insertContent(nodes)
        .run();
      if (!inserted) return false;

      recordCaret(editor);
      return true;
    },
    [disabled, editor, recordCaret],
  );

  const handleSelectSuggestion = useCallback(
    (candidate: AgentComposerSuggestionItem, index: number) => {
      if (!editor || mentionQuery.replaceFrom < 0) return;
      const currentSelectionTo = editor.state.selection.from;
      setSelectedIndex(index);
      const chain = editor
        .chain()
        .focus()
        .deleteRange({ from: mentionQuery.replaceFrom, to: currentSelectionTo });
      if (candidate.kind === "quick_prompt") {
        chain
          .command(({ tr }) => {
            tr.insertText(candidate.content);
            return true;
          })
          .run();
        closeSuggestions();
        return;
      } else if (candidate.kind === "skill") {
        chain.insertAssistantCommand(createCommandNodeAttrs(candidate));
      } else {
        chain.insertAssistantMention(createMentionNodeAttrs(candidate));
      }
      chain.insertContent(" ").run();
      closeSuggestions();
    },
    [closeSuggestions, editor, mentionQuery.replaceFrom],
  );

  const handleEditorKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        !disabled &&
        !mentionQuery.visible &&
        editor &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        const { selection } = editor.state;
        const isAtBoundary =
          selection.empty &&
          (event.key === "ArrowUp"
            ? selection.from <= 1
            : selection.to >= editor.state.doc.content.size - 1);
        if (isAtBoundary) {
          const direction = event.key === "ArrowUp" ? "older" : "newer";
          if (onHistoryNavigate?.(direction)) {
            event.preventDefault();
            return;
          }
        }
      }

      if (event.key !== "Enter") return;
      // On mobile, Enter is reserved for IME confirmation or inserting a
      // newline; messages are sent with the button instead.
      if (isMobile) return;
      // IME composition guard: when a CJK input method is composing (pinyin
      // candidates etc.), Enter confirms the composition and must not submit.
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.shiftKey) {
        if (!editor) return;
        event.preventDefault();
        editor.commands.splitBlock();
        return;
      }
      if (suggestionStatus === "ready" && suggestionItems.length > 0) return;
      event.preventDefault();
      onSubmit();
    },
    [
      disabled,
      editor,
      isMobile,
      mentionQuery.visible,
      onHistoryNavigate,
      onSubmit,
      suggestionItems.length,
      suggestionStatus,
    ],
  );

  const handlePasteCapture = (event: ReactClipboardEvent<HTMLDivElement>) => {
    if (!onPasteFiles || !hasFiles(event.clipboardData)) return;
    event.preventDefault();
    event.stopPropagation();
    onPasteFiles(event.clipboardData);
  };

  const handleDragOverCapture = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const handleDropCapture = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!onDropFiles || !hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    onDropFiles(event.dataTransfer);
  };

  useEffect(() => {
    if (!editor) return;
    updateMentionQuery(editor);
  }, [editor, updateMentionQuery]);

  useEffect(() => {
    if (!onMentionSuggestionsChange) return;

    if (!mentionQuery.visible || !suggestionStatus) {
      onMentionSuggestionsChange(null);
      return;
    }

    onMentionSuggestionsChange({
      mode: mentionQuery.mode,
      items: suggestionItems,
      selectedIndex: effectiveSelectedIndex,
      status: suggestionStatus,
      onClose: closeSuggestions,
      onSelect: handleSelectSuggestion,
      onSelectedIndexChange: setSelectedIndex,
    });
  }, [
    closeSuggestions,
    effectiveSelectedIndex,
    handleSelectSuggestion,
    mentionQuery.mode,
    mentionQuery.visible,
    onMentionSuggestionsChange,
    suggestionItems,
    suggestionStatus,
  ]);

  useEffect(() => {
    if (!onComposerActionsChange) return;
    if (!editor) {
      onComposerActionsChange(null);
      return;
    }
    onComposerActionsChange({ insertCandidate, insertTrigger, insertMarkup });
    return () => onComposerActionsChange(null);
  }, [editor, insertCandidate, insertMarkup, insertTrigger, onComposerActionsChange]);

  useEffect(
    () => () => {
      onMentionSuggestionsChange?.(null);
    },
    [onMentionSuggestionsChange],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !editor) return;
    return registerSelectionRangeProvider(container, (domRange) => {
      if (editor.isDestroyed) return null;
      const { from, to } = resolveEditorPositionsFromDomRange(editor, domRange);
      return computeProseMirrorTextSelectionRange(editor.state.doc, from, to, (node) => {
        if (node.type.name === "assistantMention") {
          return String(node.attrs.mentionLabel || node.attrs.mentionRaw || "");
        }
        if (node.type.name === "assistantCommand") {
          return String(
            node.attrs.commandLabel || node.attrs.commandName || node.attrs.commandRaw || "",
          );
        }
        return node.textContent ?? "";
      });
    });
  }, [editor]);

  return (
    <div
      ref={containerRef}
      className="agent-composer-editor"
      data-plugin-selection-source="agent-input"
      data-plugin-selection-project={projectId}
      data-disabled={disabled}
      onKeyDownCapture={handleEditorKeyDownCapture}
      onPasteCapture={handlePasteCapture}
      onDragOverCapture={handleDragOverCapture}
      onDropCapture={handleDropCapture}
    >
      <EditorContent editor={editor} />
    </div>
  );
});
