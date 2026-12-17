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
const { getMainWindowPlatformOptions, getTrafficLightPosition, syncWindowTrafficLightPosition } = await import("../../dist/main/windows.js");
hook.deregister();

test("macOS window options use hidden titleBarStyle with zoom-centered traffic lights", () => {
  assert.deepEqual(getMainWindowPlatformOptions("darwin", 1), {
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 16, y: 16 },
  });
  assert.deepEqual(getMainWindowPlatformOptions("darwin", 1.1), {
    titleBarStyle: "hidden",
    trafficLightPosition: { x: 16, y: 18 },
  });
});

test("getTrafficLightPosition keeps native controls vertically centered across zoom factors", () => {
  assert.deepEqual(getTrafficLightPosition(0.7), { x: 16, y: 9 });
  assert.deepEqual(getTrafficLightPosition(1.0), { x: 16, y: 16 });
  assert.deepEqual(getTrafficLightPosition(2.0), { x: 16, y: 38 });
});

test("syncWindowTrafficLightPosition only updates active macOS windows", () => {
  const positions = [];
  const fakeWindow = {
    isDestroyed: () => false,
    setWindowButtonPosition: (position) => positions.push(position),
  };

  syncWindowTrafficLightPosition(fakeWindow, 1.5, "win32");
  syncWindowTrafficLightPosition(fakeWindow, 1.5, "linux");
  assert.equal(positions.length, 0);

  syncWindowTrafficLightPosition(fakeWindow, 1.5, "darwin");
  assert.deepEqual(positions, [{ x: 16, y: 27 }]);
});

test("Windows and Linux window options keep frameless mode", () => {
  assert.deepEqual(getMainWindowPlatformOptions("win32"), { frame: false });
  assert.deepEqual(getMainWindowPlatformOptions("linux"), { frame: false });
});
