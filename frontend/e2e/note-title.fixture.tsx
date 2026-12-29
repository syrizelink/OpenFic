import { Theme } from "@radix-ui/themes";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import * as Y from "yjs";

import { AppShellContext } from "@/features/app-shell/components/app-shell-context";
import { NoteEditor } from "@/features/writing/components/note-editor";

const shell = {
  isMobile: false,
  isSidebarOpen: false,
  isSettingsOpen: false,
  openSidebar() {},
  closeSidebar() {},
  toggleSidebar() {},
  openSettings() {},
  closeSettings() {},
  appendToAssistant() {},
  getIsAssistantSidebarOpen: () => false,
  getAssistantSidebarElement: () => null,
  openAssistantSidebar() {},
  closeAssistantSidebar() {},
  registerAssistantSidebarHost() {},
  clearAssistantSidebarHost() {},
};

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const root = createRoot(document.getElementById("root")!);

Object.assign(window, {
  noteCollaboration: {
    document: new Y.Doc(),
    status: "synced",
    hasPendingChanges: false,
    syncVersion: 0,
    isReadOnly: false,
    flush() {},
    reconnect() {},
    dismissError() {},
  },
});

function render(scrollTop: number) {
  root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Theme>
          <AppShellContext.Provider value={shell}>
            <NoteEditor
              noteId="note1"
              scrollTop={scrollTop}
              isActive
            />
          </AppShellContext.Provider>
        </Theme>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

window.addEventListener("rerender-note", () => flushSync(() => render(1)));
window.addEventListener("unmount-note", () => root.unmount());
render(0);
