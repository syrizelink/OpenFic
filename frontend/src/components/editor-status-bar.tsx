import { Flex, Text, Tooltip } from "@radix-ui/themes";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useEditorSidebarControlsContext } from "./editor-sidebar-controls";

export type EditorStatusBarScope = "chapter" | "note" | "world-info" | "character";
export type EditorSaveStatus = "saving" | "saved" | "unsaved";

interface EditorStatusBlock {
  id: string;
  side: "left" | "right";
  scopes?: EditorStatusBarScope[];
  content: ReactNode;
}

interface EditorStatusBarProps {
  scope?: EditorStatusBarScope;
  count?: number;
  countLabel?: string;
  saveStatus?: EditorSaveStatus;
  saveStatusText?: Record<EditorSaveStatus, string>;
}

export function EditorStatusBar({
  scope,
  count,
  countLabel,
  saveStatus,
  saveStatusText,
}: EditorStatusBarProps) {
  const { t } = useTranslation();
  const controls = useEditorSidebarControlsContext();
  const leftLabel = t(
    controls?.isLeftOpen ? "editorSidebar.collapseLeft" : "editorSidebar.expandLeft",
  );
  const rightLabel = t(controls?.isRightOpen ? "rightSidebar.collapse" : "rightSidebar.expand");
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
            content: (
              <Tooltip content={leftLabel}>
                <button
                  type="button"
                  className="editor-status-bar__button"
                  aria-label={leftLabel}
                  onClick={controls.toggleLeft}
                >
                  {controls.isLeftOpen ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
                </button>
              </Tooltip>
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
            content: (
              <Tooltip content={rightLabel}>
                <button
                  type="button"
                  className="editor-status-bar__button"
                  aria-label={rightLabel}
                  onClick={controls.toggleRight}
                >
                  {controls.isRightOpen ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
                </button>
              </Tooltip>
            ),
          },
        ]
      : []),
  ];

  return (
    <Flex
      className="editor-status-bar"
      justify="between"
      align="center"
      data-scope={scope}
    >
      {(["left", "right"] as const).map((side) => (
        <Flex
          key={side}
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
                  block.id === "left-sidebar" || block.id === "right-sidebar" || undefined
                }
                data-slot={block.id}
              >
                {block.content}
              </span>
            ))}
        </Flex>
      ))}
    </Flex>
  );
}
