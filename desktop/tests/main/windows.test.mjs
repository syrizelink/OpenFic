import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return {
        url: "data:text/javascript,export const app = { getPath() { return '/tmp'; } }; export const BrowserWindow = class {}; export const screen = {}; export const shell = {};",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
const { getMainWindowPlatformOptions } = await import("../../dist/main/windows.js");
hook.deregister();

test("macOS window options use hidden titleBarStyle with centered traffic lights", () => {
  assert.deepEqual(getMainWindowPlatformOptions("darwin"), {
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 16, y: 16 },
  });
});

test("Windows and Linux window options keep frameless mode", () => {
  assert.deepEqual(getMainWindowPlatformOptions("win32"), { frame: false });
  assert.deepEqual(getMainWindowPlatformOptions("linux"), { frame: false });
});
