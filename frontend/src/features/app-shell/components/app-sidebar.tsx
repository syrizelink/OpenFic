import { Flex } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { ChartNoAxesCombined, Globe, LibraryBig, UserRound, Workflow } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useParams } from "react-router";

import { toast } from "@/components";
import { useMobileSidebarSwipe } from "@/hooks/use-mobile-sidebar-swipe";
import { saveLanguagePreference, supportedLanguages, type LanguageCode } from "@/i18n";
import { apiClient, fetchProject } from "@/lib/api-client";
import {
  getRecentProjects,
  openRecentProject,
  removeRecentProject,
  removeRecentProjectByProjectId,
} from "@/lib/local-db";
import type { RecentProject } from "@/lib/recent-projects";
import type { ThemeMode } from "@/lib/theme";

import { useAppShell } from "./app-shell-context";
import { SIDEBAR_COLLAPSED_WIDTH, type AppSidebarNavItem } from "./app-sidebar.constants";
import { SidebarActions } from "./sidebar-actions";
import { SidebarBrand } from "./sidebar-brand";
import { SidebarDivider } from "./sidebar-nav";
import { SidebarNavigation } from "./sidebar-navigation";

interface AppSidebarProps {
  appearance: "light" | "dark";
  themeMode: ThemeMode;
  onToggleTheme: () => void;
  onSidebarWidthChange: (width: number) => void;
  onDesktopExpandedChange?: (expanded: boolean) => void;
}

export const AppSidebar = memo(function AppSidebar({
  appearance,
  themeMode,
  onToggleTheme,
  onSidebarWidthChange,
  onDesktopExpandedChange,
}: AppSidebarProps) {
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { projectId } = useParams<{ projectId: string }>();
  const { isMobile, isSidebarOpen, closeSidebar, openSettings } = useAppShell();
  const queryClient = useQueryClient();
  const mobileSidebarSwipeHandlers = useMobileSidebarSwipe({
    isEnabled: isMobile,
    isOpen: isSidebarOpen,
    onClose: closeSidebar,
  });
  const mobileSidebarBackdropSwipeHandlers = useMobileSidebarSwipe({
    isEnabled: isMobile,
    isOpen: isSidebarOpen,
    onClose: closeSidebar,
  });

  const [isExpanded, setIsExpanded] = useState(false);
  const [isLogoHovered, setIsLogoHovered] = useState(false);
  const [shouldAnimateTheme, setShouldAnimateTheme] = useState(false);
  const brandButtonRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusOnCollapseRef = useRef(false);
  const logoPointerInsideRef = useRef(false);
  const prevAppearanceRef = useRef(appearance);
  const prevThemeModeRef = useRef(themeMode);
  const prevPathnameRef = useRef(location.pathname);
  const lastOpenedProjectIdRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    onSidebarWidthChange(isMobile ? 0 : SIDEBAR_COLLAPSED_WIDTH);
  }, [isMobile, onSidebarWidthChange]);

  useEffect(() => {
    if (prevPathnameRef.current !== location.pathname) {
      if (isMobile && isSidebarOpen) closeSidebar();
      if (!isMobile && isExpanded) setIsExpanded(false);
    }

    prevPathnameRef.current = location.pathname;
  }, [closeSidebar, isExpanded, isMobile, isSidebarOpen, location.pathname]);

  useLayoutEffect(() => {
    onDesktopExpandedChange?.(!isMobile && isExpanded);
  }, [isExpanded, isMobile, onDesktopExpandedChange]);

  useLayoutEffect(
    () => () => {
      onDesktopExpandedChange?.(false);
    },
    [onDesktopExpandedChange],
  );

  useEffect(() => {
    if (isMobile || isExpanded || !restoreFocusOnCollapseRef.current) return;
    restoreFocusOnCollapseRef.current = false;
    brandButtonRef.current?.focus();
  }, [isExpanded, isMobile]);

  useEffect(() => {
    if (isMobile || !isExpanded) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        restoreFocusOnCollapseRef.current = true;
        setIsExpanded(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isExpanded, isMobile]);

  useEffect(() => {
    if (
      (prevAppearanceRef.current !== appearance || prevThemeModeRef.current !== themeMode) &&
      shouldAnimateTheme
    ) {
      const timer = setTimeout(() => {
        setShouldAnimateTheme(false);
      }, 300);
      return () => clearTimeout(timer);
    }
    prevAppearanceRef.current = appearance;
    prevThemeModeRef.current = themeMode;
  }, [appearance, shouldAnimateTheme, themeMode]);

  const { data: currentProject, error: currentProjectError } = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => fetchProject(projectId!),
    enabled: !!projectId,
  });

  const { data: recentProjects = [] } = useQuery({
    queryKey: ["recent-projects"],
    queryFn: getRecentProjects,
    staleTime: Infinity,
  });

  useEffect(() => {
    if (!projectId) lastOpenedProjectIdRef.current = null;
  }, [projectId]);

  useEffect(() => {
    if (!projectId || !axios.isAxiosError(currentProjectError)) return;
    if (currentProjectError.response?.status !== 404) return;

    void (async () => {
      await queryClient.cancelQueries({ queryKey: ["recent-projects"] });
      queryClient.setQueryData<RecentProject[]>(["recent-projects"], (projects) =>
        projects?.filter((project) => project.projectId !== projectId),
      );
      await removeRecentProjectByProjectId(projectId);
      toast.error(t("projects.projectUnavailable"));
      navigate("/", { replace: true });
    })();
  }, [currentProjectError, navigate, projectId, queryClient, t]);

  useEffect(() => {
    if (!currentProject || lastOpenedProjectIdRef.current === currentProject.id) return;

    lastOpenedProjectIdRef.current = currentProject.id;
    let isDiscarded = false;

    void openRecentProject(currentProject.id, currentProject.title).then((nextProjects) => {
      if (!nextProjects || isDiscarded || lastOpenedProjectIdRef.current !== currentProject.id)
        return;

      queryClient.setQueryData<RecentProject[]>(["recent-projects"], nextProjects);
    });

    return () => {
      isDiscarded = true;
    };
  }, [currentProject, queryClient]);

  const navItems = useMemo<AppSidebarNavItem[]>(() => {
    const pathname = location.pathname;
    const items: AppSidebarNavItem[] = [
      {
        label: t("topbar.projects"),
        href: "/",
        icon: LibraryBig,
        active: pathname === "/",
      },
      {
        label: t("topbar.workspace"),
        href: "/world-info",
        icon: Globe,
        active: pathname.startsWith("/world-info"),
      },
      {
        label: t("topbar.characters"),
        href: "/characters",
        icon: UserRound,
        active: pathname.startsWith("/characters"),
      },
      {
        label: t("topbar.promptChains"),
        href: "/prompt-chains",
        icon: Workflow,
        active: pathname.startsWith("/prompt-chains"),
      },
      {
        label: t("dashboard.title"),
        href: "/dashboard",
        icon: ChartNoAxesCombined,
        active: pathname.startsWith("/dashboard"),
      },
    ];

    return items;
  }, [location.pathname, t]);

  const handleLanguageChange = async (language: string) => {
    const nextLanguage = language as LanguageCode;
    i18n.changeLanguage(nextLanguage);
    saveLanguagePreference(nextLanguage);

    try {
      await apiClient.put("/settings", { language: nextLanguage });
    } catch (error) {
      console.error("Failed to sync language setting to server:", error);
    }
  };

  const handleThemeToggle = useCallback(() => {
    setShouldAnimateTheme(true);
    onToggleTheme();
  }, [onToggleTheme]);

  const toggleExpanded = useCallback(() => {
    if (isMobile) {
      closeSidebar();
      return;
    }

    logoPointerInsideRef.current = false;
    setIsLogoHovered(false);
    setIsExpanded((prev) => {
      if (prev) restoreFocusOnCollapseRef.current = true;
      return !prev;
    });
  }, [closeSidebar, isMobile]);

  const handleLogoPointerEnter = useCallback(() => {
    logoPointerInsideRef.current = true;
    if (!isExpanded) {
      setIsLogoHovered(true);
    }
  }, [isExpanded]);

  const handleLogoPointerLeave = useCallback(() => {
    logoPointerInsideRef.current = false;
    setIsLogoHovered(false);
  }, []);

  const handleLogoPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!isExpanded && logoPointerInsideRef.current) {
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        const isInside =
          event.clientX >= left &&
          event.clientX <= right &&
          event.clientY >= top &&
          event.clientY <= bottom;

        if (isInside && !isLogoHovered) {
          setIsLogoHovered(true);
        }
      }
    },
    [isExpanded, isLogoHovered],
  );

  const handleBackdropClick = useCallback(() => {
    if (isMobile) {
      closeSidebar();
      return;
    }

    logoPointerInsideRef.current = false;
    setIsLogoHovered(false);
    restoreFocusOnCollapseRef.current = true;
    setIsExpanded(false);
  }, [closeSidebar, isMobile]);

  const handleDismiss = useCallback(() => {
    if (isMobile) {
      closeSidebar();
      return;
    }

    logoPointerInsideRef.current = false;
    setIsLogoHovered(false);
    restoreFocusOnCollapseRef.current = false;
    setIsExpanded(false);
  }, [closeSidebar, isMobile]);

  const navigateToProjects = useCallback(() => {
    if (!isMobile) {
      restoreFocusOnCollapseRef.current = false;
      setIsExpanded(false);
    }
    navigate("/");
  }, [isMobile, navigate]);

  const handleOpenSettings = useCallback(() => {
    if (isMobile) {
      closeSidebar();
    } else {
      restoreFocusOnCollapseRef.current = false;
      setIsExpanded(false);
    }
    openSettings();
  }, [closeSidebar, isMobile, openSettings]);

  const handleRemoveRecentProject = useCallback(
    async (slot: number) => {
      const isRemoved = await removeRecentProject(slot);
      if (!isRemoved) return;

      queryClient.setQueryData<RecentProject[]>(["recent-projects"], (projects = []) =>
        projects.filter((project) => project.slot !== slot),
      );
    },
    [queryClient],
  );

  const isOverlayOpen = isMobile ? isSidebarOpen : isExpanded;

  return (
    <>
      <div
        {...(isMobile ? mobileSidebarBackdropSwipeHandlers : undefined)}
        className="app-sidebar-backdrop"
        data-open={isOverlayOpen ? "true" : "false"}
        aria-hidden="true"
        onClick={handleBackdropClick}
      />

      <div
        {...mobileSidebarSwipeHandlers}
        className={isMobile ? "app-sidebar mobile-sidebar-sheet" : "app-sidebar"}
        data-mobile={isMobile ? "true" : "false"}
        data-expanded={!isMobile && isExpanded ? "true" : "false"}
        data-open={isMobile ? String(isSidebarOpen) : undefined}
      >
        <Flex
          direction="column"
          height="100%"
          p="3"
        >
          <SidebarBrand
            isExpanded={isMobile || isExpanded}
            isHovered={isLogoHovered}
            brandButtonRef={brandButtonRef}
            expandLabel={t("topbar.expand")}
            projectsLabel={t("topbar.projects")}
            collapseLabel={t("topbar.collapse")}
            onToggleExpanded={toggleExpanded}
            onNavigateHome={navigateToProjects}
            onPointerEnter={handleLogoPointerEnter}
            onPointerLeave={handleLogoPointerLeave}
            onPointerMove={handleLogoPointerMove}
          />

          <SidebarDivider isExpanded={isMobile || isExpanded} />

          <SidebarNavigation
            items={navItems}
            isExpanded={isMobile || isExpanded}
            recentProjects={{
              projects: recentProjects,
              currentProjectId: projectId,
              ariaLabel: t("topbar.recentProjects"),
              closeLabel: t("common.close"),
              onRemove: handleRemoveRecentProject,
            }}
            onNavigate={handleDismiss}
          />

          <SidebarActions
            appearance={appearance}
            themeMode={themeMode}
            isExpanded={isMobile || isExpanded}
            shouldAnimateTheme={shouldAnimateTheme}
            languageLabel={t("topbar.language")}
            settingsLabel={t("topbar.settings")}
            toggleThemeLabel={t("topbar.toggleTheme")}
            themeTooltip={
              themeMode === "system"
                ? t("topbar.toggleLightMode")
                : themeMode === "light"
                  ? t("topbar.toggleDarkMode")
                  : t("topbar.toggleSystemMode")
            }
            languages={supportedLanguages.map((lang) => ({
              code: lang.code,
              name: lang.name,
            }))}
            currentLanguage={i18n.language}
            onLanguageChange={handleLanguageChange}
            onToggleTheme={handleThemeToggle}
            onOpenSettings={handleOpenSettings}
          />
        </Flex>
      </div>
      {!isMobile && (
        <div
          className="app-sidebar-border"
          data-expanded={isExpanded ? "true" : "false"}
          aria-hidden="true"
        />
      )}
    </>
  );
});
