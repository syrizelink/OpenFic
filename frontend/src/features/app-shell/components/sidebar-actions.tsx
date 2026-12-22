import { IconButton, Tooltip, DropdownMenu } from "@radix-ui/themes";
import { Languages, Moon, Settings, Sun, SunMoon } from "lucide-react";
import { motion } from "motion/react";

import type { ThemeMode } from "@/lib/theme";

import { SIDEBAR_ICON_SIZE, sidebarActionButtonStyle } from "./app-sidebar.constants";

interface SidebarActionsProps {
  appearance: "light" | "dark";
  themeMode: ThemeMode;
  isExpanded: boolean;
  shouldAnimateTheme: boolean;
  languageLabel: string;
  settingsLabel: string;
  toggleThemeLabel: string;
  themeTooltip: string;
  languages: Array<{ code: string; name: string }>;
  currentLanguage: string;
  onLanguageChange: (language: string) => void;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
}

export function SidebarActions({
  appearance,
  themeMode,
  isExpanded,
  shouldAnimateTheme,
  languageLabel,
  settingsLabel,
  toggleThemeLabel,
  themeTooltip,
  languages,
  currentLanguage,
  onLanguageChange,
  onToggleTheme,
  onOpenSettings,
}: SidebarActionsProps) {
  const tooltipSide = isExpanded ? "top" : "right";

  return (
    <div
      className="app-sidebar-actions"
      data-expanded={isExpanded ? "true" : "false"}
    >
      <div
        className="app-sidebar-actions__item"
        data-slot-index="0"
      >
        <DropdownMenu.Root>
          <Tooltip
            content={languageLabel}
            side={tooltipSide}
          >
            <DropdownMenu.Trigger>
              <IconButton
                variant="ghost"
                color="gray"
                size="2"
                className="app-sidebar-action-button"
                aria-label={languageLabel}
                style={sidebarActionButtonStyle}
              >
                <Languages
                  size={SIDEBAR_ICON_SIZE}
                  color="currentColor"
                />
              </IconButton>
            </DropdownMenu.Trigger>
          </Tooltip>
          <DropdownMenu.Content side={tooltipSide}>
            {languages.map((lang) => (
              <DropdownMenu.Item
                key={lang.code}
                onSelect={() => onLanguageChange(lang.code)}
              >
                {lang.name}
                {currentLanguage === lang.code && " ✓"}
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Root>
      </div>

      <div
        className="app-sidebar-actions__item"
        data-slot-index="1"
      >
        <Tooltip
          side={tooltipSide}
          content={themeTooltip}
        >
          <IconButton
            variant="ghost"
            color="gray"
            size="2"
            className="app-sidebar-action-button"
            onClick={onToggleTheme}
            aria-label={toggleThemeLabel}
            style={sidebarActionButtonStyle}
          >
            <motion.div
              key={shouldAnimateTheme ? `${themeMode}:${appearance}` : "static"}
              initial={shouldAnimateTheme ? { rotate: -90, opacity: 0 } : false}
              animate={{ rotate: 0, opacity: 1 }}
              transition={{ duration: 0.2 }}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {themeMode === "system" ? (
                <SunMoon
                  size={SIDEBAR_ICON_SIZE}
                  color="currentColor"
                />
              ) : themeMode === "light" ? (
                <Moon
                  size={SIDEBAR_ICON_SIZE}
                  color="currentColor"
                />
              ) : (
                <Sun
                  size={SIDEBAR_ICON_SIZE}
                  color="currentColor"
                />
              )}
            </motion.div>
          </IconButton>
        </Tooltip>
      </div>

      <div
        className="app-sidebar-actions__item"
        data-slot-index="2"
      >
        <Tooltip
          content={settingsLabel}
          side={tooltipSide}
        >
          <IconButton
            variant="ghost"
            color="gray"
            size="2"
            className="app-sidebar-action-button"
            onClick={onOpenSettings}
            aria-label={settingsLabel}
            style={sidebarActionButtonStyle}
          >
            <Settings
              size={SIDEBAR_ICON_SIZE}
              color="currentColor"
            />
          </IconButton>
        </Tooltip>
      </div>
    </div>
  );
}
