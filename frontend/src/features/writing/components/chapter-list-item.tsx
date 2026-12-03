/**
 * Chapter List Item
 *
 * 章节列表项组件，显示章节名、字数和编辑时间。
 * 普通滚动路径不接入 dnd-kit，只在拖拽模式下启用 draggable。
 */

import { useDraggable } from "@dnd-kit/core";
import { Box, Checkbox, Flex, Text, Tooltip } from "@radix-ui/themes";
import { GripVertical, MoreHorizontal } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { SummaryStatus } from "@/lib/api-client";
import type { ChapterListItem as ChapterListItemType } from "@/lib/chapter.types";
import { formatRelativeTime } from "@/lib/time-utils";

import { CHAPTER_LIST_ITEM_HEIGHT } from "../lib/chapter-list-drag";
import { SummaryStatusDot } from "./summary-status-dot";

function RenameInput({
  initialValue,
  onConfirm,
  onCancel,
}: {
  initialValue: string;
  onConfirm: (newTitle: string) => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialValue);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, []);

  const handleSubmit = useCallback(() => {
    const trimmedValue = value.trim();
    if (trimmedValue && trimmedValue !== initialValue) {
      onConfirm(trimmedValue);
      return;
    }
    onCancel();
  }, [initialValue, onCancel, onConfirm, value]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleSubmit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      }
    },
    [handleSubmit, onCancel],
  );

  return (
    <input
      ref={inputRef}
      type="text"
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={handleSubmit}
      onKeyDown={handleKeyDown}
      onClick={(event) => event.stopPropagation()}
      style={{
        width: "100%",
        height: "20px",
        padding: 0,
        margin: 0,
        border: "none",
        outline: "none",
        background: "transparent",
        fontFamily: "inherit",
        fontSize: "var(--font-size-base)",
        fontWeight: 500,
        lineHeight: "20px",
        color: "var(--gray-12)",
        boxSizing: "border-box",
      }}
    />
  );
}

interface ChapterListItemBaseProps {
  chapter: ChapterListItemType;
  isActive: boolean;
  isLastInVolume?: boolean;
  isSelected?: boolean;
  isRenaming?: boolean;
  onSelectChapter: (chapterId: string) => void;
  onLongPressStart?: () => void;
  onRequestContextMenu?: (
    chapterId: string,
    chapterTitle: string,
    position: { x: number; y: number },
  ) => void;
  isMenuOpen?: boolean;
  onRenameChapter?: (chapterId: string, newTitle: string) => void;
  onRenameCancel?: () => void;
  summaryStatus?: SummaryStatus;
  summaryIsStale?: boolean;
  onOpenSummary?: () => void;
}

interface ChapterRowContentProps {
  chapter: ChapterListItemType;
  isRenaming: boolean;
  onRenameConfirm?: (newTitle: string) => void;
  onRenameCancel?: () => void;
  summaryStatus?: SummaryStatus;
  summaryIsStale: boolean;
  onOpenSummary?: () => void;
  isMenuButtonVisible?: boolean;
  onOpenMenu?: (triggerElement: HTMLElement) => void;
  textColor?: string;
  dragHandle?: React.ReactNode;
  selectionControl?: React.ReactNode;
}

function ChapterRowContent({
  chapter,
  isRenaming,
  onRenameConfirm,
  onRenameCancel,
  summaryStatus,
  summaryIsStale,
  onOpenSummary,
  isMenuButtonVisible = false,
  onOpenMenu,
  textColor,
  dragHandle,
  selectionControl,
}: ChapterRowContentProps) {
  const { t } = useTranslation();
  const showMenuTrigger = Boolean(onOpenMenu);

  return (
    <Flex
      className="chapter-list-item-content"
      data-select-mode={selectionControl ? "true" : undefined}
      gap={selectionControl ? "4" : "2"}
      align="center"
    >
      {dragHandle}
      {selectionControl}

      <Box style={{ flex: 1, minWidth: 0 }}>
        {isRenaming && onRenameConfirm && onRenameCancel ? (
          <Box style={{ height: "20px" }}>
            <RenameInput
              key={chapter.id}
              initialValue={chapter.title}
              onConfirm={onRenameConfirm}
              onCancel={onRenameCancel}
            />
          </Box>
        ) : (
          <Text
            size="2"
            weight="medium"
            style={{
              display: "block",
              height: "20px",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              color: textColor,
              userSelect: "none",
              WebkitUserSelect: "none",
            }}
          >
            {chapter.title || t("writing.untitledChapter")}
          </Text>
        )}

        <Flex
          gap="2"
          mt="1"
        >
          <Text
            size="1"
            color={textColor ? undefined : "gray"}
            style={{ color: textColor }}
          >
            {chapter.wordCount} {t("writing.words")}
          </Text>
          <Text
            size="1"
            color={textColor ? undefined : "gray"}
            style={{ color: textColor }}
          >
            · {formatRelativeTime(chapter.updatedAt)}
          </Text>
        </Flex>
      </Box>

      {showMenuTrigger ? (
        <Flex
          align="center"
          gap="4"
          style={{ flexShrink: 0 }}
        >
          <Tooltip content={t("chapterMenu.moreActions")}>
            <button
              type="button"
              aria-label={t("chapterMenu.moreActions")}
              tabIndex={isMenuButtonVisible ? 0 : -1}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onOpenMenu?.(event.currentTarget);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                width: 20,
                height: 20,
                padding: 0,
                border: "none",
                borderRadius: 6,
                background: "transparent",
                color: textColor ?? "var(--gray-10)",
                opacity: isMenuButtonVisible ? 1 : 0,
                pointerEvents: isMenuButtonVisible ? "auto" : "none",
                transform: isMenuButtonVisible ? "scale(1)" : "scale(0.72)",
                transformOrigin: "center",
                transition: "opacity 0.16s ease, transform 0.16s ease, color 0.16s ease",
                cursor: "pointer",
              }}
            >
              <MoreHorizontal size={14} />
            </button>
          </Tooltip>
          <SummaryStatusDot
            status={summaryStatus}
            isStale={summaryIsStale}
            onOpenSummary={onOpenSummary}
          />
        </Flex>
      ) : (
        <SummaryStatusDot
          status={summaryStatus}
          isStale={summaryIsStale}
          onOpenSummary={onOpenSummary}
        />
      )}
    </Flex>
  );
}

function ChapterListItemComponent({
  chapter,
  isActive,
  isLastInVolume = false,
  isSelected,
  isRenaming = false,
  onSelectChapter,
  onLongPressStart,
  onRequestContextMenu,
  isMenuOpen = false,
  onRenameChapter,
  onRenameCancel,
  summaryStatus,
  summaryIsStale = false,
  onOpenSummary,
}: ChapterListItemBaseProps) {
  const { t } = useTranslation();
  const [isHovered, setIsHovered] = useState(false);
  const [isLongPressPending, setIsLongPressPending] = useState(false);
  const [isLongPressActive, setIsLongPressActive] = useState(false);
  const longPressTimeoutRef = useRef<number | null>(null);
  const longPressTriggeredRef = useRef(false);
  const longPressPositionRef = useRef<{ x: number; y: number } | null>(null);
  const suppressContextMenuRef = useRef(false);

  const isPressed = isLongPressPending || isLongPressActive;
  const isDarkPressed = isLongPressActive;
  const isPendingPressed = isLongPressPending && !isLongPressActive;
  const textColor = isDarkPressed ? "var(--gray-1)" : undefined;
  const isMenuButtonVisible =
    Boolean(onRequestContextMenu) && !isRenaming && (isHovered || isMenuOpen);

  const style = useMemo(
    () => ({
      opacity: isPressed ? 0.5 : 1,
      backgroundColor: isDarkPressed
        ? "var(--gray-12)"
        : isPendingPressed
          ? "var(--gray-a6)"
          : isActive
            ? "var(--accent-a3)"
            : isHovered
              ? "var(--theme-list-hover-background)"
              : "transparent",
      cursor: "pointer",
      width: "100%",
      minWidth: 0,
      overflow: "hidden",
      position: "relative" as const,
      contain: "layout style" as const,
      touchAction: "pan-y",
      userSelect: "none" as const,
      WebkitUserSelect: "none" as const,
      WebkitTouchCallout: "none" as const,
      WebkitTapHighlightColor: "transparent",
      transition: "background-color 0.15s ease, color 0.08s ease, opacity 0.08s ease",
    }),
    [isActive, isDarkPressed, isHovered, isPendingPressed, isPressed],
  );

  useEffect(() => {
    if (!isLongPressPending && !isLongPressActive) return;

    const handlePointerUp = () => {
      if (isLongPressActive) {
        const position = longPressPositionRef.current;
        if (position && !isRenaming) {
          longPressTriggeredRef.current = true;
          suppressContextMenuRef.current = true;
          onRequestContextMenu?.(chapter.id, chapter.title, position);
        }
      }

      if (longPressTimeoutRef.current !== null) {
        window.clearTimeout(longPressTimeoutRef.current);
        longPressTimeoutRef.current = null;
      }
      setIsLongPressPending(false);
      setIsLongPressActive(false);
      window.getSelection()?.removeAllRanges();
    };

    const handlePointerCancel = () => {
      setIsLongPressPending(false);
      setIsLongPressActive(false);
      window.getSelection()?.removeAllRanges();
    };

    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    return () => {
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [
    chapter.id,
    chapter.title,
    isLongPressActive,
    isLongPressPending,
    isRenaming,
    onRequestContextMenu,
  ]);

  useEffect(
    () => () => {
      if (longPressTimeoutRef.current !== null) {
        window.clearTimeout(longPressTimeoutRef.current);
      }
    },
    [],
  );

  const clearLongPress = useCallback(() => {
    if (longPressTimeoutRef.current !== null) {
      window.clearTimeout(longPressTimeoutRef.current);
      longPressTimeoutRef.current = null;
    }
    setIsLongPressPending(false);
  }, []);

  const resetPressState = useCallback(() => {
    clearLongPress();
    setIsLongPressActive(false);
  }, [clearLongPress]);

  const handleRenameConfirm = useCallback(
    (newTitle: string) => {
      onRenameChapter?.(chapter.id, newTitle);
    },
    [chapter.id, onRenameChapter],
  );

  const triggerLongPressMenu = useCallback(() => {
    setIsLongPressPending(false);
    setIsLongPressActive(true);
    suppressContextMenuRef.current = true;
    window.getSelection()?.removeAllRanges();
  }, []);

  const handleContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (suppressContextMenuRef.current) {
        suppressContextMenuRef.current = false;
        return;
      }

      longPressTriggeredRef.current = false;
      resetPressState();
      onRequestContextMenu?.(chapter.id, chapter.title, {
        x: event.clientX,
        y: event.clientY,
      });
    },
    [chapter.id, chapter.title, onRequestContextMenu, resetPressState],
  );

  const handleOpenMenuFromButton = useCallback(
    (triggerElement: HTMLElement) => {
      if (isRenaming) {
        return;
      }
      const rect = triggerElement.getBoundingClientRect();
      onRequestContextMenu?.(chapter.id, chapter.title, {
        x: rect.right - 4,
        y: rect.bottom + 4,
      });
    },
    [chapter.id, chapter.title, isRenaming, onRequestContextMenu],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (isRenaming) return;
      if (event.pointerType === "mouse" || event.button !== 0) return;

      onLongPressStart?.();
      window.getSelection()?.removeAllRanges();
      longPressTriggeredRef.current = false;
      setIsLongPressActive(false);
      setIsLongPressPending(true);
      longPressPositionRef.current = { x: event.clientX, y: event.clientY };

      if (longPressTimeoutRef.current !== null) {
        window.clearTimeout(longPressTimeoutRef.current);
      }

      longPressTimeoutRef.current = window.setTimeout(() => {
        longPressTimeoutRef.current = null;
        triggerLongPressMenu();
      }, 280);
    },
    [isRenaming, onLongPressStart, triggerLongPressMenu],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const position = longPressPositionRef.current;
      if (!position || !isLongPressPending) return;

      if (Math.abs(event.clientX - position.x) > 8 || Math.abs(event.clientY - position.y) > 8) {
        resetPressState();
      }
    },
    [isLongPressPending, resetPressState],
  );

  const handleSelect = useCallback(() => {
    if (longPressTriggeredRef.current) {
      longPressTriggeredRef.current = false;
      return;
    }
    onSelectChapter(chapter.id);
  }, [chapter.id, onSelectChapter]);

  return (
    <Box
      className="chapter-list-item-row"
      data-last-in-volume={isLastInVolume ? "true" : undefined}
      style={style}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onClick={isRenaming ? undefined : handleSelect}
      onContextMenu={handleContextMenu}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
    >
      <ChapterRowContent
        chapter={chapter}
        isRenaming={isRenaming}
        onRenameConfirm={handleRenameConfirm}
        onRenameCancel={onRenameCancel}
        summaryStatus={summaryStatus}
        summaryIsStale={summaryIsStale}
        onOpenSummary={onOpenSummary}
        isMenuButtonVisible={isMenuButtonVisible}
        onOpenMenu={
          onRequestContextMenu && isSelected === undefined ? handleOpenMenuFromButton : undefined
        }
        textColor={textColor}
        selectionControl={
          isSelected !== undefined ? (
            <Checkbox
              checked={isSelected}
              aria-label={chapter.title || t("writing.untitledChapter")}
              onClick={(event) => event.stopPropagation()}
              onCheckedChange={handleSelect}
            />
          ) : undefined
        }
      />
    </Box>
  );
}

interface DraggableChapterListItemProps {
  chapter: ChapterListItemType;
  isActive: boolean;
  isLastInVolume?: boolean;
  onSelectChapter: (chapterId: string) => void;
  summaryStatus?: SummaryStatus;
  summaryIsStale?: boolean;
  onOpenSummary?: () => void;
  isDragSource?: boolean;
  isDragActive?: boolean;
  dragOffset?: number;
  isDragOverlay?: boolean;
}

function DraggableChapterListItemComponent({
  chapter,
  isActive,
  isLastInVolume = false,
  onSelectChapter,
  summaryStatus,
  summaryIsStale = false,
  onOpenSummary,
  isDragSource = false,
  isDragActive = false,
  dragOffset = 0,
  isDragOverlay = false,
}: DraggableChapterListItemProps) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: chapter.id,
    disabled: isDragOverlay,
  });
  const [isHovered, setIsHovered] = useState(false);

  const style = useMemo(
    () => ({
      transform: dragOffset === 0 ? undefined : `translateY(${dragOffset}px)`,
      transition: isDragActive
        ? "transform 0.14s ease, background-color 0.15s ease, color 0.08s ease"
        : "background-color 0.15s ease, color 0.08s ease",
      opacity: isDragSource ? 0 : 1,
      backgroundColor: isDragOverlay
        ? "var(--theme-sidebar-background)"
        : isActive
          ? "var(--accent-a3)"
          : isHovered
            ? "var(--theme-list-hover-background)"
            : "transparent",
      backgroundImage:
        isDragOverlay && isActive
          ? "linear-gradient(var(--accent-a3), var(--accent-a3))"
          : undefined,
      cursor: isDragging ? "grabbing" : "grab",
      width: "100%",
      minWidth: 0,
      height: CHAPTER_LIST_ITEM_HEIGHT,
      overflow: "hidden",
      position: "relative" as const,
      contain: "layout style" as const,
      touchAction: isDragging ? "none" : "pan-y",
      userSelect: "none" as const,
      WebkitUserSelect: "none" as const,
      WebkitTouchCallout: "none" as const,
      WebkitTapHighlightColor: "transparent",
    }),
    [dragOffset, isActive, isDragActive, isDragOverlay, isDragSource, isDragging, isHovered],
  );

  const handleSelect = useCallback(() => {
    onSelectChapter(chapter.id);
  }, [chapter.id, onSelectChapter]);

  const handleDragHandlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.stopPropagation();
      listeners?.onPointerDown?.(event);
    },
    [listeners],
  );

  return (
    <Box
      ref={setNodeRef}
      className="chapter-list-item-row"
      data-last-in-volume={isLastInVolume ? "true" : undefined}
      style={style}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onClick={isDragOverlay ? undefined : handleSelect}
    >
      <ChapterRowContent
        chapter={chapter}
        isRenaming={false}
        summaryStatus={summaryStatus}
        summaryIsStale={summaryIsStale}
        onOpenSummary={onOpenSummary}
        dragHandle={
          <Box
            {...attributes}
            style={{
              color: "var(--gray-9)",
              flexShrink: 0,
              touchAction: "none",
            }}
            onPointerDown={isDragOverlay ? undefined : handleDragHandlePointerDown}
            onClick={(event) => event.stopPropagation()}
          >
            <GripVertical size={16} />
          </Box>
        }
      />
    </Box>
  );
}

function areBaseRowPropsEqual(prev: ChapterListItemBaseProps, next: ChapterListItemBaseProps) {
  return (
    prev.chapter.id === next.chapter.id &&
    prev.chapter.title === next.chapter.title &&
    prev.chapter.order === next.chapter.order &&
    prev.chapter.wordCount === next.chapter.wordCount &&
    prev.chapter.updatedAt === next.chapter.updatedAt &&
    prev.isActive === next.isActive &&
    prev.isLastInVolume === next.isLastInVolume &&
    prev.isSelected === next.isSelected &&
    prev.isRenaming === next.isRenaming &&
    prev.isMenuOpen === next.isMenuOpen &&
    prev.summaryStatus === next.summaryStatus &&
    prev.summaryIsStale === next.summaryIsStale &&
    prev.onOpenSummary === next.onOpenSummary &&
    prev.onSelectChapter === next.onSelectChapter &&
    prev.onLongPressStart === next.onLongPressStart &&
    prev.onRequestContextMenu === next.onRequestContextMenu &&
    prev.onRenameChapter === next.onRenameChapter &&
    prev.onRenameCancel === next.onRenameCancel
  );
}

function areDraggableRowPropsEqual(
  prev: DraggableChapterListItemProps,
  next: DraggableChapterListItemProps,
) {
  return (
    prev.chapter.id === next.chapter.id &&
    prev.chapter.title === next.chapter.title &&
    prev.chapter.order === next.chapter.order &&
    prev.chapter.wordCount === next.chapter.wordCount &&
    prev.chapter.updatedAt === next.chapter.updatedAt &&
    prev.isActive === next.isActive &&
    prev.isLastInVolume === next.isLastInVolume &&
    prev.summaryStatus === next.summaryStatus &&
    prev.summaryIsStale === next.summaryIsStale &&
    prev.onOpenSummary === next.onOpenSummary &&
    prev.onSelectChapter === next.onSelectChapter &&
    prev.isDragSource === next.isDragSource &&
    prev.isDragActive === next.isDragActive &&
    prev.dragOffset === next.dragOffset &&
    prev.isDragOverlay === next.isDragOverlay
  );
}

export const ChapterListItem = memo(ChapterListItemComponent, areBaseRowPropsEqual);
export const DraggableChapterListItem = memo(
  DraggableChapterListItemComponent,
  areDraggableRowPropsEqual,
);
