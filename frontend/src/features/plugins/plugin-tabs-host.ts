export type PluginTabArea = "editor" | "sidebar";
export type PluginTabKind = "chapter" | "note" | "character" | "world_info_entry" | "agent";

export interface PluginTabInfo {
  id: string;
  area: PluginTabArea;
  kind: PluginTabKind;
  entityId?: string;
  taskId?: string | null;
  title: string;
  active: boolean;
  locked?: boolean;
  running?: boolean;
}

export interface PluginTabAreaState {
  available: boolean;
  supportedKinds: PluginTabKind[];
  activeTabId: string | null;
  isOpen?: boolean;
  tabs: PluginTabInfo[];
}

export interface PluginTabsSnapshot {
  projectId: string | null;
  areas: {
    editor: PluginTabAreaState;
    sidebar: PluginTabAreaState;
  };
}

export interface PluginTabOpenParams {
  kind: PluginTabKind;
  entityId?: string;
  title?: string;
  activate?: boolean;
}

export interface PluginTabCloseResult {
  closedIds: string[];
  activeTabId: string | null;
}

export interface PluginTabHost {
  projectId: string | null;
  supportedKinds: PluginTabKind[];
  isOpen?: () => boolean;
  list: () => PluginTabInfo[];
  getActiveTabId: () => string | null;
  open: (params: PluginTabOpenParams) => Promise<PluginTabInfo> | PluginTabInfo;
  activate: (tabId: string) => PluginTabInfo;
  close: (tabId: string) => PluginTabCloseResult;
  closeOthers: (tabId: string) => PluginTabCloseResult;
  closeAll: () => PluginTabCloseResult;
  reorder: (activeId: string, overId: string) => PluginTabInfo[];
  setLocked?: (tabId: string, locked: boolean) => PluginTabInfo;
}

export interface PluginTabScope {
  projectId: string | null;
  hosts: Record<PluginTabArea, number | null>;
}

const VALID_AREAS = new Set<string>(["editor", "sidebar"]);
const VALID_KINDS = new Set<string>(["chapter", "note", "character", "world_info_entry", "agent"]);
let nextHostInstanceId = 1;
const hosts: Record<PluginTabArea, { id: number; host: PluginTabHost } | null> = {
  editor: null,
  sidebar: null,
};

export function currentPluginTabProjectId(): string | null {
  return hosts.editor?.host.projectId ?? hosts.sidebar?.host.projectId ?? null;
}

export function currentPluginTabScope(): PluginTabScope {
  return {
    projectId: currentPluginTabProjectId(),
    hosts: {
      editor: hosts.editor?.id ?? null,
      sidebar: hosts.sidebar?.id ?? null,
    },
  };
}

export function registerPluginTabHost(area: PluginTabArea, host: PluginTabHost): () => void {
  const entry = { id: nextHostInstanceId++, host };
  hosts[area] = entry;
  return () => {
    if (hosts[area] === entry) hosts[area] = null;
  };
}

function getAreaState(area: PluginTabArea): PluginTabAreaState {
  const host = hosts[area]?.host;
  if (!host) {
    return {
      available: false,
      supportedKinds: [],
      activeTabId: null,
      ...(area === "sidebar" ? { isOpen: false } : {}),
      tabs: [],
    };
  }
  return {
    available: true,
    supportedKinds: [...host.supportedKinds],
    activeTabId: host.getActiveTabId(),
    ...(area === "sidebar" ? { isOpen: host.isOpen?.() ?? false } : {}),
    tabs: host.list(),
  };
}

function assertArea(raw: unknown): PluginTabArea {
  if (typeof raw !== "string" || !VALID_AREAS.has(raw)) {
    throw new Error('Invalid tab area; expected "editor" or "sidebar"');
  }
  return raw as PluginTabArea;
}

function assertExpectedProject(host: PluginTabHost, expectedProjectId?: string | null) {
  if (expectedProjectId !== undefined && host.projectId !== expectedProjectId) {
    throw new Error("Tab host project changed since this action started");
  }
}

function assertExpectedHost(
  area: PluginTabArea,
  entry: { id: number; host: PluginTabHost },
  expectedProjectId?: string | null,
  expectedScope?: PluginTabScope,
) {
  assertExpectedProject(entry.host, expectedProjectId);
  if (expectedScope && expectedScope.hosts[area] !== entry.id) {
    throw new Error("Tab host changed since this action started");
  }
}

function requireHost(
  rawArea: unknown,
  expectedProjectId?: string | null,
  expectedScope?: PluginTabScope,
): { area: PluginTabArea; host: PluginTabHost } {
  const area = assertArea(rawArea);
  const entry = hosts[area];
  if (!entry) {
    throw new Error(
      area === "editor"
        ? "No editor tab area is available on the current page"
        : "No right sidebar tab area is available on the current page",
    );
  }
  assertExpectedHost(area, entry, expectedProjectId, expectedScope);
  return { area, host: entry.host };
}

function requireTabId(raw: unknown, name = "tabId"): string {
  if (typeof raw !== "string" || !raw || raw.length > 256) {
    throw new Error(`Invalid ${name}`);
  }
  return raw;
}

function requireKind(raw: unknown): PluginTabKind {
  if (typeof raw !== "string" || !VALID_KINDS.has(raw)) {
    throw new Error("Invalid tab kind");
  }
  return raw as PluginTabKind;
}

export async function handlePluginTabCall(
  method: string,
  params: Record<string, unknown>,
  expectedProjectId?: string | null,
  expectedScope?: PluginTabScope,
): Promise<unknown> {
  if (method === "tabs.list") {
    if (params.area !== undefined) {
      const { area } = requireHost(params.area, expectedProjectId, expectedScope);
      return getAreaState(area);
    }
    if (hosts.editor) assertExpectedHost("editor", hosts.editor, expectedProjectId, expectedScope);
    if (hosts.sidebar)
      assertExpectedHost("sidebar", hosts.sidebar, expectedProjectId, expectedScope);
    return {
      projectId: hosts.editor?.host.projectId ?? hosts.sidebar?.host.projectId ?? null,
      areas: {
        editor: getAreaState("editor"),
        sidebar: getAreaState("sidebar"),
      },
    } satisfies PluginTabsSnapshot;
  }

  const { area, host } = requireHost(params.area, expectedProjectId, expectedScope);

  if (method === "tabs.open") {
    const kind = requireKind(params.kind);
    if (!host.supportedKinds.includes(kind)) {
      throw new Error(
        `Tab kind "${kind}" is not supported in the ${area} tab area on the current page`,
      );
    }
    let entityId: string | undefined;
    if (kind === "agent") {
      if (params.entityId !== undefined) {
        throw new Error("Agent tabs do not accept entityId");
      }
    } else {
      entityId = requireTabId(params.entityId, "entityId");
    }
    let title: string | undefined;
    if (params.title !== undefined) {
      if (typeof params.title !== "string" || params.title.length > 200) {
        throw new Error("Invalid tab title");
      }
      title = params.title;
    }
    if (params.activate !== undefined && typeof params.activate !== "boolean") {
      throw new Error("Invalid activate flag");
    }
    return await host.open({
      kind,
      entityId,
      title,
      activate: params.activate,
    });
  }

  if (method === "tabs.activate") {
    return host.activate(requireTabId(params.tabId));
  }

  if (method === "tabs.close") {
    return host.close(requireTabId(params.tabId));
  }

  if (method === "tabs.closeOthers") {
    return host.closeOthers(requireTabId(params.tabId));
  }

  if (method === "tabs.closeAll") {
    return host.closeAll();
  }

  if (method === "tabs.reorder") {
    const activeId = requireTabId(params.activeId, "activeId");
    const overId = requireTabId(params.overId, "overId");
    return host.reorder(activeId, overId);
  }

  if (method === "tabs.setLocked") {
    if (!host.setLocked) {
      throw new Error(`The ${area} tab area does not support locking tabs`);
    }
    if (typeof params.locked !== "boolean") {
      throw new Error("Invalid locked flag");
    }
    return host.setLocked(requireTabId(params.tabId), params.locked);
  }

  throw new Error(`Unsupported tab method: ${method}`);
}
