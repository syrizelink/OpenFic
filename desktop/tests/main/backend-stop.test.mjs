import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  abortBackendStartup,
  hasBackendProcessExited,
  requestBackendStop,
} from "../../dist/main/backend-stop.js";

function createHandle(overrides = {}) {
  const processHandle = Object.assign(new EventEmitter(), {
    killed: false,
    exitCode: null,
    signalCode: null,
    ...overrides,
  });
  return {
    baseUrl: "http://127.0.0.1:43210",
    process: processHandle,
    shutdownToken: "token",
  };
}

test("hasBackendProcessExited checks exitCode and signalCode", () => {
  assert.equal(hasBackendProcessExited(createHandle().process), false);
  assert.equal(hasBackendProcessExited(createHandle({ killed: true }).process), false);
  assert.equal(hasBackendProcessExited(createHandle({ exitCode: 3 }).process), true);
  assert.equal(hasBackendProcessExited(createHandle({ exitCode: 0 }).process), true);
  assert.equal(hasBackendProcessExited(createHandle({ signalCode: "SIGTERM" }).process), true);
});

test("abortBackendStartup skips processes that already exited or were killed", () => {
  let called = 0;
  const forceStop = () => {
    called += 1;
  };

  abortBackendStartup(null, forceStop);
  abortBackendStartup(createHandle({ killed: true }), forceStop);
  abortBackendStartup(createHandle({ exitCode: 3 }), forceStop);
  abortBackendStartup(createHandle({ signalCode: "SIGKILL" }), forceStop);
  assert.equal(called, 0);

  abortBackendStartup(createHandle(), forceStop);
  assert.equal(called, 1);
});

test("requestBackendStop resolves immediately for already exited processes", async () => {
  let shutdownCalled = false;
  await requestBackendStop(createHandle({ exitCode: 3 }), {
    requestGracefulShutdown: async () => {
      shutdownCalled = true;
    },
    forceStop: () => {
      throw new Error("should not force stop");
    },
    scheduleFallback: () => 1,
    cancelFallback: () => {},
  });
  assert.equal(shutdownCalled, false);
});
