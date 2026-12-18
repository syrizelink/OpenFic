import { createContext, useCallback, useContext, useState, useSyncExternalStore } from "react";

export interface DisclosureStore {
  isExpanded: (id: string) => boolean;
  subscribe: (id: string, listener: () => void) => () => void;
  toggle: (id: string) => void;
  reset: () => void;
}

const NOOP_SUBSCRIBE = () => () => {};

export function createDisclosureStore(): DisclosureStore {
  const expandedIds = new Set<string>();
  const listenersById = new Map<string, Set<() => void>>();

  const notify = (id: string) => {
    const listeners = listenersById.get(id);
    if (!listeners) return;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    isExpanded: (id: string) => expandedIds.has(id),
    subscribe: (id: string, listener: () => void) => {
      let listeners = listenersById.get(id);
      if (!listeners) {
        listeners = new Set();
        listenersById.set(id, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = listenersById.get(id);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listenersById.delete(id);
      };
    },
    toggle: (id: string) => {
      if (expandedIds.has(id)) expandedIds.delete(id);
      else expandedIds.add(id);
      notify(id);
    },
    reset: () => {
      if (expandedIds.size === 0) return;
      const clearedIds = Array.from(expandedIds);
      expandedIds.clear();
      for (const id of clearedIds) {
        notify(id);
      }
    },
  };
}

export const MessageDisclosureContext = createContext<DisclosureStore | null>(null);

export function useDisclosureItem(store: DisclosureStore | null, id: string) {
  const [localExpanded, setLocalExpanded] = useState(false);

  const subscribe = useCallback(
    (onStoreChange: () => void) => (store ? store.subscribe(id, onStoreChange) : NOOP_SUBSCRIBE()),
    [id, store],
  );

  const getSnapshot = useCallback(
    () => (store ? store.isExpanded(id) : localExpanded),
    [id, localExpanded, store],
  );

  const isExpanded = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const toggleExpanded = useCallback(() => {
    if (store) store.toggle(id);
    else setLocalExpanded((current) => !current);
  }, [id, store]);

  return { isExpanded, toggleExpanded };
}

export function useMessageDisclosure(messageId: string) {
  const shared = useContext(MessageDisclosureContext);
  return useDisclosureItem(shared, messageId);
}
