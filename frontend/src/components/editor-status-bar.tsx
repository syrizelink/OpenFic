import { Flex, Text, Tooltip } from "@radix-ui/themes";
import { BookOpen, ChevronLeft, ChevronRight, Code, PenLine } from "lucide-react";
import { memo, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import {
  useAppShell,
  useAssistantSidebarOpen,
} from "@/features/app-shell/components/app-shell-context";
import { PluginStatusItems } from "@/features/plugins/plugin-status-items";
import type { MarkdownEditorMode } from "@/stores";

import { useEditorSidebarControlsContext, useLeftSidebarOpen } from "./editor-sidebar-controls";
import { SimpleSelect, type SelectOption } from "./select";
import { Spinner } from "./spinner";

export type EditorStatusBarScope = "chapter" | "note" | "world-info" | "character";
export type EditorSaveStatus = "saving" | "saved" | "unsaved";
export type ChapterEditorMode = "edit" | "read";

export interface EditorStatusBarPluginContext {
  projectId?: string | null;
  chapterId?: string;
  noteId?: string;
  characterId?: string;
  entryId?: string;
  kind: EditorStatusBarScope;
}

interface EditorStatusBlock {
  id: string;
  side: "left" | "right";
  scopes?: EditorStatusBarScope[];
  content: ReactNode;
}

interface EditorStatusBarProps {
  scope?: EditorStatusBarScope;
  pluginContext?: EditorStatusBarPluginContext;
  count?: number;
  countLabel?: string;
  saveStatus?: EditorSaveStatus;
  saveStatusText?: Record<EditorSaveStatus, string>;
  rightStatusText?: string;
  chapterMode?: ChapterEditorMode;
  chapterModeLoading?: boolean;
  onChapterModeChange?: (mode: ChapterEditorMode) => void;
  markdownMode?: MarkdownEditorMode;
  onMarkdownModeChange?: (mode: MarkdownEditorMode) => void;
}

const LeftSidebarToggleButton = memo(function LeftSidebarToggleButton() {
  const { t } = useTranslation();
  const controls = useEditorSidebarControlsContext();
  const isLeftOpen = useLeftSidebarOpen(controls);
  if (!controls) return null;
  const leftLabel = t(isLeftOpen ? "editorSidebar.collapseLeft" : "editorSidebar.expandLeft");

  return (
    <Tooltip content={leftLabel}>
      <button
        type="button"
        className="editor-status-bar__button"
        aria-label={leftLabel}
        onClick={controls.toggleLeft}
      >
        {isLeftOpen ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
      </button>
    </Tooltip>
  );
});

const RightSidebarToggleButton = memo(function RightSidebarToggleButton() {
  const { t } = useTranslation();
  const { openAssistantSidebar, closeAssistantSidebar } = useAppShell();
  const isRightOpen = useAssistantSidebarOpen();
  const rightLabel = t(isRightOpen ? "rightSidebar.collapse" : "rightSidebar.expand");

  return (
    <Tooltip content={rightLabel}>
      <button
        type="button"
        className="editor-status-bar__button"
        aria-label={rightLabel}
        onClick={isRightOpen ? closeAssistantSidebar : openAssistantSidebar}
      >
        {isRightOpen ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
      </button>
    </Tooltip>
  );
});

export const EditorStatusBar = memo(function EditorStatusBar({
  scope,
  pluginContext,
  count,
  countLabel,
  saveStatus,
  saveStatusText,
  rightStatusText,
  chapterMode,
  chapterModeLoading = false,
  onChapterModeChange,
  markdownMode,
  onMarkdownModeChange,
}: EditorStatusBarProps) {
  const { t } = useTranslation();
  const controls = useEditorSidebarControlsContext();
  const markdownModeOptions = useMemo<SelectOption[]>(
    () => [
      {
        value: "edit",
        label: t("editor.markdownMode.edit"),
        prefix: (
          <PenLine
            size={15}
            aria-hidden="true"
          />
        ),
      },
      {
        value: "source",
        label: t("editor.markdownMode.source"),
        prefix: (
          <Code
            size={15}
            aria-hidden="true"
          />
        ),
      },
      {
        value: "read",
        label: t("editor.markdownMode.read"),
        prefix: (
          <BookOpen
            size={15}
            aria-hidden="true"
          />
        ),
      },
    ],
    [t],
  );
  const countContent = (
    <Text
      size="1"
      color="gray"
    >
      {count} {countLabel ?? t("writing.words")}
    </Text>
  );
  const blocks: EditorStatusBlock[] = [
    ...(controls
      ? [
          {
            id: "left-sidebar",
            side: "left" as const,
            content: <LeftSidebarToggleButton />,
          },
        ]
      : []),
    ...(chapterMode !== undefined && onChapterModeChange !== undefined
      ? [
          {
            id: "chapter-mode",
            side: "left" as const,
            content: (
              <Tooltip
                content={t(
                  chapterMode === "edit"
                    ? "editor.chapterMode.switchToRead"
                    : "editor.chapterMode.switchToEdit",
                )}
              >
                <button
                  type="button"
                  className="editor-status-bar__button"
                  aria-label={t(
                    chapterMode === "edit"
                      ? "editor.chapterMode.switchToRead"
                      : "editor.chapterMode.switchToEdit",
                  )}
                  aria-pressed={chapterMode === "read"}
                  aria-busy={chapterModeLoading || undefined}
                  disabled={chapterModeLoading}
                  onClick={() => {
                    if (chapterModeLoading) return;
                    onChapterModeChange(chapterMode === "edit" ? "read" : "edit");
                  }}
                >
                  {chapterModeLoading ? (
                    <Spinner size={12} />
                  ) : chapterMode === "edit" ? (
                    <BookOpen
                      size={15}
                      aria-hidden="true"
                    />
                  ) : (
                    <PenLine
                      size={15}
                      aria-hidden="true"
                    />
                  )}
                </button>
              </Tooltip>
            ),
          },
        ]
      : []),
    ...(markdownMode !== undefined && onMarkdownModeChange !== undefined
      ? [
          {
            id: "markdown-mode",
            side: "left" as const,
            content: (
              <SimpleSelect
                value={markdownMode}
                options={markdownModeOptions}
                onChange={(value) => onMarkdownModeChange(value as MarkdownEditorMode)}
                variant="icon"
                size="1"
                showSelectedCheck
                triggerClassName="editor-status-bar__mode-trigger"
                triggerAriaLabel={`${t("editor.markdownMode.label")}: ${t(`editor.markdownMode.${markdownMode}`)}`}
              />
            ),
          },
        ]
      : []),
    ...(count === undefined
      ? []
      : [
          {
            id: "word-count",
            side: "left" as const,
            scopes: ["chapter", "note"] as EditorStatusBarScope[],
            content: countContent,
          },
          {
            id: "token-count",
            side: "left" as const,
            scopes: ["world-info", "character"] as EditorStatusBarScope[],
            content: countContent,
          },
        ]),
    ...(rightStatusText === undefined
      ? []
      : [
          {
            id: "right-status",
            side: "right" as const,
            content: (
              <Text
                size="1"
                color="gray"
              >
                {rightStatusText}
              </Text>
            ),
          },
        ]),
    ...(saveStatus === undefined
      ? []
      : ([
          {
            id: "save-status",
            side: "right",
            content: (
              <Text
                size="1"
                color="gray"
              >
                {saveStatusText?.[saveStatus] ??
                  (saveStatus === "unsaved"
                    ? t("writing.unsavedChanges")
                    : t(`writing.${saveStatus}`))}
              </Text>
            ),
          },
        ] as EditorStatusBlock[])),
    ...(controls
      ? [
          {
            id: "right-sidebar",
            side: "right" as const,
            content: <RightSidebarToggleButton />,
          },
        ]
      : []),
  ];

  const renderSection = (side: "left" | "right") => (
    <Flex
      align="center"
      className="editor-status-bar__section"
      data-side={side}
    >
      {blocks
        .filter(
          (block) =>
            block.side === side &&
            (!block.scopes || (scope !== undefined && block.scopes.includes(scope))),
        )
        .map((block) => (
          <span
            key={block.id}
            className="editor-status-bar__item"
            data-button={
              block.id === "left-sidebar" ||
              block.id === "right-sidebar" ||
              block.id === "chapter-mode" ||
              block.id === "markdown-mode" ||
              undefined
            }
            data-slot={block.id}
          >
            {block.content}
          </span>
        ))}
    </Flex>
  );

  return (
    <Flex
      className="editor-status-bar"
      justify="between"
      align="center"
      data-scope={scope}
    >
      {renderSection("left")}
      {pluginContext && (
        <PluginStatusItems
          slot="editor.statusbar"
          context={pluginContext as unknown as Record<string, unknown>}
          className="editor-status-bar__plugin-items"
        />
      )}
      {renderSection("right")}
    </Flex>
  );
});
