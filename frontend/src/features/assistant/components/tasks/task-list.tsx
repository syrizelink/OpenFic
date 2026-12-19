/**
 * Task List
 *
 * 任务列表组件，显示最近的任务。
 */

import { Box, Flex, Text, IconButton, Tooltip } from "@radix-ui/themes";
import { formatDistanceToNow } from "date-fns";
import { zhCN } from "date-fns/locale";
import { Pencil, Star, Clock, GitFork } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { TaskListItem } from "@/lib/task.types";

import { TaskRenameInput } from "./task-rename-input";

interface TaskListProps {
  tasks: TaskListItem[];
  onTaskClick: (task: TaskListItem) => void;
  onToggleFavorite: (taskId: string, isFavorited: boolean) => void;
  onRenameTask: (taskId: string, title: string) => Promise<void>;
}

export function TaskList({ tasks, onTaskClick, onToggleFavorite, onRenameTask }: TaskListProps) {
  const { t } = useTranslation();
  const runningLabel = t("writing.aiSidebar.taskRunning");
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [savingTaskId, setSavingTaskId] = useState<string | null>(null);

  const handleStartEdit = (task: TaskListItem, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingTaskId(task.id);
  };

  const handleCancelEdit = () => {
    setEditingTaskId(null);
  };

  const handleCommitEdit = async (taskId: string, originalTitle: string, nextTitle: string) => {
    const trimmedTitle = nextTitle.trim();
    if (!trimmedTitle || trimmedTitle === originalTitle) {
      handleCancelEdit();
      return;
    }

    setSavingTaskId(taskId);
    try {
      await onRenameTask(taskId, trimmedTitle);
      handleCancelEdit();
    } finally {
      setSavingTaskId(null);
    }
  };

  const handleToggleFavorite = (task: TaskListItem, e: React.MouseEvent) => {
    e.stopPropagation();
    onToggleFavorite(task.id, !task.isFavorited);
  };

  const formatTime = (dateString: string) => {
    try {
      return formatDistanceToNow(new Date(dateString), {
        addSuffix: true,
        locale: zhCN,
      });
    } catch {
      return dateString;
    }
  };

  if (tasks.length === 0) {
    return (
      <Flex
        align="center"
        justify="center"
        style={{ padding: "32px 16px", color: "var(--gray-9)" }}
      >
        <Text size="2">{t("writing.aiSidebar.noTasks")}</Text>
      </Flex>
    );
  }

  return (
    <Box>
      {tasks.map((task) => (
        <Box
          key={task.id}
          className="task-list-item"
          onClick={() => {
            if (editingTaskId !== task.id) onTaskClick(task);
          }}
        >
          <Flex
            align="center"
            gap="2"
            style={{ marginBottom: "8px" }}
          >
            {editingTaskId === task.id ? (
              <Box style={{ flex: 1, minWidth: 0, height: "20px" }}>
                <TaskRenameInput
                  key={task.id}
                  initialValue={task.title}
                  disabled={savingTaskId === task.id}
                  onConfirm={(newTitle) => handleCommitEdit(task.id, task.title, newTitle)}
                  onCancel={handleCancelEdit}
                />
              </Box>
            ) : (
              <Flex
                align="center"
                gap="1"
                style={{ flex: 1, minWidth: 0 }}
              >
                <Text
                  size="2"
                  weight="medium"
                  style={{
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {task.title}
                </Text>
                {task.forkedFromTaskId || task.forkedFromTaskTitle ? (
                  <Tooltip
                    content={t("assistant.forkedFrom", {
                      title: task.forkedFromTaskTitle?.trim() || t("assistant.taskFallbackTitle"),
                    })}
                  >
                    <span
                      className="task-list-fork-indicator"
                      role="img"
                      aria-label={t("assistant.forkedFrom", {
                        title: task.forkedFromTaskTitle?.trim() || t("assistant.taskFallbackTitle"),
                      })}
                    >
                      <GitFork
                        size={12}
                        aria-hidden="true"
                      />
                    </span>
                  </Tooltip>
                ) : null}
              </Flex>
            )}
            {task.isRunning && (
              <span
                aria-label={runningLabel}
                className="task-running-dot"
                title={runningLabel}
              />
            )}
          </Flex>

          {/* 底部栏 */}
          <Flex
            justify="between"
            align="center"
          >
            {/* 左侧：时间 */}
            <Flex
              align="center"
              gap="1"
              style={{ color: "var(--gray-10)" }}
            >
              <Clock size={12} />
              <Text size="1">{formatTime(task.updatedAt)}</Text>
            </Flex>

            {/* 右侧：操作按钮 */}
            <Flex
              align="center"
              gap="1"
            >
              <Tooltip content={t("common.edit")}>
                <IconButton
                  variant="ghost"
                  color="gray"
                  highContrast
                  size="1"
                  onClick={(e) => handleStartEdit(task, e)}
                  disabled={savingTaskId === task.id}
                  style={{ width: "24px", height: "24px" }}
                >
                  <Pencil size={14} />
                </IconButton>
              </Tooltip>
              <Tooltip
                content={
                  task.isFavorited
                    ? t("writing.aiSidebar.unfavorite")
                    : t("writing.aiSidebar.favorite")
                }
              >
                <IconButton
                  variant="ghost"
                  color={task.isFavorited ? "amber" : "gray"}
                  size="1"
                  onClick={(e) => handleToggleFavorite(task, e)}
                  style={{
                    width: "24px",
                    height: "24px",
                    color: task.isFavorited ? "var(--amber-9)" : "var(--gray-9)",
                  }}
                >
                  <Star
                    size={14}
                    fill={task.isFavorited ? "currentColor" : "none"}
                  />
                </IconButton>
              </Tooltip>
            </Flex>
          </Flex>
        </Box>
      ))}
    </Box>
  );
}
