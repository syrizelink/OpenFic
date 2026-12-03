import type { ReactNode } from "react";

import type { useEditorSidebarControls } from "./editor-sidebar-controls";

import "./editor-sidebar-controls.css";

export function EditorSidebarPanelContent({
  children,
  controls,
}: {
  children: ReactNode;
  controls: ReturnType<typeof useEditorSidebarControls>;
}) {
  return (
    <div
      ref={controls.contentRef}
      className="editor-sidebar-panel-content"
      style={{ width: controls.isLeftTransitioning ? controls.leftWidth : undefined }}
    >
      {children}
    </div>
  );
}
