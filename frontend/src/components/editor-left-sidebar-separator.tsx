import { memo } from "react";
import { Separator } from "react-resizable-panels";

import { useLeftSidebarOpen, type EditorSidebarControls } from "./editor-sidebar-controls";

export const EditorLeftSidebarSeparator = memo(function EditorLeftSidebarSeparator({
  controls,
  className,
}: {
  controls: EditorSidebarControls;
  className: string;
}) {
  const isLeftOpen = useLeftSidebarOpen(controls);
  return (
    <Separator
      className={className}
      disabled={!isLeftOpen}
    />
  );
});
