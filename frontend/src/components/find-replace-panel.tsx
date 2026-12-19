/**
 * Find Replace Panel
 *
 * 查找和替换面板组件，提供搜索输入、结果导航和替换功能。
 * 支持直接绑定 Tiptap Editor（如章节编辑器），也支持受控模式（如 Markdown 编辑/源码模式切换）。
 */

import { Box, Flex, IconButton, Text, Separator, Tooltip } from "@radix-ui/themes";
import type { Editor } from "@tiptap/react";
import { X, ChevronUp, ChevronDown, Replace, ReplaceAll, Search } from "lucide-react";
import { motion } from "motion/react";
import { useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";

export interface FindReplacePanelProps {
  /** 直接绑定的 Tiptap 编辑器实例（未传受控回调时自动管理搜索状态） */
  editor?: Editor | null;
  /** 受控搜索词 */
  searchTerm?: string;
  onSearchTermChange?: (value: string) => void;
  /** 受控替换词 */
  replaceTerm?: string;
  onReplaceTermChange?: (value: string) => void;
  /** 受控结果总数 */
  resultCount?: number;
  /** 受控当前结果序号（1-based，无结果时为 0） */
  currentIndex?: number;
  /** 受控导航/替换回调 */
  onPrevious?: () => void;
  onNext?: () => void;
  onReplace?: () => void;
  onReplaceAll?: () => void;
  /** 是否在卸载时清空 Tiptap 搜索词（受控模式下默认由父组件控制） */
  clearOnUnmount?: boolean;
  /** 递增该值时会重新聚焦并全选搜索框 */
  focusTrigger?: number;
  /** 递增该值时会重置非受控内部输入（用于退出动画窗口内重开时避免残留旧词） */
  resetTrigger?: number;
  /** 面板内容最大宽度（与编辑器内容一致） */
  maxWidth?: number;
  /** 是否显示替换区域（false 时只显示查找） */
  showReplace: boolean;
  /** 关闭面板的回调 */
  onClose: () => void;
}

/** 搜索框默认最大宽度（与编辑器内容一致） */
const DEFAULT_PANEL_MAX_WIDTH = 800;

/** 搜索输入框样式 */
const inputStyle: React.CSSProperties = {
  flex: 1,
  height: 32,
  padding: "0 8px",
  paddingLeft: 32, // 为搜索图标留出空间
  paddingRight: 56, // 为计数器留出空间
  fontFamily: "var(--app-font-family)",
  fontSize: "var(--font-size-base)",
  border: "1px solid var(--gray-a5)",
  borderRadius: 6,
  background: "var(--color-background)",
  color: "var(--gray-12)",
  outline: "none",
  transition: "border-color 0.2s ease, box-shadow 0.2s ease",
};

/** 替换输入框样式 */
const replaceInputStyle: React.CSSProperties = {
  flex: 1,
  height: 32,
  padding: "0 8px",
  paddingLeft: 12,
  fontFamily: "var(--app-font-family)",
  fontSize: "var(--font-size-base)",
  border: "1px solid var(--gray-a5)",
  borderRadius: 6,
  background: "var(--color-background)",
  color: "var(--gray-12)",
  outline: "none",
  transition: "border-color 0.2s ease, box-shadow 0.2s ease",
};

export function FindReplacePanel({
  editor,
  searchTerm: controlledSearchTerm,
  onSearchTermChange,
  replaceTerm: controlledReplaceTerm,
  onReplaceTermChange,
  resultCount: controlledResultCount,
  currentIndex: controlledCurrentIndex,
  onPrevious,
  onNext,
  onReplace,
  onReplaceAll,
  clearOnUnmount = true,
  focusTrigger,
  resetTrigger = 0,
  maxWidth = DEFAULT_PANEL_MAX_WIDTH,
  showReplace,
  onClose,
}: FindReplacePanelProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [internalSearchTerm, setInternalSearchTerm] = useState("");
  const [internalReplaceTerm, setInternalReplaceTerm] = useState("");
  const [lastResetTrigger, setLastResetTrigger] = useState(resetTrigger);
  if (resetTrigger !== lastResetTrigger) {
    setLastResetTrigger(resetTrigger);
    setInternalSearchTerm("");
    setInternalReplaceTerm("");
  }
  const [searchFocused, setSearchFocused] = useState(false);
  const [replaceFocused, setReplaceFocused] = useState(false);

  // 非受控模式下的搜索结果状态（从 editor storage 同步）
  const [internalResultCount, setInternalResultCount] = useState(0);
  const [internalCurrentIndex, setInternalCurrentIndex] = useState(0);

  const isSearchControlled = controlledSearchTerm !== undefined;
  const isReplaceControlled = controlledReplaceTerm !== undefined;
  const isResultsControlled =
    controlledResultCount !== undefined && controlledCurrentIndex !== undefined;

  const searchTerm = isSearchControlled ? controlledSearchTerm : internalSearchTerm;
  const replaceTerm = isReplaceControlled ? controlledReplaceTerm : internalReplaceTerm;
  const resultCount = isResultsControlled ? controlledResultCount : internalResultCount;
  const currentIndex = isResultsControlled ? controlledCurrentIndex : internalCurrentIndex;

  const setSearchTerm = useCallback(
    (value: string) => {
      if (isSearchControlled) {
        onSearchTermChange?.(value);
      } else {
        setInternalSearchTerm(value);
        onSearchTermChange?.(value);
      }
    },
    [isSearchControlled, onSearchTermChange],
  );

  const setReplaceTerm = useCallback(
    (value: string) => {
      if (isReplaceControlled) {
        onReplaceTermChange?.(value);
      } else {
        setInternalReplaceTerm(value);
        onReplaceTermChange?.(value);
      }
    },
    [isReplaceControlled, onReplaceTermChange],
  );

  // 非受控模式下同步搜索词到编辑器
  useEffect(() => {
    if (!editor || editor.isDestroyed || isSearchControlled) return;
    editor.commands.setSearchTerm(searchTerm);
  }, [editor, isSearchControlled, searchTerm]);

  // 非受控模式下监听 editor 更新，同步搜索结果到组件状态
  useEffect(() => {
    if (!editor || editor.isDestroyed || isResultsControlled) return;

    const updateResults = () => {
      if (editor.isDestroyed) return;
      const storage = (editor as any).storage.searchAndReplace as
        | {
            results: Array<{ from: number; to: number }>;
            resultIndex: number;
          }
        | undefined;
      const results = storage?.results ?? [];
      const resultIndex = storage?.resultIndex ?? 0;
      setInternalResultCount(results.length);
      setInternalCurrentIndex(results.length > 0 ? resultIndex + 1 : 0);
    };

    updateResults();

    editor.on("transaction", updateResults);
    return () => {
      editor.off("transaction", updateResults);
    };
  }, [editor, isResultsControlled]);

  // 非受控模式下同步替换词到编辑器
  useEffect(() => {
    if (!editor || editor.isDestroyed || isReplaceControlled) return;
    editor.commands.setReplaceTerm(replaceTerm);
  }, [editor, isReplaceControlled, replaceTerm]);

  // 关闭时清除搜索
  useEffect(() => {
    if (!clearOnUnmount || !editor) return;
    return () => {
      if (editor.isDestroyed) return;
      editor.commands.setSearchTerm("");
      editor.commands.setReplaceTerm("");
    };
  }, [clearOnUnmount, editor]);

  // 重复触发查找快捷键时重新聚焦并全选搜索框
  useEffect(() => {
    if (!focusTrigger) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [focusTrigger]);

  // ESC 键关闭面板
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const shell = panelRef.current?.closest(".chapter-editor-shell");
      const active = document.activeElement;
      if (shell && active && active !== document.body && !shell.contains(active)) {
        return;
      }
      onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  // 滚动到当前搜索结果（非受控 Tiptap 模式）
  const scrollToCurrentResult = useCallback(() => {
    if (!editor || editor.isDestroyed) return;
    const storage = (editor as any).storage.searchAndReplace;
    const results = storage?.results ?? [];
    const resultIndex = storage?.resultIndex ?? 0;
    const currentResult = results[resultIndex];

    if (currentResult) {
      // 使用 ProseMirror 的坐标系统获取位置并滚动
      const { from } = currentResult;
      const coords = editor.view.coordsAtPos(from);
      const editorElement = editor.view.dom.closest(".tiptap-editor-wrapper") as HTMLElement | null;

      if (editorElement && coords) {
        const editorRect = editorElement.getBoundingClientRect();
        const relativeTop = coords.top - editorRect.top + editorElement.scrollTop;

        // 滚动使结果在视图中居中
        editorElement.scrollTo({
          top: relativeTop - editorRect.height / 2,
          behavior: "smooth",
        });
      }
    }
  }, [editor]);

  const handlePrevious = useCallback(() => {
    if (resultCount === 0) return;
    if (onPrevious) {
      onPrevious();
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.previousSearchResult();
    // 延迟滚动，等待 DOM 更新
    setTimeout(scrollToCurrentResult, 10);
  }, [editor, onPrevious, resultCount, scrollToCurrentResult]);

  const handleNext = useCallback(() => {
    if (resultCount === 0) return;
    if (onNext) {
      onNext();
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.nextSearchResult();
    // 延迟滚动，等待 DOM 更新
    setTimeout(scrollToCurrentResult, 10);
  }, [editor, onNext, resultCount, scrollToCurrentResult]);

  const handleReplace = useCallback(() => {
    if (resultCount === 0) return;
    if (onReplace) {
      onReplace();
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.replace();
  }, [editor, onReplace, resultCount]);

  const handleReplaceAll = useCallback(() => {
    if (resultCount === 0) return;
    if (onReplaceAll) {
      onReplaceAll();
      return;
    }
    if (!editor || editor.isDestroyed) return;
    editor.commands.replaceAll();
  }, [editor, onReplaceAll, resultCount]);

  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        if (e.shiftKey) {
          handlePrevious();
        } else {
          handleNext();
        }
      }
    },
    [handleNext, handlePrevious],
  );

  const handleReplaceKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        handleReplace();
      }
    },
    [handleReplace],
  );

  return (
    <motion.div
      ref={panelRef}
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.06, ease: "easeOut" }}
      style={{
        overflow: "hidden",
        background: "var(--color-background)",
      }}
    >
      <Box py="3">
        {/* 居中容器，与编辑器内容宽度一致 */}
        <Box
          style={{
            maxWidth,
            margin: "0 auto",
            padding: "0 24px",
          }}
        >
          <Flex
            direction="column"
            gap="2"
          >
            {/* 查找行 */}
            <Flex
              align="center"
              gap="2"
            >
              {/* 搜索输入框容器 */}
              <Box style={{ flex: 1, position: "relative" }}>
                {/* 搜索图标 */}
                <Box
                  style={{
                    position: "absolute",
                    left: 10,
                    top: "50%",
                    transform: "translateY(-50%)",
                    pointerEvents: "none",
                    color: "var(--gray-a9)",
                  }}
                >
                  <Search size={14} />
                </Box>

                {/* 搜索输入框 */}
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder={t("editor.findPlaceholder")}
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  onFocus={() => setSearchFocused(true)}
                  onBlur={() => setSearchFocused(false)}
                  autoFocus
                  style={{
                    ...inputStyle,
                    width: "100%",
                    borderColor: searchFocused ? "var(--gray-a8)" : "var(--gray-a5)",
                    boxShadow: searchFocused ? "0 0 0 1px var(--gray-a4)" : "none",
                  }}
                />

                {/* 结果计数（在搜索框内右侧） */}
                <Text
                  size="1"
                  color="gray"
                  style={{
                    position: "absolute",
                    right: 10,
                    top: "50%",
                    transform: "translateY(-50%)",
                    pointerEvents: "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {resultCount > 0 ? `${currentIndex}/${resultCount}` : "0/0"}
                </Text>
              </Box>

              {/* 上一个/下一个 */}
              <Flex gap="1">
                <Tooltip content={t("editor.previousResult")}>
                  <IconButton
                    variant="ghost"
                    color="gray"
                    highContrast
                    size="1"
                    disabled={resultCount === 0}
                    onClick={handlePrevious}
                    aria-label={t("editor.previousResult")}
                  >
                    <ChevronUp size={16} />
                  </IconButton>
                </Tooltip>
                <Tooltip content={t("editor.nextResult")}>
                  <IconButton
                    variant="ghost"
                    color="gray"
                    highContrast
                    size="1"
                    disabled={resultCount === 0}
                    onClick={handleNext}
                    aria-label={t("editor.nextResult")}
                  >
                    <ChevronDown size={16} />
                  </IconButton>
                </Tooltip>
              </Flex>

              <Separator
                orientation="vertical"
                size="1"
              />

              {/* 关闭按钮 */}
              <Tooltip content={t("common.close")}>
                <IconButton
                  variant="ghost"
                  color="gray"
                  highContrast
                  size="1"
                  onClick={onClose}
                  aria-label={t("common.close")}
                >
                  <X size={16} />
                </IconButton>
              </Tooltip>
            </Flex>

            {/* 替换行 */}
            {showReplace && (
              <Flex
                align="center"
                gap="2"
              >
                {/* 替换输入框 */}
                <Box style={{ flex: 1 }}>
                  <input
                    type="text"
                    placeholder={t("editor.replacePlaceholder")}
                    value={replaceTerm}
                    onChange={(e) => setReplaceTerm(e.target.value)}
                    onKeyDown={handleReplaceKeyDown}
                    onFocus={() => setReplaceFocused(true)}
                    onBlur={() => setReplaceFocused(false)}
                    style={{
                      ...replaceInputStyle,
                      width: "100%",
                      borderColor: replaceFocused ? "var(--gray-a8)" : "var(--gray-a5)",
                      boxShadow: replaceFocused ? "0 0 0 1px var(--gray-a4)" : "none",
                    }}
                  />
                </Box>

                {/* 替换/全部替换按钮 */}
                <Flex gap="1">
                  <Tooltip content={t("editor.replace")}>
                    <IconButton
                      variant="ghost"
                      color="gray"
                      highContrast
                      size="1"
                      disabled={resultCount === 0}
                      onClick={handleReplace}
                      aria-label={t("editor.replace")}
                    >
                      <Replace size={16} />
                    </IconButton>
                  </Tooltip>
                  <Tooltip content={t("editor.replaceAll")}>
                    <IconButton
                      variant="ghost"
                      color="gray"
                      highContrast
                      size="1"
                      disabled={resultCount === 0}
                      onClick={handleReplaceAll}
                      aria-label={t("editor.replaceAll")}
                    >
                      <ReplaceAll size={16} />
                    </IconButton>
                  </Tooltip>
                </Flex>

                {/* 占位保持与上一行对齐 */}
                <Box style={{ width: 28 }} />
              </Flex>
            )}
          </Flex>
        </Box>
      </Box>
    </motion.div>
  );
}
