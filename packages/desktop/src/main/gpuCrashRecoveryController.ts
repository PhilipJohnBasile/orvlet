// Main owns crash recovery; the settings service remains the only preference writer.
export const GPU_CRASH_RECOVERY_THRESHOLD = 3;
export const GPU_CRASH_RECOVERY_WINDOW_MS = 5 * 60 * 1_000;

export interface GpuProcessExit {
  type: string;
  reason: string;
}

export interface GpuCrashRecoveryPorts {
  enabledAtStartup: boolean;
  readEnabled(): Promise<boolean>;
  persistDisabled(): Promise<void>;
  preferenceSaved(): void;
  askRestart(): Promise<"restart" | "later">;
  askRetry(): Promise<"retry" | "later">;
  relaunch(): Promise<void>;
  isQuitting(): boolean;
  logger: { info(message: string): void; warn(message: string): void };
  now?: () => number;
}

const unexpectedReasons = new Set([
  "abnormal-exit",
  "crashed",
  "oom",
  "launch-failed",
  "integrity-failure",
]);

/** One bounded counter and one in-flight recovery operation for this Main process. */
export class GpuCrashRecoveryController {
  private readonly seen = new WeakSet<object>();
  private crashes: number[] = [];
  private pending: Promise<void> | null = null;
  private revision = 0;
  private recovered = false;
  private disposed = false;

  constructor(private readonly ports: GpuCrashRecoveryPorts) {}

  observe(details: GpuProcessExit, event: object = details): Promise<void> {
    if (
      this.disposed ||
      !this.ports.enabledAtStartup ||
      this.ports.isQuitting() ||
      this.recovered ||
      details.type !== "GPU" ||
      !unexpectedReasons.has(details.reason) ||
      this.seen.has(event)
    ) {
      return Promise.resolve();
    }
    this.seen.add(event);
    if (this.pending) return this.pending;
    const now = this.ports.now?.() ?? performance.now();
    this.crashes = this.crashes.filter(
      (time) => time <= now && now - time <= GPU_CRASH_RECOVERY_WINDOW_MS,
    );
    this.crashes.push(now);
    if (this.crashes.length < GPU_CRASH_RECOVERY_THRESHOLD) return Promise.resolve();
    this.crashes = [];
    // Queue before awaiting any port, so even synchronous event redelivery has one owner.
    const revision = this.revision;
    this.pending = Promise.resolve()
      .then(() => this.recover(revision))
      .catch(() => this.ports.logger.warn("[gpu-recovery] recovery could not complete"))
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  /** Invalidate reads and dialog decisions when an explicit GPU preference change is admitted. */
  preferenceChanged(): void {
    this.revision += 1;
    this.crashes = [];
  }

  dispose(): void {
    this.disposed = true;
    this.preferenceChanged();
  }

  private cancelled(revision: number): boolean {
    return this.disposed || this.ports.isQuitting() || revision !== this.revision;
  }

  private async recover(revision: number): Promise<void> {
    while (!this.cancelled(revision)) {
      try {
        const enabled = await this.ports.readEnabled();
        if (this.cancelled(revision) || !enabled) return;
        await this.ports.persistDisabled();
      } catch {
        if (this.cancelled(revision)) return;
        this.ports.logger.warn("[gpu-recovery] could not save the GPU recovery preference");
        if ((await this.ports.askRetry()) !== "retry" || this.cancelled(revision)) return;
        continue;
      }
      // Never repeatedly override an explicit re-enable later in the same launch.
      this.recovered = true;
      if (this.cancelled(revision)) return;
      this.ports.preferenceSaved();
      // A newer write may have won while our serialized settings update completed.
      if ((await this.ports.readEnabled()) || this.cancelled(revision)) return;
      this.ports.logger.info("[gpu-recovery] GPU acceleration will be disabled after restart");
      if ((await this.ports.askRestart()) !== "restart" || this.cancelled(revision)) return;
      if ((await this.ports.readEnabled()) || this.cancelled(revision)) return;
      await this.ports.relaunch();
      return;
    }
  }
}

export function buildGpuCrashRecoveryMessage() {
  return {
    type: "warning" as const,
    buttons: ["Later", "Restart Now"],
    defaultId: 0,
    cancelId: 0,
    message: "Repeated GPU crashes detected",
    detail:
      "GPU acceleration will be disabled the next time Orvlet starts. Restart Now stops running tasks and restarts Orvlet; Later keeps this session running. You can re-enable it from Help → Troubleshooting → Enable GPU Acceleration… This changes window rendering, not the local model engine's Metal acceleration.",
  };
}

export function buildGpuCrashRecoverySaveError() {
  return {
    type: "error" as const,
    buttons: ["Later", "Retry"],
    defaultId: 0,
    cancelId: 0,
    message: "The GPU recovery setting couldn't be saved.",
    detail:
      "Orvlet detected repeated GPU crashes, but could not save the preference to turn acceleration off. Retry saving it, or try Help → Troubleshooting → Disable GPU Acceleration… later. No restart has been requested.",
  };
}
