import {
  Box,
  Button,
  Dialog,
  Flex,
  IconButton,
  Separator,
  Text,
  TextArea,
  TextField,
  Tooltip,
} from "@radix-ui/themes";
import type { Editor } from "@tiptap/react";
import {
  Bold,
  Code,
  CornerDownLeft,
  FileSearch,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link,
  List,
  ListChecks,
  ListOrdered,
  Pilcrow,
  Quote,
  Redo,
  Save,
  Search,
  Strikethrough,
  Superscript,
  Terminal,
  Undo,
  Underline as UnderlineIcon,
  type LucideIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  getParagraphIndentAction,
  getParagraphOutdentAction,
  getSmartQuoteInsertion,
  isParagraphIndented,
} from "./editor-toolbar-actions";
import { getMaxFootnoteNumberFromDoc, getNextFootnoteLabelFromDoc } from "./markdown-footnote";
import type { MarkdownSourceToolbarAdapter } from "./markdown-source-commands";
import { LabeledSelect, type SelectOption } from "./select";
import { Spinner } from "./spinner";
import { StepperNumberInput } from "./stepper-number-input";

import "./editor-toolbar.css";

export interface EditorToolbarExtraAction {
  id: string;
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}

export interface EditorToolbarProps {
  editor: Editor | null;
  onSave: (isManualSave?: boolean) => void;
  isSaving?: boolean;
  hasChanges?: boolean;
  isAgentLocked?: boolean;
  onLockedAction?: () => void;
  onOpenFind?: () => void;
  onOpenReplace?: () => void;
  extraActions?: EditorToolbarExtraAction[];
  toolbarPrefix?: React.ReactNode;
  toolbarActions?: EditorToolbarActions;
  showMarkdownTools?: boolean;
  showChapterTools?: boolean;
  showHistoryActions?: boolean;
  sourceAdapter?: MarkdownSourceToolbarAdapter;
}

export type EditorToolbarPlacement = "left-end" | "right-start" | "right-end";
export type EditorToolbarActions = (placement: EditorToolbarPlacement) => React.ReactNode;

interface ToolbarButtonProps {
  icon: React.ReactNode;
  label: string;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
}

interface HeadingOptionDefinition {
  value: string;
  labelKey: string;
  icon: LucideIcon;
}

interface PendingLinkSelection {
  from: number;
  to: number;
  isLinkActive: boolean;
}

const HEADING_OPTION_DEFINITIONS: HeadingOptionDefinition[] = [
  { value: "paragraph", labelKey: "editor.paragraph", icon: Pilcrow },
  { value: "1", labelKey: "editor.heading1", icon: Heading1 },
  { value: "2", labelKey: "editor.heading2", icon: Heading2 },
  { value: "3", labelKey: "editor.heading3", icon: Heading3 },
  { value: "4", labelKey: "editor.heading4", icon: Heading4 },
  { value: "5", labelKey: "editor.heading5", icon: Heading5 },
  { value: "6", labelKey: "editor.heading6", icon: Heading6 },
];

const MAX_TASK_ITEM_DEPTH = 3;
const MOBILE_VIEWPORT_QUERY = "(max-width: 767px)";
const MOBILE_KEYBOARD_HEIGHT_THRESHOLD = 150;

const CHAPTER_PUNCTUATION_DEFINITIONS = [
  { id: "comma", symbol: "，", labelKey: "editor.quickPunctuationComma" },
  { id: "period", symbol: "。", labelKey: "editor.quickPunctuationPeriod" },
  { id: "exclamation", symbol: "！", labelKey: "editor.quickPunctuationExclamation" },
  { id: "question", symbol: "？", labelKey: "editor.quickPunctuationQuestion" },
  { id: "colon", symbol: "：", labelKey: "editor.quickPunctuationColon" },
  { id: "semicolon", symbol: "；", labelKey: "editor.quickPunctuationSemicolon" },
  { id: "singleQuote", symbol: "‘", labelKey: "editor.quickPunctuationSingleQuote" },
  { id: "leftQuote", symbol: "“", labelKey: "editor.quickPunctuationLeftQuote" },
] as const;

function getTaskItemDepth(editor: Editor) {
  const { $from } = editor.state.selection;
  let depth = 0;

  for (let level = $from.depth; level > 0; level -= 1) {
    if ($from.node(level).type.name === "taskItem") depth += 1;
  }

  return depth;
}

function ToolbarButton({
  icon,
  label,
  disabled = false,
  active = false,
  onClick,
}: ToolbarButtonProps) {
  return (
    <Tooltip
      content={label}
      disableHoverableContent
    >
      <IconButton
        variant="ghost"
        color="gray"
        highContrast
        size="2"
        type="button"
        disabled={disabled}
        onClick={onClick}
        aria-label={label}
        aria-pressed={active}
        onMouseDown={(event) => event.preventDefault()}
        data-active={active}
      >
        {icon}
      </IconButton>
    </Tooltip>
  );
}

interface LinkInputDialogProps {
  open: boolean;
  initialHref: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (href: string) => void;
}

function LinkInputDialog({ open, initialHref, onOpenChange, onSubmit }: LinkInputDialogProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const [href, setHref] = useState(initialHref);

  useEffect(() => {
    if (open) setHref(initialHref);
  }, [initialHref, open]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(href);
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={onOpenChange}
    >
      <Dialog.Content maxWidth="420px">
        <Dialog.Title>{t("editor.linkDialogTitle")}</Dialog.Title>
        <Dialog.Description
          size="2"
          color="gray"
        >
          {t("editor.linkDialogDescription")}
        </Dialog.Description>

        <form onSubmit={handleSubmit}>
          <Flex
            direction="column"
            gap="2"
            mt="4"
          >
            <Text
              as="label"
              htmlFor={inputId}
              size="2"
              weight="medium"
            >
              {t("editor.linkUrlLabel")}
            </Text>
            <TextField.Root
              id={inputId}
              autoFocus
              value={href}
              placeholder={t("editor.linkUrlPlaceholder")}
              onChange={(event) => setHref(event.target.value)}
            />
          </Flex>

          <Flex
            justify="end"
            gap="3"
            mt="5"
          >
            <Button
              type="button"
              variant="soft"
              color="gray"
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button type="submit">{t("common.confirm")}</Button>
          </Flex>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

interface FootnoteInputDialogProps {
  open: boolean;
  isEditing: boolean;
  initialLabel: string;
  initialContent: string;
  maxNumber: number;
  onOpenChange: (open: boolean) => void;
  onSubmit: (label: string, content: string) => void;
}

function FootnoteInputDialog({
  open,
  isEditing,
  initialLabel,
  initialContent,
  maxNumber,
  onOpenChange,
  onSubmit,
}: FootnoteInputDialogProps) {
  const { t } = useTranslation();
  const labelInputId = useId();
  const contentInputId = useId();
  const safeMax = Math.max(1, maxNumber);
  const parseInitialNumber = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed)) return 1;
    return Math.min(safeMax, Math.max(1, parsed));
  };
  const [labelNumber, setLabelNumber] = useState<string>(() =>
    String(parseInitialNumber(initialLabel)),
  );
  const [content, setContent] = useState(initialContent);

  useEffect(() => {
    if (open) {
      setLabelNumber(String(parseInitialNumber(initialLabel)));
      setContent(initialContent);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialContent, initialLabel, open, safeMax]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = Number.parseInt(labelNumber, 10);
    const trimmedContent = content.trim();
    if (!Number.isFinite(parsed) || !trimmedContent) return;
    const clamped = Math.min(safeMax, Math.max(1, Math.round(parsed)));
    onSubmit(String(clamped), trimmedContent);
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={onOpenChange}
    >
      <Dialog.Content maxWidth="420px">
        <Dialog.Title>
          {t(isEditing ? "editor.footnoteDialogEditTitle" : "editor.footnoteDialogTitle")}
        </Dialog.Title>
        <Dialog.Description
          size="2"
          color="gray"
        >
          {t(
            isEditing ? "editor.footnoteDialogEditDescription" : "editor.footnoteDialogDescription",
          )}
        </Dialog.Description>

        <form onSubmit={handleSubmit}>
          <Flex
            direction="column"
            gap="3"
            mt="4"
          >
            <Flex
              direction="column"
              gap="2"
            >
              <Text
                as="label"
                htmlFor={labelInputId}
                size="2"
                weight="medium"
              >
                {t("editor.footnoteLabelField")}
              </Text>
              <StepperNumberInput
                id={labelInputId}
                value={labelNumber}
                min={1}
                max={safeMax}
                step={1}
                width={96}
                onChange={setLabelNumber}
                onCommit={(nextVal) => setLabelNumber(String(nextVal))}
                increaseAriaLabel={t("editor.footnoteLabelField")}
                decreaseAriaLabel={t("editor.footnoteLabelField")}
              />
            </Flex>
            <Flex
              direction="column"
              gap="2"
            >
              <Text
                as="label"
                htmlFor={contentInputId}
                size="2"
                weight="medium"
              >
                {t("editor.footnoteContentField")}
              </Text>
              <TextArea
                id={contentInputId}
                autoFocus
                rows={3}
                value={content}
                placeholder={t("editor.footnoteContentPlaceholder")}
                onChange={(event) => setContent(event.target.value)}
              />
            </Flex>
          </Flex>

          <Flex
            justify="end"
            gap="3"
            mt="5"
          >
            <Button
              type="button"
              variant="soft"
              color="gray"
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="submit"
              disabled={!labelNumber.trim() || !content.trim()}
            >
              {t("common.confirm")}
            </Button>
          </Flex>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function getEditorToolbarSnapshotKey(
  editor: Editor,
  showMarkdownTools: boolean,
  showChapterTools: boolean,
  canUndo: boolean,
  canRedo: boolean,
): string {
  const activeListItemType = showMarkdownTools
    ? editor.isActive("taskItem")
      ? "taskItem"
      : "listItem"
    : "listItem";
  const taskItemDepth =
    showMarkdownTools && activeListItemType === "taskItem" ? getTaskItemDepth(editor) : 0;
  const headingValue = editor.isActive("heading")
    ? String(editor.getAttributes("heading").level)
    : "paragraph";
  const isSelectionEmpty = editor.state.selection.empty;
  const isLinkActive = editor.isActive("link");
  const isCurrentParagraphIndented = showChapterTools
    ? isParagraphIndented(
        editor.state.doc.textBetween(
          editor.state.selection.$from.start(),
          editor.state.selection.$from.end(),
        ),
      )
    : false;
  const canIndentListItem =
    showMarkdownTools &&
    (activeListItemType !== "taskItem" || taskItemDepth < MAX_TASK_ITEM_DEPTH) &&
    editor.can().sinkListItem(activeListItemType);
  const canOutdentListItem = showMarkdownTools && editor.can().liftListItem(activeListItemType);

  return [
    headingValue,
    canUndo ? 1 : 0,
    canRedo ? 1 : 0,
    canIndentListItem ? 1 : 0,
    canOutdentListItem ? 1 : 0,
    editor.isActive("bold") ? 1 : 0,
    editor.isActive("italic") ? 1 : 0,
    editor.isActive("strike") ? 1 : 0,
    editor.isActive("underline") ? 1 : 0,
    editor.isActive("code") ? 1 : 0,
    editor.isActive("blockquote") ? 1 : 0,
    editor.isActive("codeBlock") ? 1 : 0,
    isLinkActive ? 1 : 0,
    isSelectionEmpty ? 1 : 0,
    editor.isActive("footnoteReference") ? 1 : 0,
    editor.isActive("bulletList") ? 1 : 0,
    editor.isActive("orderedList") ? 1 : 0,
    editor.isActive("taskList") ? 1 : 0,
    isCurrentParagraphIndented ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleBold().run() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleItalic().run() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleStrike().run() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleUnderline().run() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleCode().run() ? 1 : 0,
    showMarkdownTools && editor.can().toggleBlockquote() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleCodeBlock().run() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleBulletList().run() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleOrderedList().run() ? 1 : 0,
    showMarkdownTools && editor.can().chain().focus().toggleTaskList().run() ? 1 : 0,
  ].join("|");
}

export const EditorToolbar = memo(function EditorToolbar({
  editor,
  onSave,
  isSaving,
  hasChanges,
  isAgentLocked = false,
  onLockedAction,
  onOpenFind,
  onOpenReplace,
  extraActions,
  toolbarPrefix,
  toolbarActions,
  showMarkdownTools = false,
  showChapterTools = false,
  showHistoryActions = true,
  sourceAdapter,
}: EditorToolbarProps) {
  const { t } = useTranslation();

  const [canUndo, setCanUndo] = useState(() => editor?.can().undo() ?? false);
  const [canRedo, setCanRedo] = useState(() => editor?.can().redo() ?? false);
  const [, setToolbarSnapshotKey] = useState(() =>
    editor && !sourceAdapter
      ? getEditorToolbarSnapshotKey(
          editor,
          showMarkdownTools,
          showChapterTools,
          editor.can().undo(),
          editor.can().redo(),
        )
      : "",
  );
  const hasSourceAdapter = Boolean(sourceAdapter);
  const [isLinkDialogOpen, setIsLinkDialogOpen] = useState(false);
  const [linkDialogHref, setLinkDialogHref] = useState("");
  const [isFootnoteDialogOpen, setIsFootnoteDialogOpen] = useState(false);
  const [isFootnoteDialogEditing, setIsFootnoteDialogEditing] = useState(false);
  const [footnoteDialogLabel, setFootnoteDialogLabel] = useState("1");
  const [footnoteDialogContent, setFootnoteDialogContent] = useState("");
  const [footnoteDialogMaxNumber, setFootnoteDialogMaxNumber] = useState(1);
  const pendingFootnotePosRef = useRef<{
    from: number;
    to: number;
    oldLabel?: string;
  } | null>(null);
  const [leftScrollState, setLeftScrollState] = useState({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  });
  const [mobileToolbarState, setMobileToolbarState] = useState(() => ({
    isMobileViewport:
      typeof window !== "undefined" && window.matchMedia(MOBILE_VIEWPORT_QUERY).matches,
    isKeyboardOpen: false,
  }));
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const pendingLinkSelectionRef = useRef<PendingLinkSelection | null>(null);
  const largestViewportHeightRef = useRef<number | null>(null);

  const syncMobileKeyboardGeometry = useCallback(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || typeof window === "undefined") return;

    const visualViewport = window.visualViewport;
    const isKeyboardOpen = toolbar.dataset.mobileKeyboardOpen === "true";
    const keyboardInset =
      isKeyboardOpen && visualViewport
        ? Math.max(0, window.innerHeight - visualViewport.offsetTop - visualViewport.height)
        : 0;

    toolbar.style.setProperty("--editor-toolbar-keyboard-bottom", `${keyboardInset}px`);
    toolbar.parentElement?.style.setProperty(
      "--editor-mobile-keyboard-inset",
      `${keyboardInset}px`,
    );
  }, []);

  const updateMobileToolbarState = useCallback(() => {
    if (typeof window === "undefined") return;

    const isMobileViewport = window.matchMedia(MOBILE_VIEWPORT_QUERY).matches;
    const visualViewport = window.visualViewport;
    const viewportHeight = visualViewport?.height ?? window.innerHeight;
    const largestViewportHeight = Math.max(
      largestViewportHeightRef.current ?? viewportHeight,
      viewportHeight,
    );
    largestViewportHeightRef.current = largestViewportHeight;
    const keyboardHeight = largestViewportHeight - viewportHeight;
    const isKeyboardOpen = isMobileViewport && keyboardHeight >= MOBILE_KEYBOARD_HEIGHT_THRESHOLD;

    setMobileToolbarState({ isMobileViewport, isKeyboardOpen });
  }, []);

  const updateUndoRedoState = useCallback(() => {
    if (!editor || hasSourceAdapter) return;
    const nextCanUndo = editor.can().undo();
    const nextCanRedo = editor.can().redo();
    setCanUndo((prev) => (prev === nextCanUndo ? prev : nextCanUndo));
    setCanRedo((prev) => (prev === nextCanRedo ? prev : nextCanRedo));
    const nextSnapshotKey = getEditorToolbarSnapshotKey(
      editor,
      showMarkdownTools,
      showChapterTools,
      nextCanUndo,
      nextCanRedo,
    );
    setToolbarSnapshotKey((prev) => (prev === nextSnapshotKey ? prev : nextSnapshotKey));
  }, [editor, hasSourceAdapter, showChapterTools, showMarkdownTools]);

  useEffect(() => {
    if (!editor || hasSourceAdapter) return;

    // ProseMirror emits `transaction` for every state change, including selection updates.
    editor.on("transaction", updateUndoRedoState);
    updateUndoRedoState();
    return () => {
      editor.off("transaction", updateUndoRedoState);
    };
  }, [editor, hasSourceAdapter, updateUndoRedoState]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    largestViewportHeightRef.current = null;
    const mediaQuery = window.matchMedia(MOBILE_VIEWPORT_QUERY);
    const visualViewport = window.visualViewport;
    const handleOrientationChange = () => {
      largestViewportHeightRef.current = null;
      updateMobileToolbarState();
    };

    window.addEventListener("resize", updateMobileToolbarState);
    window.addEventListener("orientationchange", handleOrientationChange);
    mediaQuery.addEventListener("change", updateMobileToolbarState);
    visualViewport?.addEventListener("resize", updateMobileToolbarState);

    let frameId: number | null = null;
    const scheduleMobileKeyboardGeometry = () => {
      if (frameId !== null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        syncMobileKeyboardGeometry();
      });
    };

    visualViewport?.addEventListener("resize", scheduleMobileKeyboardGeometry);
    visualViewport?.addEventListener("scroll", scheduleMobileKeyboardGeometry);
    window.addEventListener("scroll", scheduleMobileKeyboardGeometry, { passive: true });

    updateMobileToolbarState();
    syncMobileKeyboardGeometry();

    return () => {
      window.removeEventListener("resize", updateMobileToolbarState);
      window.removeEventListener("orientationchange", handleOrientationChange);
      mediaQuery.removeEventListener("change", updateMobileToolbarState);
      visualViewport?.removeEventListener("resize", updateMobileToolbarState);
      visualViewport?.removeEventListener("resize", scheduleMobileKeyboardGeometry);
      visualViewport?.removeEventListener("scroll", scheduleMobileKeyboardGeometry);
      window.removeEventListener("scroll", scheduleMobileKeyboardGeometry);
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [syncMobileKeyboardGeometry, updateMobileToolbarState]);

  useEffect(() => {
    if (!editor) return;

    const handleEditorFocus = () => updateMobileToolbarState();
    const handleEditorBlur = () => updateMobileToolbarState();
    editor.on("focus", handleEditorFocus);
    editor.on("blur", handleEditorBlur);

    return () => {
      editor.off("focus", handleEditorFocus);
      editor.off("blur", handleEditorBlur);
    };
  }, [editor, updateMobileToolbarState]);

  useLayoutEffect(() => {
    syncMobileKeyboardGeometry();
  }, [
    mobileToolbarState.isKeyboardOpen,
    mobileToolbarState.isMobileViewport,
    syncMobileKeyboardGeometry,
  ]);

  useLayoutEffect(() => {
    if (!mobileToolbarState.isKeyboardOpen || typeof document === "undefined") return;

    const documentElement = document.documentElement;
    documentElement.dataset.editorKeyboardOpen = "true";
    return () => {
      delete documentElement.dataset.editorKeyboardOpen;
    };
  }, [mobileToolbarState.isKeyboardOpen]);

  const updateLeftScrollState = useCallback(() => {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea) return;
    const maxScrollLeft = Math.max(scrollArea.scrollWidth - scrollArea.clientWidth, 0);
    setLeftScrollState({
      hasOverflow: maxScrollLeft > 1,
      canScrollLeft: scrollArea.scrollLeft > 1,
      canScrollRight: maxScrollLeft - scrollArea.scrollLeft > 1,
    });
  }, []);

  useEffect(() => {
    const scrollArea = scrollAreaRef.current;
    const scrollContent = scrollContentRef.current;
    if (!scrollArea) return;

    updateLeftScrollState();
    if (typeof ResizeObserver === "undefined") return;

    const resizeObserver = new ResizeObserver(updateLeftScrollState);
    resizeObserver.observe(scrollArea);
    if (scrollContent) resizeObserver.observe(scrollContent);

    return () => resizeObserver.disconnect();
  }, [editor, showChapterTools, showMarkdownTools, updateLeftScrollState]);

  const handleToolbarWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    const scrollArea = event.currentTarget;
    if (
      scrollArea.scrollWidth <= scrollArea.clientWidth ||
      Math.abs(event.deltaY) <= Math.abs(event.deltaX)
    ) {
      return;
    }

    scrollArea.scrollLeft += event.deltaY;
    event.preventDefault();
  }, []);

  const handleToolbarPointerDownCapture = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch" && event.pointerType !== "pen") return;

      const target = event.target;
      if (target instanceof Node && !toolbarRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-editor-plugin-action]")) return;
      if (target instanceof Element && target.closest(".select-trigger--icon")) return;

      event.preventDefault();
      editor?.view.dom.focus({ preventScroll: true });
    },
    [editor],
  );

  const handleToolbarSelectPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch" && event.pointerType !== "pen") return;

      const target = event.target;
      if (
        !(target instanceof Element) ||
        !toolbarRef.current?.contains(target) ||
        !target.closest(".select-trigger--icon")
      )
        return;

      event.preventDefault();
      editor?.view.dom.focus({ preventScroll: true });
    },
    [editor],
  );

  const handleHeadingSelectContentFocusCapture = useCallback(() => {
    if (!mobileToolbarState.isKeyboardOpen) return;
    editor?.view.dom.focus({ preventScroll: true });
  }, [editor, mobileToolbarState.isKeyboardOpen]);

  const handleHeadingSelectCloseAutoFocus = useCallback(
    (event: Event) => {
      if (!mobileToolbarState.isKeyboardOpen) return;

      event.preventDefault();
      editor?.view.dom.focus({ preventScroll: true });
    },
    [editor, mobileToolbarState.isKeyboardOpen],
  );

  const handleHeadingSelectTouch = useCallback(() => {
    editor?.view.dom.focus({ preventScroll: true });
  }, [editor]);

  const runEditorAction = useCallback(
    (action: () => boolean | void) => {
      if (isAgentLocked) {
        onLockedAction?.();
        return;
      }
      action();
    },
    [isAgentLocked, onLockedAction],
  );

  const headingOptions: SelectOption[] = HEADING_OPTION_DEFINITIONS.map(
    ({ value, labelKey, icon: Icon }) => ({
      value,
      label: t(labelKey),
      prefix: (
        <Icon
          className="editor-toolbar__heading-icon"
          size={18}
          aria-hidden="true"
        />
      ),
    }),
  );

  const headingValue = sourceAdapter
    ? sourceAdapter.headingValue
    : editor?.isActive("heading")
      ? String(editor.getAttributes("heading").level)
      : "paragraph";
  const activeListItemType =
    showMarkdownTools && editor?.isActive("taskItem") ? "taskItem" : "listItem";
  const taskItemDepth =
    editor && showMarkdownTools && activeListItemType === "taskItem" ? getTaskItemDepth(editor) : 0;
  const canIndentListItem = sourceAdapter
    ? showMarkdownTools
    : Boolean(
        editor &&
        showMarkdownTools &&
        (activeListItemType !== "taskItem" || taskItemDepth < MAX_TASK_ITEM_DEPTH) &&
        editor.can().sinkListItem(activeListItemType),
      );
  const canOutdentListItem = sourceAdapter
    ? showMarkdownTools
    : Boolean(editor && showMarkdownTools && editor.can().liftListItem(activeListItemType));
  const effectiveCanUndo = sourceAdapter
    ? !isAgentLocked && sourceAdapter.canUndo
    : Boolean(editor) && canUndo;
  const effectiveCanRedo = sourceAdapter
    ? !isAgentLocked && sourceAdapter.canRedo
    : Boolean(editor) && canRedo;
  const isBoldActive = sourceAdapter
    ? sourceAdapter.activeMarks.bold
    : Boolean(editor?.isActive("bold"));
  const isItalicActive = sourceAdapter
    ? sourceAdapter.activeMarks.italic
    : Boolean(editor?.isActive("italic"));
  const isStrikeActive = sourceAdapter
    ? sourceAdapter.activeMarks.strike
    : Boolean(editor?.isActive("strike"));
  const isUnderlineActive = sourceAdapter
    ? sourceAdapter.activeMarks.underline
    : Boolean(editor?.isActive("underline"));
  const isCodeActive = sourceAdapter
    ? sourceAdapter.activeMarks.code
    : Boolean(editor?.isActive("code"));
  const isBlockquoteActive = sourceAdapter
    ? sourceAdapter.activeMarks.blockquote
    : Boolean(editor?.isActive("blockquote"));
  const isCodeBlockActive = sourceAdapter
    ? sourceAdapter.activeMarks.codeBlock
    : Boolean(editor?.isActive("codeBlock"));
  const isLinkActive = sourceAdapter
    ? sourceAdapter.activeMarks.link
    : Boolean(editor?.isActive("link"));
  const isFootnoteActive = sourceAdapter
    ? sourceAdapter.activeMarks.footnote
    : Boolean(editor?.isActive("footnoteReference"));
  const isBulletListActive = sourceAdapter
    ? sourceAdapter.activeMarks.bulletList
    : Boolean(editor?.isActive("bulletList"));
  const isOrderedListActive = sourceAdapter
    ? sourceAdapter.activeMarks.orderedList
    : Boolean(editor?.isActive("orderedList"));
  const isTaskListActive = sourceAdapter
    ? sourceAdapter.activeMarks.taskList
    : Boolean(editor?.isActive("taskList"));
  const sourceLinkContext = sourceAdapter?.getLinkContext();
  const isLinkRemoveOnly = sourceAdapter
    ? Boolean(sourceLinkContext?.isLinkActive && !sourceLinkContext.hasSelection)
    : Boolean(editor && editor.isActive("link") && editor.state.selection.empty);
  const isLinkDisabled = sourceAdapter
    ? isAgentLocked
    : isAgentLocked || !editor || (editor.state.selection.empty && !editor.isActive("link"));
  const isCurrentParagraphIndented =
    editor && showChapterTools
      ? isParagraphIndented(
          editor.state.doc.textBetween(
            editor.state.selection.$from.start(),
            editor.state.selection.$from.end(),
          ),
        )
      : false;
  const canIndentParagraph = Boolean(editor) && showChapterTools && !isCurrentParagraphIndented;
  const canOutdentParagraph = Boolean(editor) && showChapterTools && isCurrentParagraphIndented;
  const handleHeadingChange = (value: string) => {
    runEditorAction(() => {
      if (sourceAdapter) {
        sourceAdapter.setHeading(value);
        return true;
      }
      if (!editor) return false;

      if (value === "paragraph") {
        return editor.chain().focus().setParagraph().run();
      }

      const level = Number(value);
      if (!Number.isInteger(level) || level < 1 || level > 6) return false;
      return editor
        .chain()
        .focus()
        .setHeading({ level: level as 1 | 2 | 3 | 4 | 5 | 6 })
        .run();
    });
  };

  const handleParagraphIndent = () => {
    runEditorAction(() => {
      if (!editor) return false;
      const action = getParagraphIndentAction(editor.state.selection.$from.start());
      return editor
        .chain()
        .focus()
        .insertContentAt({ from: action.from, to: action.to }, action.text)
        .run();
    });
  };

  const handleParagraphOutdent = () => {
    runEditorAction(() => {
      if (!editor) return false;
      const { $from } = editor.state.selection;
      const paragraphStart = $from.start();
      const paragraphText = editor.state.doc.textBetween(paragraphStart, $from.end());
      const action = getParagraphOutdentAction(paragraphStart, paragraphText);
      if (!action) return false;

      return editor
        .chain()
        .focus()
        .insertContentAt({ from: action.from, to: action.to }, action.text)
        .run();
    });
  };

  const handleParagraphBreak = () => {
    runEditorAction(() => (editor ? editor.chain().focus().splitBlock().run() : false));
  };

  const handleChapterPunctuation = (symbol: string) => {
    runEditorAction(() => {
      if (!editor) return false;
      if (symbol !== "“") {
        return editor.chain().focus().insertContent(symbol).run();
      }

      const { from } = editor.state.selection;
      const insertion = getSmartQuoteInsertion(editor.state.doc.textBetween(0, from));
      const cursorPosition = from + insertion.cursorOffset;
      return editor
        .chain()
        .focus()
        .insertContent(insertion.text)
        .setTextSelection({ from: cursorPosition, to: cursorPosition })
        .run();
    });
  };

  const handleLinkClick = () => {
    if (isAgentLocked) {
      onLockedAction?.();
      return;
    }

    if (sourceAdapter) {
      if (sourceAdapter.toggleLinkInline) {
        sourceAdapter.toggleLinkInline();
        return;
      }
      const linkContext = sourceAdapter.getLinkContext();
      if (linkContext.isLinkActive && !linkContext.hasSelection) {
        sourceAdapter.applyLink("");
        return;
      }
      setLinkDialogHref(linkContext.initialHref);
      setIsLinkDialogOpen(true);
      return;
    }

    if (!editor) return;

    const selection = editor.state.selection;
    const isEditorLinkActive = editor.isActive("link");
    if (selection.empty) {
      if (!isEditorLinkActive) return;
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      return;
    }

    pendingLinkSelectionRef.current = {
      from: selection.from,
      to: selection.to,
      isLinkActive: isEditorLinkActive,
    };
    setLinkDialogHref((editor.getAttributes("link").href as string | undefined) ?? "");
    setIsLinkDialogOpen(true);
  };

  const handleLinkDialogSubmit = (value: string) => {
    if (isAgentLocked) {
      onLockedAction?.();
      return;
    }

    if (sourceAdapter) {
      sourceAdapter.applyLink(value);
      setIsLinkDialogOpen(false);
      return;
    }

    if (!editor) return;

    const pendingSelection = pendingLinkSelectionRef.current;
    if (!pendingSelection) return;

    const href = value.trim();
    const chain = editor
      .chain()
      .focus()
      .setTextSelection({ from: pendingSelection.from, to: pendingSelection.to });
    if (pendingSelection.isLinkActive) chain.extendMarkRange("link");
    if (href) chain.setLink({ href }).run();
    else chain.unsetLink().run();

    pendingLinkSelectionRef.current = null;
    setIsLinkDialogOpen(false);
  };

  const handleLinkDialogOpenChange = (open: boolean) => {
    setIsLinkDialogOpen(open);
    if (!open) pendingLinkSelectionRef.current = null;
  };

  const handleFootnoteClick = () => {
    if (isAgentLocked) {
      onLockedAction?.();
      return;
    }

    if (sourceAdapter) {
      if (sourceAdapter.insertFootnoteInline) {
        sourceAdapter.insertFootnoteInline();
        return;
      }
      const ctx = sourceAdapter.getFootnoteContext();
      setIsFootnoteDialogEditing(ctx.isEditing);
      setFootnoteDialogLabel(ctx.initialLabel);
      setFootnoteDialogContent(ctx.initialContent);
      setFootnoteDialogMaxNumber(ctx.maxNumber);
      setIsFootnoteDialogOpen(true);
      return;
    }

    if (!editor) return;

    const { selection, doc } = editor.state;
    const maxNumber = Math.max(1, getMaxFootnoteNumberFromDoc(doc) + 1);
    const { $from } = selection;
    let refDepth: number | null = null;
    for (let depth = $from.depth; depth > 0; depth -= 1) {
      if ($from.node(depth).type.name === "footnoteReference") {
        refDepth = depth;
        break;
      }
    }

    if (refDepth !== null) {
      const refNode = $from.node(refDepth);
      const existingLabel =
        (refNode.textContent || String(refNode.attrs.label ?? "1")).trim() || "1";
      let existingContent = "";
      doc.descendants((node) => {
        if (
          node.type.name === "footnoteDefinition" &&
          String(node.attrs.label ?? "") === existingLabel
        ) {
          existingContent = node.textContent.trim();
          return false;
        }
        return undefined;
      });
      pendingFootnotePosRef.current = {
        from: $from.before(refDepth),
        to: $from.after(refDepth),
        oldLabel: existingLabel,
      };
      setIsFootnoteDialogEditing(true);
      setFootnoteDialogLabel(existingLabel);
      setFootnoteDialogContent(existingContent);
      setFootnoteDialogMaxNumber(maxNumber);
      setIsFootnoteDialogOpen(true);
      return;
    }

    pendingFootnotePosRef.current = { from: selection.from, to: selection.to };
    setIsFootnoteDialogEditing(false);
    setFootnoteDialogLabel(getNextFootnoteLabelFromDoc(doc));
    setFootnoteDialogContent("");
    setFootnoteDialogMaxNumber(maxNumber);
    setIsFootnoteDialogOpen(true);
  };

  const handleFootnoteDialogSubmit = (label: string, content: string) => {
    if (isAgentLocked) {
      onLockedAction?.();
      return;
    }

    if (sourceAdapter) {
      sourceAdapter.insertFootnote(label, content);
      setIsFootnoteDialogOpen(false);
      return;
    }

    if (!editor) return;

    const pendingPos = pendingFootnotePosRef.current;
    const targetFrom = pendingPos?.from ?? editor.state.selection.from;
    const targetTo = pendingPos?.to ?? editor.state.selection.to;
    const oldLabel = pendingPos?.oldLabel;

    const parsedDoc = content ? editor.markdown?.parse(content) : null;
    const firstParagraph = parsedDoc?.content?.find((node) => node.type === "paragraph");
    const inlineContent =
      firstParagraph?.content && firstParagraph.content.length > 0
        ? firstParagraph.content
        : content
          ? [{ type: "text", text: content }]
          : [];

    const refNode = editor.schema.nodeFromJSON({
      type: "footnoteReference",
      attrs: { label },
      content: [{ type: "text", text: label }],
    });
    const nextDefNode = editor.schema.nodeFromJSON({
      type: "footnoteDefinition",
      attrs: { label },
      ...(inlineContent.length > 0 ? { content: inlineContent } : {}),
    });

    const tr = editor.state.tr;
    tr.replaceWith(targetFrom, targetTo, refNode);

    let existingDefPos: number | null = null;
    let existingDefSize = 0;
    let oldDefPos: number | null = null;
    let oldDefSize = 0;
    let remainingOldRefs = 0;

    tr.doc.descendants((node, pos) => {
      if (node.type.name === "footnoteReference" && oldLabel && oldLabel !== label) {
        const refLabel = (node.textContent || String(node.attrs.label ?? "")).trim();
        if (refLabel === oldLabel) {
          remainingOldRefs += 1;
        }
        return;
      }
      if (node.type.name === "footnoteDefinition") {
        const defLabel = String(node.attrs.label ?? "");
        if (defLabel === label && existingDefPos === null) {
          existingDefPos = pos;
          existingDefSize = node.nodeSize;
        } else if (oldLabel && oldLabel !== label && defLabel === oldLabel && oldDefPos === null) {
          oldDefPos = pos;
          oldDefSize = node.nodeSize;
        }
      }
    });

    if (existingDefPos !== null) {
      if (inlineContent.length > 0) {
        tr.replaceWith(existingDefPos, existingDefPos + existingDefSize, nextDefNode);
      }
    } else if (oldDefPos !== null && remainingOldRefs === 0) {
      tr.replaceWith(oldDefPos, oldDefPos + oldDefSize, nextDefNode);
    } else {
      tr.insert(tr.doc.content.size, nextDefNode);
    }

    editor.view.dispatch(tr);
    editor.view.focus();

    pendingFootnotePosRef.current = null;
    setIsFootnoteDialogOpen(false);
  };

  const handleFootnoteDialogOpenChange = (open: boolean) => {
    setIsFootnoteDialogOpen(open);
    if (!open) pendingFootnotePosRef.current = null;
  };

  const toolbar = (
    <Box
      ref={toolbarRef}
      className="editor-toolbar"
      data-mobile-sidebar-swipe-ignore="true"
      data-mobile-viewport={mobileToolbarState.isMobileViewport}
      data-mobile-keyboard-open={mobileToolbarState.isKeyboardOpen}
      onPointerDownCapture={handleToolbarPointerDownCapture}
      onPointerDown={handleToolbarSelectPointerDown}
      py="2"
      px="6"
    >
      <Flex
        className="editor-toolbar__layout"
        gap="1"
        align="center"
      >
        <Box
          className="editor-toolbar__scroll-container"
          data-can-scroll-left={leftScrollState.canScrollLeft}
          data-can-scroll-right={leftScrollState.canScrollRight}
        >
          <Box
            ref={scrollAreaRef}
            className="editor-toolbar__scroll-area"
            onWheel={handleToolbarWheel}
            onScroll={updateLeftScrollState}
          >
            <Flex
              ref={scrollContentRef}
              className="editor-toolbar__content"
              gap="1"
              align="center"
              justify="start"
            >
              {toolbarPrefix}

              {extraActions?.map((action) => (
                <ToolbarButton
                  key={action.id}
                  icon={action.icon}
                  label={action.label}
                  onClick={action.onClick}
                />
              ))}

              {showChapterTools && (
                <>
                  {CHAPTER_PUNCTUATION_DEFINITIONS.map(({ id, symbol, labelKey }) => (
                    <ToolbarButton
                      key={id}
                      icon={
                        <span
                          className="editor-toolbar__symbol"
                          data-symbol={id}
                          aria-hidden="true"
                        >
                          {symbol}
                        </span>
                      }
                      label={t(labelKey)}
                      disabled={isAgentLocked || !editor}
                      onClick={() => handleChapterPunctuation(symbol)}
                    />
                  ))}

                  <ToolbarButton
                    icon={<IndentIncrease size={18} />}
                    label={t("editor.quickIndent")}
                    disabled={isAgentLocked || !canIndentParagraph}
                    onClick={handleParagraphIndent}
                  />
                  <ToolbarButton
                    icon={<IndentDecrease size={18} />}
                    label={t("editor.quickOutdent")}
                    disabled={isAgentLocked || !canOutdentParagraph}
                    onClick={handleParagraphOutdent}
                  />
                  <ToolbarButton
                    icon={<CornerDownLeft size={18} />}
                    label={t("editor.quickNewline")}
                    disabled={isAgentLocked || !editor}
                    onClick={handleParagraphBreak}
                  />
                </>
              )}

              {showMarkdownTools && (
                <>
                  <LabeledSelect
                    value={headingValue}
                    options={headingOptions}
                    onChange={handleHeadingChange}
                    disabled={isAgentLocked || (!sourceAdapter && !editor)}
                    variant="icon"
                    triggerAriaLabel={t("editor.heading")}
                    onContentFocusCapture={handleHeadingSelectContentFocusCapture}
                    onContentCloseAutoFocus={handleHeadingSelectCloseAutoFocus}
                    keepFocusOnTouch={mobileToolbarState.isKeyboardOpen}
                    onTouchTrigger={handleHeadingSelectTouch}
                    preventContentFocus={mobileToolbarState.isKeyboardOpen}
                  />

                  <ToolbarButton
                    icon={<Bold size={18} />}
                    label={t(isBoldActive ? "editor.removeBold" : "editor.bold")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleBold().run()))
                    }
                    active={isBoldActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleBold()
                          : editor?.chain().focus().toggleBold().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<Italic size={18} />}
                    label={t(isItalicActive ? "editor.removeItalic" : "editor.italic")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleItalic().run()))
                    }
                    active={isItalicActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleItalic()
                          : editor?.chain().focus().toggleItalic().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<Strikethrough size={18} />}
                    label={t("editor.strikethrough")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleStrike().run()))
                    }
                    active={isStrikeActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleStrike()
                          : editor?.chain().focus().toggleStrike().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<UnderlineIcon size={18} />}
                    label={t(isUnderlineActive ? "editor.removeUnderline" : "editor.underline")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleUnderline().run()))
                    }
                    active={isUnderlineActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleUnderline()
                          : editor?.chain().focus().toggleUnderline().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<Code size={18} />}
                    label={t("editor.inlineCode")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleCode().run()))
                    }
                    active={isCodeActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleCode()
                          : editor?.chain().focus().toggleCode().run(),
                      )
                    }
                  />

                  <ToolbarButton
                    icon={<Quote size={18} />}
                    label={t("editor.quote")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter && (!editor || !editor.can().toggleBlockquote()))
                    }
                    active={isBlockquoteActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleBlockquote()
                          : editor?.chain().focus().toggleBlockquote().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<Terminal size={18} />}
                    label={t("editor.codeBlock")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleCodeBlock().run()))
                    }
                    active={isCodeBlockActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleCodeBlock()
                          : editor?.chain().focus().toggleCodeBlock().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<Link size={18} />}
                    label={t(isLinkRemoveOnly ? "editor.removeLink" : "editor.link")}
                    disabled={isLinkDisabled}
                    active={isLinkActive}
                    onClick={handleLinkClick}
                  />
                  <ToolbarButton
                    icon={<Superscript size={18} />}
                    label={t(isFootnoteActive ? "editor.editFootnote" : "editor.insertFootnote")}
                    disabled={isAgentLocked || (!sourceAdapter && !editor)}
                    active={isFootnoteActive}
                    onClick={handleFootnoteClick}
                  />

                  <ToolbarButton
                    icon={<List size={18} />}
                    label={t("editor.unorderedList")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleBulletList().run()))
                    }
                    active={isBulletListActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleBulletList()
                          : editor?.chain().focus().toggleBulletList().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<ListOrdered size={18} />}
                    label={t("editor.orderedList")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleOrderedList().run()))
                    }
                    active={isOrderedListActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleOrderedList()
                          : editor?.chain().focus().toggleOrderedList().run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<ListChecks size={18} />}
                    label={t("editor.taskList")}
                    disabled={
                      isAgentLocked ||
                      (!sourceAdapter &&
                        (!editor || !editor.can().chain().focus().toggleTaskList().run()))
                    }
                    active={isTaskListActive}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.toggleTaskList()
                          : editor?.chain().focus().toggleTaskList().run(),
                      )
                    }
                  />

                  <ToolbarButton
                    icon={<IndentIncrease size={18} />}
                    label={t("editor.indent")}
                    disabled={isAgentLocked || !canIndentListItem}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.indent()
                          : editor?.chain().focus().sinkListItem(activeListItemType).run(),
                      )
                    }
                  />
                  <ToolbarButton
                    icon={<IndentDecrease size={18} />}
                    label={t("editor.outdent")}
                    disabled={isAgentLocked || !canOutdentListItem}
                    onClick={() =>
                      runEditorAction(() =>
                        sourceAdapter
                          ? sourceAdapter.outdent()
                          : editor?.chain().focus().liftListItem(activeListItemType).run(),
                      )
                    }
                  />
                </>
              )}
              {onOpenFind && (
                <ToolbarButton
                  icon={<Search size={18} />}
                  label={t("editor.quickFind")}
                  disabled={!editor && !sourceAdapter}
                  onClick={onOpenFind}
                />
              )}
              {onOpenReplace && (
                <ToolbarButton
                  icon={<FileSearch size={18} />}
                  label={t("editor.quickReplace")}
                  disabled={!editor && !sourceAdapter}
                  onClick={onOpenReplace}
                />
              )}
              {toolbarActions?.("left-end")}
              <Flex
                className="editor-toolbar__right"
                gap="1"
                align="center"
              >
                {(showMarkdownTools || showChapterTools) && leftScrollState.hasOverflow && (
                  <Separator
                    className="editor-toolbar__divider"
                    orientation="vertical"
                    size="1"
                  />
                )}

                <Flex
                  className="editor-toolbar__actions"
                  gap="1"
                  align="center"
                >
                  {toolbarActions?.("right-start")}
                  {showHistoryActions && (
                    <>
                      <ToolbarButton
                        icon={<Undo size={18} />}
                        label={t("editor.undo")}
                        disabled={!effectiveCanUndo}
                        onClick={() =>
                          runEditorAction(() =>
                            sourceAdapter
                              ? sourceAdapter.undo()
                              : editor?.chain().focus().undo().run(),
                          )
                        }
                      />
                      <ToolbarButton
                        icon={<Redo size={18} />}
                        label={t("editor.redo")}
                        disabled={!effectiveCanRedo}
                        onClick={() =>
                          runEditorAction(() =>
                            sourceAdapter
                              ? sourceAdapter.redo()
                              : editor?.chain().focus().redo().run(),
                          )
                        }
                      />
                    </>
                  )}

                  <ToolbarButton
                    icon={isSaving ? <Spinner size={18} /> : <Save size={18} />}
                    label={t("editor.save")}
                    disabled={isSaving || !hasChanges}
                    onClick={() => runEditorAction(() => onSave(true))}
                  />
                  {toolbarActions?.("right-end")}
                </Flex>
              </Flex>
            </Flex>
          </Box>
        </Box>

        <LinkInputDialog
          open={isLinkDialogOpen}
          initialHref={linkDialogHref}
          onOpenChange={handleLinkDialogOpenChange}
          onSubmit={handleLinkDialogSubmit}
        />

        <FootnoteInputDialog
          open={isFootnoteDialogOpen}
          isEditing={isFootnoteDialogEditing}
          initialLabel={footnoteDialogLabel}
          initialContent={footnoteDialogContent}
          maxNumber={footnoteDialogMaxNumber}
          onOpenChange={handleFootnoteDialogOpenChange}
          onSubmit={handleFootnoteDialogSubmit}
        />
      </Flex>
    </Box>
  );

  return toolbar;
});
