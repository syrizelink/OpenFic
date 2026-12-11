import { isAxiosError } from "axios";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { useCallback, useEffect, useRef, useState } from "react";
import { IndexeddbPersistence } from "y-indexeddb";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";

import i18n from "@/i18n";
import { apiClient, getApiBaseUrl } from "@/lib/api-client";

export type CollaborationDocumentKind = "chapter" | "note" | "world_entry" | "character";

const ROOM_CACHE_PREFIX = "openfic-collaboration:room:";
const ROOM_SYNCED_PREFIX = "openfic-collaboration:synced-room:";
const PENDING_DOCUMENTS_STORAGE_KEY = "openfic-collaboration:pending-chapters";
const SESSION_PROBE_TIMEOUT_MS = 3000;
const SESSION_RETRY_INTERVAL_MS = 2500;
const textEncoder = new TextEncoder();

function pendingDocumentKey(kind: CollaborationDocumentKind, entityId: string): string {
  return kind === "chapter" ? entityId : `${kind}:${entityId}`;
}

function roomCacheKey(kind: CollaborationDocumentKind, entityId: string): string {
  return kind === "chapter"
    ? `${ROOM_CACHE_PREFIX}${entityId}`
    : `${ROOM_CACHE_PREFIX}${kind}:${entityId}`;
}

function syncedRoomKey(kind: CollaborationDocumentKind, entityId: string): string {
  return `${ROOM_SYNCED_PREFIX}${kind}:${entityId}`;
}

function sessionEndpoint(kind: CollaborationDocumentKind, entityId: string): string {
  return kind === "chapter"
    ? `/collaboration/chapters/${entityId}/session`
    : `/collaboration/documents/${kind}/${entityId}/session`;
}

function websocketBasePath(kind: CollaborationDocumentKind, entityId: string): string {
  return kind === "chapter"
    ? `/collaboration/chapters/${entityId}`
    : `/collaboration/documents/${kind}/${entityId}`;
}

function roomEpoch(room: string): string {
  const separator = room.lastIndexOf(":");
  return separator === -1 ? room : room.slice(separator + 1);
}

function readPendingCollaborationDocuments(): string[] {
  try {
    const raw = window.localStorage.getItem(PENDING_DOCUMENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
  } catch {
    return [];
  }
}

function markCollaborationDocumentPending(
  kind: CollaborationDocumentKind,
  entityId: string,
  pending: boolean,
): void {
  try {
    const key = pendingDocumentKey(kind, entityId);
    const current = new Set(readPendingCollaborationDocuments());
    if (pending) {
      if (current.has(key)) return;
      current.add(key);
    } else {
      if (!current.has(key)) return;
      current.delete(key);
    }
    if (current.size === 0) {
      window.localStorage.removeItem(PENDING_DOCUMENTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(PENDING_DOCUMENTS_STORAGE_KEY, JSON.stringify([...current]));
    }
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function hasPendingCollaborationEdits(): boolean {
  return readPendingCollaborationDocuments().length > 0;
}

export function clearAllPendingCollaborationEdits(): void {
  try {
    window.localStorage.removeItem(PENDING_DOCUMENTS_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function contentFingerprint(content: string): string {
  const raw = textEncoder.encode(content);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < raw.length; index += 1) {
    const byte = raw[index] ?? 0;
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ byte, 0x85ebca6b) >>> 0;
  }
  return `${raw.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export interface DocumentCollaboration {
  document: Y.Doc;
  status: "connecting" | "synced" | "pending" | "offline";
  hasPendingChanges: boolean;
  syncVersion: number;
  error?: string;
  isReadOnly: boolean;
  flush: () => void;
  reconnect: () => void;
  dismissError: () => void;
}

export type DocumentCollaborationState = Omit<DocumentCollaboration, "document"> & {
  document?: Y.Doc;
};

function readCachedRoom(kind: CollaborationDocumentKind, entityId: string): string | null {
  try {
    return window.localStorage.getItem(roomCacheKey(kind, entityId));
  } catch {
    return null;
  }
}

function writeCachedRoom(kind: CollaborationDocumentKind, entityId: string, room: string): void {
  try {
    window.localStorage.setItem(roomCacheKey(kind, entityId), room);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function readSyncedRoom(kind: CollaborationDocumentKind, entityId: string): string | null {
  try {
    return window.localStorage.getItem(syncedRoomKey(kind, entityId));
  } catch {
    return null;
  }
}

function writeSyncedRoom(kind: CollaborationDocumentKind, entityId: string, room: string): void {
  try {
    window.localStorage.setItem(syncedRoomKey(kind, entityId), room);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function clearSyncedRoom(kind: CollaborationDocumentKind, entityId: string): void {
  try {
    window.localStorage.removeItem(syncedRoomKey(kind, entityId));
  } catch {
    // Ignore storage errors.
  }
}

function extractDocumentContent(document: Y.Doc, kind: CollaborationDocumentKind): string {
  if (kind === "chapter") {
    return document
      .getXmlFragment("default")
      .toArray()
      .map((paragraph) =>
        paragraph instanceof Y.XmlElement
          ? paragraph
              .toArray()
              .map((text) => (text instanceof Y.XmlText ? text.toString() : ""))
              .join("")
          : "",
      )
      .join("\n");
  }
  return document.getText("markdown").toString();
}

function hasDocumentSnapshot(
  document: Y.Doc,
  kind: CollaborationDocumentKind,
  entityId: string,
  room: string | null,
): boolean {
  if (kind === "chapter") {
    return document.getXmlFragment("default").length > 0;
  }
  if (document.getText("markdown").length > 0) return true;
  if (Y.encodeStateVector(document).length > 1) return true;
  return room !== null && readSyncedRoom(kind, entityId) === room;
}

function isServerRejectionError(failure: unknown): boolean {
  return (
    isAxiosError(failure) &&
    failure.response !== undefined &&
    failure.response.status >= 400 &&
    failure.response.status < 500
  );
}

function deleteIndexedDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = window.indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

function getCollaborationErrorMessage(failure: unknown): string {
  if (isAxiosError<{ detail?: unknown; message?: unknown }>(failure)) {
    const detail = failure.response?.data?.detail;
    if (typeof detail === "string" && detail.trim()) return detail.trim();
    const message = failure.response?.data?.message;
    if (typeof message === "string" && message.trim()) return message.trim();
    if (!failure.response || failure.response.status >= 500) {
      return i18n.t("writing.collaborationConnectionError");
    }
  }
  if (failure instanceof Error && failure.message.trim()) return failure.message.trim();
  return i18n.t("writing.collaborationConnectionError");
}

export function useDocumentCollaboration(
  kind: CollaborationDocumentKind,
  entityId: string,
): DocumentCollaborationState {
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const softReconnectRef = useRef<(() => boolean) | null>(null);
  const pendingLocalCacheResetRef = useRef(false);
  const reconnect = useCallback(() => {
    if (softReconnectRef.current?.()) {
      return;
    }
    setCollaboration((current) => ({
      status: "connecting",
      hasPendingChanges: false,
      syncVersion: current.syncVersion,
      isReadOnly: false,
      flush: () => {},
      reconnect: current.reconnect,
      dismissError: current.dismissError,
    }));
    setReconnectNonce((count) => count + 1);
  }, []);
  const dismissError = useCallback(() => {
    setCollaboration((current) =>
      current.error === undefined ? current : { ...current, error: undefined },
    );
  }, []);
  const [collaboration, setCollaboration] = useState<DocumentCollaborationState>(() => ({
    status: "connecting",
    hasPendingChanges: false,
    syncVersion: 0,
    isReadOnly: false,
    flush: () => {},
    reconnect,
    dismissError,
  }));

  useEffect(() => {
    let disposed = false;
    let provider: WebsocketProvider | undefined;
    let persistence: IndexeddbPersistence | undefined;
    let sessionRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let disconnectNoticeShown = false;
    let probeInFlight = false;
    let isTerminalError = false;
    let hasExposedDocument = false;
    let activeRoom: string | null = null;
    let lastAckFingerprint: string | null = null;
    const document = new Y.Doc();
    const sessionPath = sessionEndpoint(kind, entityId);
    const wsBaseUrl = new URL(
      `${getApiBaseUrl()}${websocketBasePath(kind, entityId)}`,
      window.location.origin,
    );
    wsBaseUrl.protocol = wsBaseUrl.protocol === "https:" ? "wss:" : "ws:";

    const update = (patch: Partial<DocumentCollaborationState>) => {
      if (!disposed) setCollaboration((current) => ({ ...current, ...patch }));
    };

    const exposeLocalDocumentIfReady = (patch: Partial<DocumentCollaborationState>) => {
      if (!hasExposedDocument && hasDocumentSnapshot(document, kind, entityId, activeRoom)) {
        hasExposedDocument = true;
        update({ document, ...patch });
        return;
      }
      update(patch);
    };

    const ensurePersistence = async (room: string, resetCache = false) => {
      if (persistence) return;
      const dbName = `openfic-collaboration:${wsBaseUrl.host}:${room}`;
      if (resetCache) {
        markCollaborationDocumentPending(kind, entityId, false);
        clearSyncedRoom(kind, entityId);
        await deleteIndexedDb(dbName);
        if (disposed) return;
      }
      persistence = new IndexeddbPersistence(dbName, document);
      await persistence.whenSynced;
    };

    document.on("update", (_bytes, origin) => {
      if (origin === provider || origin === persistence) return;
      markCollaborationDocumentPending(kind, entityId, true);
      update({
        hasPendingChanges: true,
        status: provider?.wsconnected ? "pending" : "offline",
      });
    });

    const attachProvider = (room: string) => {
      activeRoom = room;
      const nextProvider = new WebsocketProvider(wsBaseUrl.toString(), roomEpoch(room), document, {
        connect: false,
        disableBc: true,
        shouldReconnect: (event) => event.code !== 1008 && event.code !== 1011,
      });
      provider = nextProvider;
      const flush = () => {
        if (!nextProvider.synced || !nextProvider.wsconnected || !nextProvider.ws) return;
        const message = encoding.createEncoder();
        encoding.writeVarUint(message, 4);
        encoding.writeVarString(message, JSON.stringify({ type: "flush" }));
        nextProvider.ws.send(encoding.toUint8Array(message));
      };

      // Extend the standard Yjs wire protocol with a durable-save acknowledgement.
      nextProvider.messageHandlers[4] = (_encoder, decoder) => {
        const message = JSON.parse(decoding.readVarString(decoder)) as {
          type: string;
          code?: string;
          vector?: number[];
          content?: string;
          content_hash?: string;
          message?: string;
        };
        if (message.type === "saved" && message.vector) {
          // Yjs and pycrdt may serialize the same client clocks in different orders.
          const localVector = Y.decodeStateVector(Y.encodeStateVector(document));
          const savedVector = Y.decodeStateVector(Uint8Array.from(message.vector));
          if (localVector.size !== savedVector.size) return;
          for (const [client, clock] of localVector) {
            if (savedVector.get(client) !== clock) return;
          }
          const content = extractDocumentContent(document, kind);
          // The vector alone does not detect updates that only delete text.
          const currentFingerprint = contentFingerprint(content);
          const contentMatches =
            typeof message.content_hash === "string"
              ? message.content_hash === currentFingerprint
              : message.content === content;
          if (contentMatches) {
            const contentChangedSinceLastAck =
              lastAckFingerprint !== null && lastAckFingerprint !== currentFingerprint;
            lastAckFingerprint = currentFingerprint;
            markCollaborationDocumentPending(kind, entityId, false);
            disconnectNoticeShown = false;
            isTerminalError = false;
            if (!disposed) {
              setCollaboration((current) => ({
                ...current,
                status: "synced",
                hasPendingChanges: false,
                syncVersion: contentChangedSinceLastAck
                  ? current.syncVersion + 1
                  : current.syncVersion,
                error: undefined,
                isReadOnly: false,
              }));
            }
          }
        } else if (message.type === "error") {
          isTerminalError = true;
          disconnectNoticeShown = true;
          const isInvalidDocument = message.code === "invalid_document";
          if (isInvalidDocument) {
            pendingLocalCacheResetRef.current = true;
          }
          nextProvider.disconnect();
          const baseMessage = message.message || i18n.t("writing.collaborationConnectionError");
          const errorMessage = isInvalidDocument
            ? `${baseMessage} ${i18n.t("writing.collaborationInvalidDocumentReconnectHint")}`
            : baseMessage;
          exposeLocalDocumentIfReady({
            status: "offline",
            error: errorMessage,
            isReadOnly: true,
          });
        }
      };

      nextProvider.on("sync", (synced) => {
        if (synced) {
          disconnectNoticeShown = false;
          isTerminalError = false;
          hasExposedDocument = true;
          writeSyncedRoom(kind, entityId, room);
          update({ document, status: "pending", error: undefined, isReadOnly: false });
          flush();
        }
      });

      nextProvider.on("status", ({ status }) => {
        if (status === "disconnected") update({ status: "offline" });
      });

      nextProvider.on("closed", ({ code }) => {
        if (disposed) return;
        isTerminalError = true;
        disconnectNoticeShown = true;
        exposeLocalDocumentIfReady({
          status: "offline",
          error:
            code === 1008
              ? i18n.t("writing.collaborationDocumentUnavailable")
              : i18n.t("writing.collaborationConnectionError"),
          isReadOnly: true,
        });
      });

      nextProvider.on("connection-close", (event) => {
        if (disposed || !event || event.code === 1008 || event.code === 1011) return;
        // Let the first 200ms retry absorb transient blips; surface the modal once if still offline.
        if (nextProvider.wsUnsuccessfulReconnects < 1 || disconnectNoticeShown || probeInFlight) {
          return;
        }
        probeInFlight = true;
        void (async () => {
          try {
            const response = await apiClient.post<{ room: string }>(sessionPath, undefined, {
              timeout: SESSION_PROBE_TIMEOUT_MS,
            });
            if (disposed || nextProvider.wsconnected) return;
            disconnectNoticeShown = true;
            if (response.data.room !== room) {
              isTerminalError = true;
              nextProvider.disconnect();
              exposeLocalDocumentIfReady({
                status: "offline",
                error: i18n.t("writing.collaborationDocumentUnavailable"),
                isReadOnly: true,
              });
              return;
            }
            exposeLocalDocumentIfReady({
              status: "offline",
              error: i18n.t("writing.collaborationConnectionError"),
              isReadOnly: false,
            });
          } catch (failure) {
            if (disposed || nextProvider.wsconnected) return;
            disconnectNoticeShown = true;
            const rejected = isServerRejectionError(failure);
            if (rejected) {
              isTerminalError = true;
              nextProvider.disconnect();
            }
            exposeLocalDocumentIfReady({
              status: "offline",
              error: getCollaborationErrorMessage(failure),
              isReadOnly: rejected,
            });
          } finally {
            probeInFlight = false;
          }
        })();
      });

      update({ flush });
      nextProvider.connect();
    };

    const scheduleSessionRetry = (cachedRoom: string) => {
      if (disposed || isTerminalError || sessionRetryTimer !== undefined) return;
      sessionRetryTimer = setTimeout(() => {
        sessionRetryTimer = undefined;
        void retrySessionForCachedRoom(cachedRoom);
      }, SESSION_RETRY_INTERVAL_MS);
    };

    const retrySessionForCachedRoom = async (cachedRoom: string) => {
      if (disposed || isTerminalError || provider) return;
      try {
        const { data } = await apiClient.post<{ room: string }>(sessionPath, undefined, {
          timeout: SESSION_PROBE_TIMEOUT_MS,
        });
        if (disposed) return;
        writeCachedRoom(kind, entityId, data.room);
        if (data.room !== cachedRoom) {
          isTerminalError = true;
          disconnectNoticeShown = true;
          update({
            status: "offline",
            error: i18n.t("writing.collaborationDocumentUnavailable"),
            isReadOnly: true,
          });
          return;
        }
        attachProvider(data.room);
      } catch (failure) {
        if (disposed) return;
        if (isServerRejectionError(failure)) {
          isTerminalError = true;
          disconnectNoticeShown = true;
          update({
            status: "offline",
            error: getCollaborationErrorMessage(failure),
            isReadOnly: true,
          });
          return;
        }
        if (!disconnectNoticeShown) {
          disconnectNoticeShown = true;
          update({
            status: "offline",
            error: getCollaborationErrorMessage(failure),
            isReadOnly: false,
          });
        }
        scheduleSessionRetry(cachedRoom);
      }
    };

    const handleOnline = () => {
      if (disposed || isTerminalError) return;
      if (provider && !provider.wsconnected && !provider.wsconnecting) {
        provider.disconnect();
        provider.connect();
      } else if (!provider && activeRoom) {
        if (sessionRetryTimer !== undefined) {
          clearTimeout(sessionRetryTimer);
          sessionRetryTimer = undefined;
        }
        void retrySessionForCachedRoom(activeRoom);
      }
    };

    softReconnectRef.current = () => {
      if (disposed || isTerminalError || !hasExposedDocument) return false;
      if (provider) {
        disconnectNoticeShown = false;
        update({
          error: undefined,
          isReadOnly: false,
          status: provider.wsconnected ? "pending" : "offline",
        });
        if (!provider.wsconnected && !provider.wsconnecting) {
          provider.disconnect();
          provider.connect();
        }
        return true;
      }
      if (activeRoom) {
        disconnectNoticeShown = false;
        update({ error: undefined, isReadOnly: false, status: "offline" });
        if (sessionRetryTimer !== undefined) {
          clearTimeout(sessionRetryTimer);
          sessionRetryTimer = undefined;
        }
        void retrySessionForCachedRoom(activeRoom);
        return true;
      }
      return false;
    };

    window.addEventListener("online", handleOnline);

    void (async () => {
      try {
        const { data } = await apiClient.post<{ room: string }>(sessionPath);
        if (disposed) return;
        writeCachedRoom(kind, entityId, data.room);
        const shouldResetCache = pendingLocalCacheResetRef.current;
        pendingLocalCacheResetRef.current = false;
        await ensurePersistence(data.room, shouldResetCache);
        if (disposed) return;
        attachProvider(data.room);
      } catch (failure) {
        if (disposed) return;
        const cachedRoom = !isServerRejectionError(failure) ? readCachedRoom(kind, entityId) : null;
        if (cachedRoom && !pendingLocalCacheResetRef.current) {
          activeRoom = cachedRoom;
          await ensurePersistence(cachedRoom);
          if (disposed) return;
          if (hasDocumentSnapshot(document, kind, entityId, cachedRoom)) {
            disconnectNoticeShown = true;
            hasExposedDocument = true;
            update({
              document,
              status: "offline",
              error: getCollaborationErrorMessage(failure),
              isReadOnly: false,
            });
            scheduleSessionRetry(cachedRoom);
            return;
          }
        }
        isTerminalError = true;
        update({
          status: "offline",
          error: getCollaborationErrorMessage(failure),
          isReadOnly: true,
        });
      }
    })();

    return () => {
      disposed = true;
      softReconnectRef.current = null;
      if (sessionRetryTimer !== undefined) clearTimeout(sessionRetryTimer);
      window.removeEventListener("online", handleOnline);
      provider?.destroy();
      void persistence?.destroy();
      document.destroy();
    };
  }, [kind, entityId, reconnectNonce]);

  return collaboration;
}
