import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const sessions = new Map();

function createFakeSession() {
  const storedCookies = new Map();
  let headersReceivedHandler = null;
  let beforeSendHeadersHandler = null;
  const fakeSession = {
    webRequest: {
      onHeadersReceived(handler) {
        headersReceivedHandler = handler;
      },
      onBeforeSendHeaders(handler) {
        beforeSendHeadersHandler = handler;
      },
    },
    cookies: {
      async set(cookie) {
        storedCookies.set(`${cookie.url}:${cookie.name}`, cookie);
      },
      async get({ url, name }) {
        const origin = new URL(url).origin;
        const cookie = storedCookies.get(`${origin}:${name}`);
        return cookie ? [cookie] : [];
      },
      async remove(url, name) {
        storedCookies.delete(`${url}:${name}`);
      },
      async flushStore() {},
    },
    protocol: {
      handle() {},
    },
    async resolveProxy() {
      return "DIRECT";
    },
    async setProxy() {},
    __triggerHeadersReceived(url, responseHeaders) {
      return new Promise((resolve) => {
        headersReceivedHandler({ url, responseHeaders }, resolve);
      });
    },
    __triggerBeforeSendHeaders(url, requestHeaders = {}) {
      return new Promise((resolve) => {
        beforeSendHeadersHandler({ url, requestHeaders }, resolve);
      });
    },
    __clearCookieStore() {
      storedCookies.clear();
    },
  };
  return fakeSession;
}

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return {
        url: "data:text/javascript,export const app = { getPath() { return '/tmp'; }, getAppPath() { return '/tmp'; }, isPackaged: false }; export const net = { fetch: async () => new Response('') }; export const protocol = { registerSchemesAsPrivileged() {}, handle() {} }; export const session = { fromPartition(name) { return globalThis.__openficTestGetSession(name); } };",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

globalThis.__openficTestGetSession = (name) => {
  let fakeSession = sessions.get(name);
  if (!fakeSession) {
    fakeSession = createFakeSession();
    sessions.set(name, fakeSession);
  }
  return fakeSession;
};

const { ensureAppProtocolForPartition, isBackendRequest, setRuntimeConfig } = await import(
  "../../dist/main/protocol.js"
);
hook.deregister();

test("isBackendRequest matches ws/wss origins against http/https backend URLs", () => {
  setRuntimeConfig({ backendBaseUrl: "http://127.0.0.1:43210" });
  assert.equal(isBackendRequest("http://127.0.0.1:43210/api/v1/health"), true);
  assert.equal(
    isBackendRequest("ws://127.0.0.1:43210/api/v1/collaboration/documents/note/n1/e1"),
    true,
  );
  assert.equal(isBackendRequest("wss://127.0.0.1:43210/api/v1/collaboration/documents/note/n1/e1"), false);
  assert.equal(isBackendRequest("ws://127.0.0.1:9999/api/v1/collaboration/documents/note/n1/e1"), false);
  assert.equal(isBackendRequest("ws://example.com:43210/api/v1/collaboration/documents/note/n1/e1"), false);

  setRuntimeConfig({ backendBaseUrl: "https://demo.ngrok-free.app" });
  assert.equal(isBackendRequest("wss://demo.ngrok-free.app/api/v1/collaboration/chapters/c1/e1"), true);
  assert.equal(isBackendRequest("wss://demo.ngrok-free.app:443/api/v1/collaboration/chapters/c1/e1"), true);
  assert.equal(isBackendRequest("ws://demo.ngrok-free.app/api/v1/collaboration/chapters/c1/e1"), false);
});

test("onBeforeSendHeaders injects auth cookie for collaboration WebSocket including fallback cache", async () => {
  const partition = "persist:openfic-ws-auth-test";
  setRuntimeConfig({ backendBaseUrl: "http://127.0.0.1:43210" });
  await ensureAppProtocolForPartition(partition);
  const fakeSession = sessions.get(partition);

  await fakeSession.__triggerHeadersReceived("http://127.0.0.1:43210/api/v1/auth/login", {
    "Set-Cookie": ["openfic_auth=signed-token; HttpOnly; Path=/; SameSite=Lax; Max-Age=3600"],
  });

  const fromStore = await fakeSession.__triggerBeforeSendHeaders(
    "ws://127.0.0.1:43210/api/v1/collaboration/documents/note/n1/e1",
  );
  assert.equal(fromStore.requestHeaders.Cookie, "openfic_auth=signed-token");

  // Clear the cookie jar to verify the in-memory fallback matches ws:// against http:// origin.
  fakeSession.__clearCookieStore();
  const fromFallback = await fakeSession.__triggerBeforeSendHeaders(
    "ws://127.0.0.1:43210/api/v1/collaboration/documents/note/n1/e1",
  );
  assert.equal(fromFallback.requestHeaders.Cookie, "openfic_auth=signed-token");

  const crossOrigin = await fakeSession.__triggerBeforeSendHeaders(
    "ws://evil.example:43210/api/v1/collaboration/documents/note/n1/e1",
  );
  assert.equal(crossOrigin.requestHeaders.Cookie, undefined);
});

test("onBeforeSendHeaders adds ngrok header for wss backend requests", async () => {
  const partition = "persist:openfic-wss-ngrok-test";
  setRuntimeConfig({ backendBaseUrl: "https://demo.ngrok-free.app" });
  await ensureAppProtocolForPartition(partition);
  const fakeSession = sessions.get(partition);

  const result = await fakeSession.__triggerBeforeSendHeaders(
    "wss://demo.ngrok-free.app/api/v1/collaboration/documents/note/n1/e1",
  );
  assert.equal(result.requestHeaders["ngrok-skip-browser-warning"], "1");
});
