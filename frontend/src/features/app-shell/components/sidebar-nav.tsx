import { Box, Flex, Text, Tooltip } from "@radix-ui/themes";
import type { ReactNode } from "react";
import { Link } from "react-router";

import "./sidebar-nav.css";
import {
  SIDEBAR_ICON_SIZE,
  SIDEBAR_ITEM_HEIGHT,
  type AppSidebarNavItem,
} from "./app-sidebar.constants";

interface SidebarNavProps {
  items: AppSidebarNavItem[];
  isExpanded: boolean;
  onNavigate?: () => void;
}

export function SidebarDivider({
  isExpanded,
  inPopover = false,
}: {
  isExpanded: boolean;
  inPopover?: boolean;
}) {
  return (
    <Box
      className="app-sidebar-divider"
      data-popover={inPopover || undefined}
      data-expanded={isExpanded ? "true" : "false"}
      aria-hidden="true"
    >
      <div className="app-sidebar-divider__line" />
    </Box>
  );
}

interface SidebarNavItemProps extends Omit<AppSidebarNavItem, "icon"> {
  icon: ReactNode;
  isExpanded: boolean;
  onNavigate?: () => void;
}

export function SidebarNavItem({
  href,
  label,
  active,
  icon,
  isExpanded,
  onNavigate,
}: SidebarNavItemProps) {
  const expanded = isExpanded ? "true" : "false";

  const content = (
    <div
      className="app-sidebar-nav-item"
      data-active={active ? "true" : "false"}
      data-expanded={expanded}
      style={{ height: SIDEBAR_ITEM_HEIGHT }}
    >
      <div
        className="app-sidebar-nav-item__icon-box"
        style={{
          width: SIDEBAR_ITEM_HEIGHT,
          height: SIDEBAR_ITEM_HEIGHT,
        }}
      >
        {icon}
      </div>
      <div
        className="app-sidebar-nav-item__label"
        data-expanded={expanded}
      >
        <Text
          size="2"
          weight={active ? "bold" : "medium"}
        >
          {label}
        </Text>
      </div>
    </div>
  );

  return (
    <Box width="100%">
      <Tooltip
        content={label}
        side="right"
        open={isExpanded ? false : undefined}
      >
        <Link
          to={href}
          aria-label={label}
          aria-current={active ? "page" : undefined}
          className="app-sidebar-nav-link"
          style={{ display: "block", width: isExpanded ? "100%" : SIDEBAR_ITEM_HEIGHT }}
          onClick={onNavigate}
        >
          {content}
        </Link>
      </Tooltip>
    </Box>
  );
}

export function SidebarNav({ items, isExpanded, onNavigate }: SidebarNavProps) {
  return (
    <Flex
      direction="column"
      align="center"
      gap="1"
      width="100%"
    >
      {items.map(({ icon: Icon, ...item }) => (
        <SidebarNavItem
          key={item.href}
          {...item}
          icon={
            <Icon
              size={SIDEBAR_ICON_SIZE}
              color="currentColor"
              className="app-sidebar-nav-item__icon"
            />
          }
          isExpanded={isExpanded}
          onNavigate={onNavigate}
        />
      ))}
    </Flex>
  );
}
