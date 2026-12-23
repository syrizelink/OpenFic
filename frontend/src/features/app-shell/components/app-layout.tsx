import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Outlet } from "react-router";

import { ChangelogDialog } from "@/components";
import type { AssistantSidebarHandle } from "@/features/assistant";
import { PluginOverlays } from "@/features/plugins/plugin-overlays";
import { PluginRuntime } from "@/features/plugins/plugin-runtime";
import { SettingsDialog } from "@/features/settings";
import type { SettingsDialogRoute } from "@/features/settings/lib/settings-route";
import type { ThemeMode, ThemeSettings } from "@/lib/theme";

import { AppShellContext, AssistantSidebarVisibilityContext } from "./app-shell-context";
import { AppSidebar } from "./app-sidebar";
import {
  clearAssistantSidebarHost as clearAssistantSidebarHostState,
  registerAssistantSidebarHost as registerAssistantSidebarHostState,
  type AssistantSidebarHostRegistration,
  type AssistantSidebarHostState,
} from "./assistant-sidebar-host-state";
import {
  clearAssistantSidebarPosition,
  syncAssistantSidebarPosition,
} from "./assistant-sidebar-position";

import "./app-layout.css";
import { RightSidebar } from "./right-sidebar";
import { StatusBar } from "./status-bar";

const ASSISTANT_SIDEBAR_OPEN_KEY = "openfic.assistant.sidebarOpen";
const CHANGELOG_LAST_SEEN_VERSION_KEY = "openfic.changelog.lastSeenVersion";

function getReleaseChangelogForVersion(version: string): ReleaseChangelogEntry | null {
  const changelog = __OPENFIC_CHANGELOG__;
  if (!changelog || changelog.version !== version.replace(/^v/, "")) return null;
  return changelog;
}

function shouldShowChangelogForVersion(version: string): boolean {
  try {
    return window.localStorage.getItem(CHANGELOG_LAST_SEEN_VERSION_KEY) !== version;
  } catch {
    return false;
  }
}

function markChangelogVersionSeen(version: string): void {
  try {
    window.localStorage.setItem(CHANGELOG_LAST_SEEN_VERSION_KEY, version);
  } catch {
    // Skip persistence when browser storage is unavailable.
  }
}

interface AppLayoutProps {
  appearance: "light" | "dark";
  themeMode: ThemeMode;
  version: string;
  onThemeModeChange: (themeMode: ThemeMode) => void;
  onThemeSettingsChange: (settings: ThemeSettings) => void;
  onThemePreviewChange: (settings: ThemeSettings) => void;
  onToggleTheme: () => void;
}

export function AppLayout({
  appearance,
  themeMode,
  version,
  onThemeModeChange,
  onThemeSettingsChange,
  onThemePreviewChange,
  onToggleTheme,
}: AppLayoutProps) {
  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 768);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsRoute, setSettingsRoute] = useState<SettingsDialogRoute | undefined>(undefined);
  const releaseChangelog = useMemo(() => getReleaseChangelogForVersion(version), [version]);
  const [isChangelogOpen, setIsChangelogOpen] = useState(false);
  const hasCheckedChangelogRef = useRef(false);
  const [assistantSidebarHost, setAssistantSidebarHost] =
    useState<AssistantSidebarHostState | null>(null);
  const [isAssistantSidebarOpen, setIsAssistantSidebarOpen] = useState(() => {
    try {
      const saved = window.localStorage.getItem(ASSISTANT_SIDEBAR_OPEN_KEY);
      if (saved === "true") return true;
      if (saved === "false") return false;
    } catch {
      // Use the responsive default when browser storage is unavailable.
    }
    return window.innerWidth >= 768;
  });
  const layoutRootRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const isDesktopSidebarExpandedRef = useRef(false);
  const assistantSidebarRef = useRef<AssistantSidebarHandle | null>(null);
  const assistantSidebarContainerRef = useRef<HTMLDivElement | null>(null);
  const assistantSidebarProjectIdRef = useRef<string | null>(null);
  const isAssistantSidebarOpenRef = useRef(isAssistantSidebarOpen);
  isAssistantSidebarOpenRef.current = isAssistantSidebarOpen;
  const getIsAssistantSidebarOpen = useCallback(() => isAssistantSidebarOpenRef.current, []);
  const getAssistantSidebarElement = useCallback(() => assistantSidebarContainerRef.current, []);
  const handleSidebarWidthChange = useCallback((width: number) => {
    layoutRootRef.current?.style.setProperty("--app-sidebar-width", `${width}px`);
  }, []);
  const isAssistantSidebarVisible = Boolean(assistantSidebarHost?.isActive);
  const syncBackgroundInert = useCallback(
    (desktopExpanded: boolean, assistantVisible: boolean, assistantOpen: boolean) => {
      if (contentRef.current) {
        contentRef.current.inert = desktopExpanded;
      }
      if (assistantSidebarContainerRef.current) {
        assistantSidebarContainerRef.current.inert =
          desktopExpanded || !assistantVisible || !assistantOpen;
      }
    },
    [],
  );
  const handleDesktopExpandedChange = useCallback(
    (expanded: boolean) => {
      isDesktopSidebarExpandedRef.current = expanded;
      syncBackgroundInert(expanded, isAssistantSidebarVisible, isAssistantSidebarOpenRef.current);
    },
    [isAssistantSidebarVisible, syncBackgroundInert],
  );
  useLayoutEffect(() => {
    syncBackgroundInert(
      isDesktopSidebarExpandedRef.current,
      isAssistantSidebarVisible,
      isAssistantSidebarOpen,
    );
  }, [isAssistantSidebarOpen, isAssistantSidebarVisible, syncBackgroundInert]);

  useEffect(() => {
    if (hasCheckedChangelogRef.current) return;
    hasCheckedChangelogRef.current = true;
    if (!releaseChangelog) return;
    if (!shouldShowChangelogForVersion(releaseChangelog.version)) return;
    markChangelogVersionSeen(releaseChangelog.version);
    setIsChangelogOpen(true);
  }, [releaseChangelog]);

  useEffect(() => {
    try {
      window.localStorage.setItem(ASSISTANT_SIDEBAR_OPEN_KEY, String(isAssistantSidebarOpen));
    } catch {
      // The sidebar remains usable when browser storage is unavailable.
    }
  }, [isAssistantSidebarOpen]);

  useEffect(() => {
    function handleResize() {
      const nextIsMobile = window.innerWidth < 768;
      setIsMobile(nextIsMobile);

      if (!nextIsMobile) {
        setIsSidebarOpen(false);
      }
      if (nextIsMobile && !isMobile) setIsAssistantSidebarOpen(false);
    }

    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [isMobile]);

  const registerAssistantSidebarHost = useCallback(
    (registration: AssistantSidebarHostRegistration) => {
      setAssistantSidebarHost((current) =>
        registerAssistantSidebarHostState(current, registration),
      );
    },
    [],
  );

  const clearAssistantSidebarHost = useCallback((id: string) => {
    setAssistantSidebarHost((current) => clearAssistantSidebarHostState(current, id));
  }, []);

  const appendToAssistant = useCallback((markup: string) => {
    assistantSidebarRef.current?.appendToComposer(markup);
  }, []);

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.event === "assistant.fill") {
        setIsAssistantSidebarOpen(true);
        window.setTimeout(() => appendToAssistant(detail.data.text), 100);
      }
    };
    window.addEventListener("openfic:plugin-event", listener);
    return () => window.removeEventListener("openfic:plugin-event", listener);
  }, [appendToAssistant]);

  const openAssistantSidebar = useCallback(() => setIsAssistantSidebarOpen(true), []);
  const closeAssistantSidebar = useCallback(() => setIsAssistantSidebarOpen(false), []);

  useLayoutEffect(() => {
    const host = assistantSidebarHost?.host;
    if (!host || assistantSidebarHost.isMobileOverlay) {
      const sidebar = assistantSidebarContainerRef.current;
      if (sidebar) clearAssistantSidebarPosition(sidebar);
      return;
    }

    let frameId: number | null = null;
    const updateBounds = () => {
      const sidebar = assistantSidebarContainerRef.current;
      if (!sidebar || sidebar.dataset.animating === "true") return;
      syncAssistantSidebarPosition(sidebar, host);
      if (host.getBoundingClientRect().width > 0 || frameId !== null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        const nextSidebar = assistantSidebarContainerRef.current;
        if (nextSidebar && nextSidebar.dataset.animating !== "true") {
          syncAssistantSidebarPosition(nextSidebar, host);
        }
      });
    };
    const resizeObserver = new ResizeObserver(updateBounds);
    resizeObserver.observe(host);
    window.addEventListener("resize", updateBounds);
    updateBounds();
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", updateBounds);
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [assistantSidebarHost?.host, assistantSidebarHost?.isMobileOverlay]);

  useLayoutEffect(() => {
    const projectId = assistantSidebarHost?.projectId;
    if (projectId && assistantSidebarProjectIdRef.current !== projectId) {
      if (assistantSidebarProjectIdRef.current && isMobile) setIsAssistantSidebarOpen(false);
      assistantSidebarProjectIdRef.current = projectId;
    }
  }, [assistantSidebarHost?.projectId, isMobile]);

  const contextValue = useMemo(
    () => ({
      isMobile,
      isSidebarOpen,
      isSettingsOpen,
      openSidebar: () => setIsSidebarOpen(true),
      closeSidebar: () => setIsSidebarOpen(false),
      toggleSidebar: () => setIsSidebarOpen((prev) => !prev),
      openSettings: (route?: SettingsDialogRoute) => {
        setSettingsRoute(route);
        setIsSettingsOpen(true);
      },
      closeSettings: () => setIsSettingsOpen(false),
      appendToAssistant,
      getIsAssistantSidebarOpen,
      getAssistantSidebarElement,
      openAssistantSidebar,
      closeAssistantSidebar,
      registerAssistantSidebarHost,
      clearAssistantSidebarHost,
    }),
    [
      appendToAssistant,
      closeAssistantSidebar,
      clearAssistantSidebarHost,
      getAssistantSidebarElement,
      getIsAssistantSidebarOpen,
      isMobile,
      isSettingsOpen,
      isSidebarOpen,
      openAssistantSidebar,
      registerAssistantSidebarHost,
    ],
  );

  return (
    <AppShellContext.Provider value={contextValue}>
      <AssistantSidebarVisibilityContext.Provider value={isAssistantSidebarOpen}>
        <PluginRuntime />
        <PluginOverlays />
        <div
          ref={layoutRootRef}
          className="app-layout-root"
        >
          <div className="app-layout-body">
            <AppSidebar
              appearance={appearance}
              themeMode={themeMode}
              onToggleTheme={onToggleTheme}
              onSidebarWidthChange={handleSidebarWidthChange}
              onDesktopExpandedChange={handleDesktopExpandedChange}
            />

            <div
              ref={contentRef}
              className="app-layout-content"
            >
              <Outlet />
            </div>
            {assistantSidebarHost ? (
              <div
                ref={assistantSidebarContainerRef}
                className="app-layout-assistant-sidebar"
                hidden={!isAssistantSidebarVisible}
                inert={!isAssistantSidebarVisible || !isAssistantSidebarOpen}
                data-active={isAssistantSidebarVisible}
                data-mobile-overlay={String(assistantSidebarHost.isMobileOverlay)}
                data-open={String(isAssistantSidebarOpen)}
              >
                <RightSidebar
                  key={assistantSidebarHost.projectId}
                  ref={assistantSidebarRef}
                  projectId={assistantSidebarHost.projectId}
                  isActive={isAssistantSidebarVisible}
                  getIsOpen={getIsAssistantSidebarOpen}
                  onStateChange={
                    assistantSidebarHost.isActive ? assistantSidebarHost.onStateChange : undefined
                  }
                  onOpenMentionChapter={
                    assistantSidebarHost.isActive
                      ? assistantSidebarHost.onOpenMentionChapter
                      : undefined
                  }
                  onJumpToToolTarget={
                    assistantSidebarHost.isActive
                      ? assistantSidebarHost.onJumpToToolTarget
                      : undefined
                  }
                />
              </div>
            ) : null}
          </div>

          <StatusBar version={version} />

          <SettingsDialog
            themeMode={themeMode}
            onThemeModeChange={onThemeModeChange}
            onThemeSettingsChange={onThemeSettingsChange}
            onThemePreviewChange={onThemePreviewChange}
            open={isSettingsOpen}
            onOpenChange={setIsSettingsOpen}
            route={settingsRoute}
          />

          {releaseChangelog ? (
            <ChangelogDialog
              changelog={releaseChangelog}
              open={isChangelogOpen}
              onOpenChange={setIsChangelogOpen}
            />
          ) : null}
        </div>
      </AssistantSidebarVisibilityContext.Provider>
    </AppShellContext.Provider>
  );
}
