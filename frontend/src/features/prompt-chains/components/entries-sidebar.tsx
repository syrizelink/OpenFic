/**
 * EntriesSidebar Component
 *
 * 左侧边栏：提示词条目列表
 */

import {
  DndContext,
  DragOverlay,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { restrictToVerticalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Box, Flex, Text, IconButton, Switch, Tooltip } from "@radix-ui/themes";
import { GripVertical, RotateCcw, Trash2, User, Bot, Terminal } from "lucide-react";
import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  PromptCategoryMetadata,
  PromptChainVersion,
  PromptEntryData,
} from "@/lib/prompt-chain.types";

import { EntriesToolbar } from "./entries-toolbar";
import { LocalChangesWarning } from "./local-changes-warning";
import { PromptSelector } from "./prompt-selector";
import { ResetConfirmDialog } from "./reset-confirm-dialog";
import { SaveConfirmDialog } from "./save-confirm-dialog";

interface EntriesSidebarProps {
  promptCategories: PromptCategoryMetadata[];
  selectedPromptId: string | null;
  onPromptChange: (promptId: string) => void;
  entries: PromptEntryData[];
  selectedEntryId: string | null;
  onSelectEntry: (entryId: string) => void;
  onToggleEntry: (entryId: string) => void;
  onDeleteEntry: (entryId: string) => void;
  onReorderEntries: (entries: PromptEntryData[]) => void;
  onCreateEntry: () => void;
  currentVersion: PromptChainVersion | null;
  versions: PromptChainVersion[];
  onSave: (note?: string) => void;
  onReset: () => void;
  onCompile: () => void;
  isLoading: boolean;
  isResetting: boolean;
  isSaving: boolean;
  isCompiling: boolean;
  hasUnsavedChanges: boolean;
  isDefault: boolean;
  highlightEntryId: string | null;
}

export function EntriesSidebar({
  promptCategories,
  selectedPromptId,
  onPromptChange,
  entries,
  selectedEntryId,
  onSelectEntry,
  onToggleEntry,
  onDeleteEntry,
  onReorderEntries,
  onCreateEntry,
  currentVersion,
  versions,
  onSave,
  onReset,
  onCompile,
  isLoading,
  isResetting,
  isSaving,
  isCompiling,
  hasUnsavedChanges,
  isDefault,
  highlightEntryId,
}: EntriesSidebarProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);
  const entryRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [isSaveDialogOpen, setIsSaveDialogOpen] = useState(false);
  const [isResetDialogOpen, setIsResetDialogOpen] = useState(false);
  const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
  const activeEntry = entries.find((entry) => entry.id === activeEntryId);
  const canCompile = !hasUnsavedChanges && !isLoading && !isCompiling && !!currentVersion;

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveEntryId(null);

    if (over && active.id !== over.id) {
      const oldIndex = entries.findIndex((e) => e.id === active.id);
      const newIndex = entries.findIndex((e) => e.id === over.id);

      const reordered = arrayMove(entries, oldIndex, newIndex).map((e, idx) => ({
        ...e,
        order_index: idx,
      }));
      onReorderEntries(reordered);
    }
  };

  const handleDragStart = (event: DragStartEvent) => {
    setActiveEntryId(String(event.active.id));
  };

  // 滚动到选中的条目
  const handleSelectWithScroll = (entryId: string) => {
    onSelectEntry(entryId);
    const entryElement = entryRefs.current.get(entryId);
    if (entryElement && listRef.current) {
      entryElement.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    }
  };

  const sidebarControls = (
    <Box
      p="3"
      style={{ borderBottom: "1px solid var(--gray-a5)" }}
    >
      <Flex
        direction="column"
        gap="2"
      >
        <Flex
          align="center"
          gap="1"
        >
          <Box style={{ flex: 1, minWidth: 0 }}>
            <PromptSelector
              categories={promptCategories}
              value={selectedPromptId}
              onChange={onPromptChange}
            />
          </Box>

          {(!isDefault || hasUnsavedChanges) && (
            <Tooltip content={t("promptChains.resetToDefault")}>
              <IconButton
                variant="ghost"
                color="gray"
                highContrast
                size="2"
                aria-label={t("promptChains.resetToDefault")}
                onClick={() => setIsResetDialogOpen(true)}
                disabled={isLoading || isResetting || isSaving}
              >
                <RotateCcw size={16} />
              </IconButton>
            </Tooltip>
          )}
        </Flex>

        <EntriesToolbar
          promptId={selectedPromptId ?? ""}
          versionId={currentVersion?.id ?? ""}
          onEntrySelect={handleSelectWithScroll}
          onCreateEntry={onCreateEntry}
          onCompile={onCompile}
          canCompile={canCompile}
          onSave={() => setIsSaveDialogOpen(true)}
          canSave={!isLoading && !isResetting && !isSaving && !!currentVersion && hasUnsavedChanges}
        />
        <LocalChangesWarning hasUnsavedChanges={hasUnsavedChanges} />
      </Flex>
    </Box>
  );

  const confirmationDialogs = (
    <>
      <SaveConfirmDialog
        open={isSaveDialogOpen}
        onOpenChange={setIsSaveDialogOpen}
        currentVersion={currentVersion}
        versions={versions}
        onConfirm={onSave}
      />
      <ResetConfirmDialog
        open={isResetDialogOpen}
        onOpenChange={setIsResetDialogOpen}
        onConfirm={() => {
          onReset();
          setIsResetDialogOpen(false);
        }}
        isLoading={isResetting}
      />
    </>
  );

  // 如果没有条目，显示空状态
  if (entries.length === 0) {
    return (
      <Box
        style={{
          background: "var(--color-background)",
          overflow: "auto",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {sidebarControls}
        <Box
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "24px",
          }}
        >
          <Text
            size="2"
            color="gray"
            align="center"
          >
            {t("promptChains.selectPrompt")}
          </Text>
        </Box>
        {confirmationDialogs}
      </Box>
    );
  }

  return (
    <Box
      style={{
        height: "100%",
        background: "var(--color-background)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {sidebarControls}

      {/* 条目列表 */}
      <Box
        ref={listRef}
        className="prompt-entry-list"
        data-dragging={activeEntryId !== null || undefined}
        style={{ flex: 1, overflow: "auto" }}
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragCancel={() => setActiveEntryId(null)}
          modifiers={[restrictToVerticalAxis, restrictToParentElement]}
          autoScroll={false}
        >
          <SortableContext
            items={entries.map((e) => e.id || "")}
            strategy={verticalListSortingStrategy}
          >
            {entries.map((entry) => (
              <EntryItem
                key={entry.id}
                entry={entry}
                isSelected={entry.id === selectedEntryId}
                isHighlighted={entry.id === highlightEntryId}
                onSelect={() => entry.id && onSelectEntry(entry.id)}
                onToggle={() => entry.id && onToggleEntry(entry.id)}
                onDelete={() => entry.id && onDeleteEntry(entry.id)}
                ref={(el) => {
                  if (el && entry.id) {
                    entryRefs.current.set(entry.id, el);
                  }
                }}
              />
            ))}
          </SortableContext>
          <DragOverlay>
            {activeEntry ? (
              <EntryItem
                entry={activeEntry}
                isSelected={activeEntry.id === selectedEntryId}
                isHighlighted={false}
                isDragOverlay
                onSelect={() => undefined}
                onToggle={() => undefined}
                onDelete={() => undefined}
              />
            ) : null}
          </DragOverlay>
        </DndContext>
      </Box>
      {confirmationDialogs}
    </Box>
  );
}

interface EntryItemProps {
  entry: PromptEntryData;
  isSelected: boolean;
  isHighlighted: boolean;
  isDragOverlay?: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onDelete: () => void;
}

const EntryItem = React.forwardRef<HTMLDivElement, EntryItemProps>(
  (
    { entry, isSelected, isHighlighted, isDragOverlay = false, onSelect, onToggle, onDelete },
    ref,
  ) => {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
      id: entry.id || "",
      disabled: isDragOverlay,
    });
    const [isHovered, setIsHovered] = useState(false);

    const style = {
      transform: CSS.Transform.toString(transform),
      transition: [transition, "background-color 0.15s ease"].filter(Boolean).join(", "),
      opacity: isDragging ? 0 : 1,
    };

    // 角色图标
    const RoleIcon = entry.role === "system" ? Terminal : entry.role === "assistant" ? Bot : User;

    // 合并 refs
    const combinedRef = (node: HTMLDivElement | null) => {
      setNodeRef(node);
      if (typeof ref === "function") {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    };

    return (
      <Box
        ref={combinedRef}
        className={isHighlighted && !isSelected ? "entry-highlight" : ""}
        style={{
          ...style,
          borderBottom: "1px solid var(--gray-a5)",
          backgroundColor: isDragOverlay
            ? "var(--color-background)"
            : isSelected
              ? "var(--accent-a3)"
              : !isDragging && isHovered
                ? "var(--theme-list-hover-background)"
                : "transparent",
          backgroundImage:
            isDragOverlay && isSelected
              ? "linear-gradient(var(--accent-a3), var(--accent-a3))"
              : undefined,
          cursor: "pointer",
          width: "100%",
          minWidth: 0,
          overflow: "hidden",
          touchAction: isDragging ? "none" : "pan-y",
          userSelect: "none",
          WebkitUserSelect: "none",
          WebkitTouchCallout: "none",
          WebkitTapHighlightColor: "transparent",
        }}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        onContextMenu={(e) => e.preventDefault()}
        onClick={onSelect}
      >
        <Flex
          align="stretch"
          justify="between"
          style={{ minWidth: 0, width: "100%" }}
        >
          <Flex
            {...attributes}
            {...listeners}
            align="center"
            justify="center"
            style={{
              width: 44,
              minWidth: 44,
              flexShrink: 0,
              cursor: isDragging ? "grabbing" : "grab",
              color: "var(--gray-a9)",
              touchAction: "none",
              userSelect: "none",
              WebkitUserSelect: "none",
            }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
            <GripVertical size={16} />
          </Flex>

          <Flex
            align="center"
            gap="2"
            justify="between"
            style={{
              flex: 1,
              minWidth: 0,
              padding: "12px 12px 12px 0",
            }}
          >
            <Flex
              align="center"
              gap="2"
              style={{ flex: 1, minWidth: 0 }}
            >
              <Box style={{ color: "var(--gray-a10)", flexShrink: 0 }}>
                <RoleIcon size={14} />
              </Box>

              <Text
                size="2"
                weight="medium"
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {entry.name}
              </Text>
            </Flex>

            <Flex
              align="center"
              gap="1"
              style={{ flexShrink: 0 }}
            >
              {/* 删除按钮 */}
              <IconButton
                variant="ghost"
                size="1"
                color="red"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete();
                }}
              >
                <Trash2 size={12} />
              </IconButton>

              {/* 启用开关 */}
              <Switch
                size="1"
                checked={entry.is_enabled}
                onClick={(e) => e.stopPropagation()}
                onCheckedChange={onToggle}
              />

              {/* Token计数（只显示数字） */}
              <Text
                size="1"
                color="gray"
                style={{ minWidth: "32px", textAlign: "right" }}
              >
                {entry.token_count}
              </Text>
            </Flex>
          </Flex>
        </Flex>

        {/* 闪烁动画样式 */}
        {!isSelected && (
          <style>{`
          .entry-highlight {
            animation: highlight-flash 1s ease-out;
          }
          
          @keyframes highlight-flash {
            0%, 100% {
              background: transparent;
            }
            50% {
              background: var(--accent-a5);
            }
          }
        `}</style>
        )}
      </Box>
    );
  },
);

EntryItem.displayName = "EntryItem";
