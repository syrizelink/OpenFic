/**
 * Shared Components Module
 *
 * Shared UI components that are not feature-specific.
 */

export { ConfirmDialog } from "./confirm-dialog";
export { ChangelogDialog } from "./changelog-dialog";
export type { ChangelogDialogProps } from "./changelog-dialog";
export { PromptChainDialog } from "./prompt-chain-dialog";
export type { PromptChainDialogEntry } from "./prompt-chain-dialog";
export { toast } from "./toast";
export { Toaster } from "./toaster";
export { ContextMenu } from "./context-menu";
export type { ContextMenuItem, ContextMenuPosition } from "./context-menu";
export { LabeledSelect, SearchableSelect, SimpleSelect } from "./select";
export type { SelectOption, LabeledSelectProps, SearchableSelectProps } from "./select";
export { AutocompletePopover } from "./autocomplete-popover";
export type { AutocompleteItem, AutocompletePopoverProps } from "./autocomplete-popover";
export { GlobalLoading } from "./global-loading";
export { AppCrashFallback } from "./app-crash-fallback";
export { Spinner } from "./spinner";
export type { SpinnerProps } from "./spinner";
export { PanelLayoutLoading } from "./panel-layout-loading";
export { ModelIdSelect } from "./model-id-select";
export type { ModelIdSelectOption } from "./model-id-select";
export { getModelValue } from "./model-id-select";
export { ProviderIdSelect } from "./provider-id-select";
export type { ProviderIdSelectProps } from "./provider-id-select";
export { ReasoningEffortSelect } from "./reasoning-effort-select";
export type { ReasoningEffortSelectProps } from "./reasoning-effort-select";
export { StreamingMarkdown } from "./streaming-markdown";
export { CircularProgress } from "./circular-progress";
export { MarkdownEditor, MarkdownEditorLoading } from "./markdown-editor";
export type {
  EditorScrollRequest,
  MarkdownEditorController,
  MarkdownEditorProps,
  MarkdownEditorSelection,
} from "./markdown-editor";
export { CollaborationErrorOverlay } from "./collaboration-error-overlay";
export type { CollaborationErrorOverlayProps } from "./collaboration-error-overlay";
export { EditorToolbar } from "./editor-toolbar";
export type { EditorToolbarProps, EditorToolbarExtraAction } from "./editor-toolbar";
export { TitleInput } from "./title-input";
export type { TitleInputProps } from "./title-input";
export { createMarkdownEditorExtensions } from "./markdown-editor-config";
export type { MarkdownEditorExtensionsOptions } from "./markdown-editor-config";
export { createEditorShortcuts } from "./editor-shortcuts";
export type { EditorShortcutCallbacks } from "./editor-shortcuts";
export { ContentSearchPopover } from "./content-search-popover";
export type { ContentSearchMatch, ContentSearchResultItem } from "./content-search-popover";
export { ProjectSelectField } from "./project-select-field";
export type { ProjectSelectFieldProps } from "./project-select-field";
export { MultiSelectField } from "./multi-select-field";
export type { MultiSelectFieldProps, MultiSelectOption } from "./multi-select-field";
export { UnitTextField } from "./unit-text-field";
export type { UnitTextFieldProps } from "./unit-text-field";
export { StepperNumberInput } from "./stepper-number-input";
export type { StepperNumberInputProps } from "./stepper-number-input";
export { InfoTooltip } from "./info-tooltip";
export { Tabs } from "./tabs";
export type { TabsListProps } from "./tabs-list";
export { SegmentedControl } from "./segmented-control";
export type {
  SegmentedControlItemProps,
  SegmentedControlRootProps,
  SegmentedControlSize,
} from "./segmented-control";
