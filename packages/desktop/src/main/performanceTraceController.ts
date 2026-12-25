import type { PerformanceTraceAction, PerformanceTraceState } from "@orvlet/shared";

export interface PerformanceTracePorts {
  recoveryDirectory: string;
  allocateTracePath(): Promise<string>;
  startRecording(): Promise<void>;
  stopRecording(path: string): Promise<void>;
  fileSize(path: string): Promise<number>;
  selectSavePath(): Promise<string | null>;
  copyTrace(source: string, destination: string): Promise<void>;
  now(): number;
  changed(state: PerformanceTraceState): void;
  warn(message: string, error: unknown): void;
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Single Main-process owner of the application's user-requested native tracing session. */
export class PerformanceTraceController {
  private state: PerformanceTraceState;
  private flight?: Promise<PerformanceTraceState>;
  private shuttingDown = false;

  constructor(private readonly ports: PerformanceTracePorts) {
    this.state = { revision: 0, phase: "idle", recoveryDirectory: ports.recoveryDirectory };
  }

  snapshot(): PerformanceTraceState {
    return { ...this.state };
  }

  private update(patch: Partial<PerformanceTraceState>): PerformanceTraceState {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    const snapshot = this.snapshot();
    try {
      this.ports.changed(snapshot);
    } catch (error) {
      // Renderer delivery cannot turn a successful native transition into an owner-state failure.
      this.ports.warn("[performance-trace] state delivery failed", error);
    }
    return snapshot;
  }

  async control(action: PerformanceTraceAction): Promise<PerformanceTraceState> {
    if (this.shuttingDown)
      throw new Error("Orvlet is closing. The trace is being preserved locally.");
    if (action === "start") return this.start();
    if (action === "stop") return this.stop();
    return this.save();
  }

  private track(operation: () => Promise<PerformanceTraceState>): Promise<PerformanceTraceState> {
    const pending = operation().finally(() => {
      if (this.flight === pending) this.flight = undefined;
    });
    this.flight = pending;
    return pending;
  }

  private start(): Promise<PerformanceTraceState> {
    if (this.state.phase !== "idle" && this.state.phase !== "file-failed") {
      return Promise.reject(
        new Error("A performance trace is already active. Stop and save it first."),
      );
    }
    this.update({
      phase: "starting",
      error: undefined,
      tracePath: undefined,
      sizeBytes: undefined,
      savedPath: undefined,
      startedAt: undefined,
    });
    return this.track(async () => {
      try {
        const tracePath = await this.ports.allocateTracePath();
        await this.ports.startRecording();
        return this.update({ phase: "recording", tracePath, startedAt: this.ports.now() });
      } catch (error) {
        return this.update({
          phase: "idle",
          error: `Recording could not start: ${message(error)}`,
        });
      }
    });
  }

  private stop(): Promise<PerformanceTraceState> {
    if (this.state.phase === "stopping" && this.flight) return this.flight;
    if (
      (this.state.phase !== "recording" && this.state.phase !== "stop-failed") ||
      !this.state.tracePath
    ) {
      return Promise.reject(new Error("There is no active performance trace to stop."));
    }
    const tracePath = this.state.tracePath;
    this.update({ phase: "stopping", error: undefined });
    return this.track(async () => {
      try {
        await this.ports.stopRecording(tracePath);
      } catch (error) {
        return this.update({
          phase: "stop-failed",
          error: `Recording state is unknown. Retry stop: ${message(error)}`,
        });
      }
      try {
        const sizeBytes = await this.ports.fileSize(tracePath);
        if (sizeBytes <= 0) throw new Error("The trace file is empty.");
        return this.update({ phase: "ready", sizeBytes });
      } catch (error) {
        return this.update({
          phase: "file-failed",
          error: `Recording stopped, but the trace file could not be read: ${message(error)}`,
        });
      }
    });
  }

  private save(): Promise<PerformanceTraceState> {
    if (this.state.phase === "saving" && this.flight) return this.flight;
    if (this.state.phase !== "ready" || !this.state.tracePath) {
      return Promise.reject(new Error("Stop the performance trace before saving it."));
    }
    const tracePath = this.state.tracePath;
    this.update({ phase: "saving", error: undefined });
    return this.track(async () => {
      try {
        const savedPath = await this.ports.selectSavePath();
        if (!savedPath) return this.update({ phase: "ready" });
        if (savedPath !== tracePath) await this.ports.copyTrace(tracePath, savedPath);
        return this.update({ phase: "idle", savedPath });
      } catch (error) {
        return this.update({
          phase: "ready",
          error: `The trace was kept locally but could not be saved: ${message(error)}`,
        });
      }
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const finalize = async () => {
      // Finalization never depends on a native save dialog still open in a renderer window.
      if (this.state.phase === "starting" || this.state.phase === "stopping") await this.flight;
      if (this.state.phase === "recording" || this.state.phase === "stop-failed") await this.stop();
      if (this.state.phase === "stop-failed" || this.state.phase === "file-failed") {
        this.ports.warn("[performance-trace] shutdown finalization failed", this.state.error);
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        finalize(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.ports.warn(
              "[performance-trace] shutdown finalization exceeded five seconds",
              this.state.phase,
            );
            resolve();
          }, 5_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
