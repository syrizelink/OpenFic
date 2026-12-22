import { useThemeContext } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";

import { apiClient, getApiBaseUrl } from "@/lib/api-client";

import "@/features/app-shell/components/status-bar.css";

import { pluginsQueryOptions, type InstalledPlugin, type PluginView } from "./api";
import { EditorPluginCommandButton } from "./editor-plugin-actions";
import { PluginIcon } from "./plugin-icon";
import { shouldRefreshPluginView } from "./plugin-refresh";

export type StatusBarSlot = "statusbar" | "editor.statusbar";

type StatusPart =
  | { type: "text"; text: string }
  | { type: "icon"; name: string }
  | { type: "asset"; path: string };

export function PluginStatusItems({
  slot = "statusbar",
  context,
  className,
}: {
  slot?: StatusBarSlot;
  context?: Record<string, unknown>;
  className?: string;
} = {}) {
  const { data: plugins = [] } = useQuery(pluginsQueryOptions);
  const entries = plugins
    .filter((plugin) => plugin.status === "enabled")
    .flatMap((plugin) =>
      plugin.views.filter((view) => view.slot === slot).map((view) => ({ plugin, view })),
    );
  if (!entries.length) return null;
  const contextKey = JSON.stringify(context ?? {});
  return (
    <div
      className={
        className ? `app-status-bar__plugin-items ${className}` : "app-status-bar__plugin-items"
      }
      data-plugin-slot={slot}
    >
      {entries.map(({ plugin, view }) => (
        <PluginStatusItem
          key={`${plugin.id}:${plugin.version}:${plugin.reload_revision}:${slot}:${view.id}:${contextKey}`}
          plugin={plugin}
          view={view}
          slot={slot}
          extraContext={context}
        />
      ))}
    </div>
  );
}

export function PluginStatusItem({
  plugin,
  view,
  slot = "statusbar",
  extraContext,
}: {
  plugin: InstalledPlugin;
  view: PluginView;
  slot?: StatusBarSlot;
  extraContext?: Record<string, unknown>;
}) {
  const queryClient = useQueryClient();
  const { i18n } = useTranslation();
  const { appearance } = useThemeContext();
  const theme = appearance === "dark" ? "dark" : "light";
  const contextKey = JSON.stringify(extraContext ?? {});
  const context = useMemo(
    () => ({
      ...(JSON.parse(contextKey) as Record<string, unknown>),
      language: i18n.language,
      theme,
    }),
    [contextKey, i18n.language, theme],
  );
  const { data, refetch } = useQuery({
    queryKey: [
      "plugin-status",
      slot,
      plugin.id,
      plugin.version,
      plugin.reload_revision,
      view.id,
      contextKey,
      context.language,
      context.theme,
    ],
    queryFn: async ({ signal }) =>
      (
        await apiClient.post<{ items: StatusPart[] }>(
          `/plugins/${encodeURIComponent(plugin.id)}/views/${encodeURIComponent(view.id)}/status`,
          { context },
          { signal },
        )
      ).data,
    refetchOnWindowFocus: false,
    retry: false,
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function invalidate(event: Event) {
      const detail = (
        event as CustomEvent<{
          event: string;
          pluginId?: string;
          data?: { viewId?: string; resync?: boolean };
        }>
      ).detail;
      if (!shouldRefreshPluginView(detail, plugin.id, view.id, plugin.capabilities)) return;
      void queryClient.invalidateQueries({
        queryKey: [
          "plugin-status",
          slot,
          plugin.id,
          plugin.version,
          plugin.reload_revision,
          view.id,
        ],
        refetchType: "none",
      });
      clearTimeout(timer);
      timer = setTimeout(() => void refetch(), 50);
    }
    window.addEventListener("openfic:plugin-event", invalidate);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("openfic:plugin-event", invalidate);
    };
  }, [
    queryClient,
    slot,
    plugin.id,
    plugin.version,
    plugin.reload_revision,
    plugin.capabilities,
    view.id,
    refetch,
  ]);
  if (!data?.items.length) return null;
  const children = data.items.map((item, index) => {
    if (item.type === "text") return <span key={index}>{item.text}</span>;
    if (item.type === "icon")
      return (
        <PluginIcon
          key={index}
          name={item.name}
          size={14}
        />
      );
    const query = new URLSearchParams({
      path: item.path,
      version: plugin.version,
      revision: String(plugin.reload_revision ?? 0),
    });
    return (
      <img
        key={index}
        className="app-status-bar__plugin-icon"
        src={`${getApiBaseUrl()}/plugins/${encodeURIComponent(plugin.id)}/status-icon?${query}`}
        alt=""
      />
    );
  });
  if (view.presentation === "none")
    return (
      <span
        className="app-status-bar__plugin-item"
        title={view.title}
      >
        {children}
      </span>
    );
  return (
    <EditorPluginCommandButton
      plugin={plugin}
      view={view}
      context={context}
    >
      {children}
    </EditorPluginCommandButton>
  );
}
