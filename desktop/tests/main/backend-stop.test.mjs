import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import test from "node:test";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return {
        url: "data:text/javascript,export const app = { getPath() { return '/tmp'; } };",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const {
  abortBackendStartup,
  hasBackendProcessExited,
  requestBackendStop,
} = await import("../../dist/main/backend-stop.js");
const { BackendLifecycle } = await import("../../dist/main/backend-lifecycle.js");
const { forceStopBackendProcess } = await import("../../dist/main/process.js");
hook.deregister();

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

test("BackendLifecycle keeps stopping handles reachable for quit handlers until exit", async () => {
  const lifecycle = new BackendLifecycle();
  const handle = { ...createHandle(), logPath: "/tmp/backend.log" };
  let unexpectedExitCalled = false;
  let resolveStop;
  lifecycle.set(handle, {
    stop: async () => {},
    onUnexpectedExit: () => {
      unexpectedExitCalled = true;
    },
  });

  const stopTask = lifecycle.stopActive(
    () =>
      new Promise((resolve) => {
        resolveStop = resolve;
      }),
  );

  // Even while stopping, quit handlers can still find and force-stop the handle.
  assert.equal(lifecycle.active, null);
  assert.equal(lifecycle.isRunning(), true);
  assert.deepEqual(lifecycle.getAllHandles(), [handle]);

  handle.process.exitCode = 0;
  handle.process.emit("exit", 0, null);
  resolveStop();
  await stopTask;

  assert.equal(unexpectedExitCalled, false);
  assert.equal(lifecycle.isRunning(), false);
  assert.deepEqual(lifecycle.getAllHandles(), []);
});

test("BackendLifecycle retains failed stop handles and retries until the process exits", async () => {
  const lifecycle = new BackendLifecycle();
  const handle = { ...createHandle(), logPath: "/tmp/backend.log" };
  let attempts = 0;
  lifecycle.set(handle, {
    stop: async () => {},
    onUnexpectedExit: () => {},
  });

  const stop = async (target) => {
    attempts += 1;
    if (attempts === 1) throw new Error("backend process did not exit after force stop");
    target.process.exitCode = 0;
    target.process.emit("exit", 0, null);
  };

  await assert.rejects(() => lifecycle.stopActive(stop), /did not exit/);
  assert.equal(lifecycle.isRunning(), true);
  assert.deepEqual(lifecycle.getAllHandles(), [handle]);

  await lifecycle.stopActive(stop);
  assert.equal(attempts, 2);
  assert.equal(lifecycle.isRunning(), false);
  assert.deepEqual(lifecycle.getAllHandles(), []);
});

test("forceStopBackendProcess escalates from SIGTERM to SIGKILL on POSIX", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal escalation test");
    return;
  }

  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => console.log('ignored')); console.log('ready'); setInterval(() => {}, 1000);"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
  });

  const handle = {
    process: child,
    baseUrl: "http://127.0.0.1:43210",
    logPath: "/tmp/backend.log",
    shutdownToken: "token",
    logsClosed: Promise.resolve(),
  };

  try {
    forceStopBackendProcess(handle);
    assert.equal(child.killed, true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);

    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    forceStopBackendProcess(handle);
    const result = await exited;
    assert.equal(result.signal, "SIGKILL");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});
