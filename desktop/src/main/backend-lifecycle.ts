import type { EventEmitter } from "node:events";

import { hasBackendProcessExited } from "./backend-stop.js";

export interface ManagedBackendHandle {
  process: EventEmitter & {
    killed: boolean;
    exitCode?: number | null;
    signalCode?: NodeJS.Signals | null;
    pid?: number;
  };
  logPath: string;
}

export class BackendLifecycle<T extends ManagedBackendHandle> {
  private activeHandle: T | null = null;
  private readonly stoppingHandles = new Set<T>();

  get active(): T | null {
    return this.activeHandle;
  }

  isRunning(): boolean {
    this.pruneExited();
    return this.activeHandle !== null || this.stoppingHandles.size > 0;
  }

  getAllHandles(): T[] {
    this.pruneExited();
    const handles = new Set<T>(this.stoppingHandles);
    if (this.activeHandle) handles.add(this.activeHandle);
    return [...handles];
  }

  set(
    handle: T,
    options: {
      stop: (handle: T) => Promise<void>;
      onUnexpectedExit: (handle: T) => void;
    },
  ): void {
    const previousHandle = this.activeHandle;
    this.activeHandle = handle;
    handle.process.on("exit", () => {
      this.stoppingHandles.delete(handle);
      const wasActive = this.activeHandle === handle;
      if (wasActive) this.activeHandle = null;
      if (wasActive) options.onUnexpectedExit(handle);
    });
    if (previousHandle && previousHandle !== handle) {
      void this.trackStop(previousHandle, options.stop).catch(() => undefined);
    }
  }

  async stopActive(stop: (handle: T) => Promise<void>): Promise<void> {
    if (this.activeHandle) {
      const handle = this.activeHandle;
      this.activeHandle = null;
      if (!hasBackendProcessExited(handle.process)) {
        this.stoppingHandles.add(handle);
      }
    }
    const handles = [...this.stoppingHandles].filter((handle) => {
      if (hasBackendProcessExited(handle.process)) {
        this.stoppingHandles.delete(handle);
        return false;
      }
      return true;
    });
    if (handles.length === 0) return;

    const results = await Promise.allSettled(
      handles.map((handle) => this.trackStop(handle, stop)),
    );
    const firstFailure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (firstFailure) throw firstFailure.reason;
  }

  private async trackStop(handle: T, stop: (handle: T) => Promise<void>): Promise<void> {
    if (hasBackendProcessExited(handle.process)) {
      this.stoppingHandles.delete(handle);
      return;
    }
    this.stoppingHandles.add(handle);
    try {
      await stop(handle);
    } finally {
      if (hasBackendProcessExited(handle.process)) {
        this.stoppingHandles.delete(handle);
      }
    }
  }

  private pruneExited(): void {
    for (const handle of this.stoppingHandles) {
      if (hasBackendProcessExited(handle.process)) {
        this.stoppingHandles.delete(handle);
      }
    }
    if (this.activeHandle && hasBackendProcessExited(this.activeHandle.process)) {
      this.activeHandle = null;
    }
  }
}
