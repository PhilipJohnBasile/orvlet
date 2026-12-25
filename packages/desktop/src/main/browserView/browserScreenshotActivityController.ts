import type { BrowserScreenshotActivityLease } from "./browserScreenshotSurfaceContracts.js";
import {
  DesktopBrowserScreenshotTransientRetry,
  isTransientScreenshotCaptureError,
} from "./browserScreenshotTransientRetry.js";
import {
  startBrowserScreenshotTransparentWindowBootstrap,
  TRANSPARENT_WINDOW_PRESENTATION_GRACE_MS,
  type BrowserWindowForTransparentBootstrap,
  type TransparentWindowBootstrap,
} from "./browserTransparentWindowBootstrap.js";

interface BrowserWindowForActivity extends BrowserWindowForTransparentBootstrap {
  webContents: {
    id: number;
    isDestroyed(): boolean;
    capturePage(rect: { x: number; y: number; width: number; height: number }): Promise<unknown>;
  };
}

interface GuestWebContentsForActivity {
  id: number;
  isDestroyed(): boolean;
  readonly hostWebContents: { id: number } | null;
  capturePage(rect: { x: number; y: number; width: number; height: number }): Promise<unknown>;
}

interface ScreenshotActivityState {
  key: string;
  windowId: number;
  webContentsId: number;
  tokens: Map<symbol, { prepared: boolean }>;
  active: boolean;
  nativeCaptures: number;
  drained: Promise<void>;
  resolveDrained(): void;
  invalidationController: AbortController;
  transparentWindowBootstrap?: TransparentWindowBootstrap;
  capturePumpsAllowed: boolean;
  capturePumpStartTimer?: ReturnType<typeof setTimeout>;
  pumps: Record<"owner" | "guest", CapturePumpRuntime>;
}

interface CapturePumpRuntime {
  running: boolean;
  wakeDelay?: () => void;
  transientRetry: DesktopBrowserScreenshotTransientRetry;
}

/** 1×1 detection result: transient state; no self-recoverable failure has been established on the Viz surface yet. */
type CaptureProbeOutcome = { ok: true } | { ok: false; transient: boolean };

const CAPTURE_PROBE_SUCCEEDED: CaptureProbeOutcome = { ok: true };
const CAPTURE_PROBE_FATAL: CaptureProbeOutcome = { ok: false, transient: false };
const CAPTURE_PROBE_TRANSIENT: CaptureProbeOutcome = { ok: false, transient: true };

const ACTIVITY_CAPTURE_RECT = { x: 0, y: 0, width: 1, height: 1 };
const CAPTURING_GUEST_MIN_INTERVAL_MS = 200;

/**
 * Short-lived background activity managed by the owner BrowserWindow.
 *
 * Electron's backgroundThrottling=false wakes all WebContents within the same BrowserWindow.
 * browser-use tabs are also kept alive by the process lifecycle; if the window is permanently closed while building, the window returns to the background
 * renderer, and all guests and GPU continue running. Dynamically changing it to true will not be reverted for hidden modifications.
 * Here the screenshot preparation group maintains a reversible capturer count for both the owner renderer and the target guest;
 * after it finishes, Chromium's original capture lifecycle restores the previous flow, and guests of other windows are not awakened.
 */
export class DesktopBrowserScreenshotActivityController {
  private readonly states = new Map<string, ScreenshotActivityState>();

  constructor(
    private readonly options: {
      fromId(windowId: number): BrowserWindowForActivity | null;
      fromWebContentsId(webContentsId: number): GuestWebContentsForActivity | null;
      allowTransparentWindowBootstrap?: boolean;
      log?(message: string): void;
    },
  ) {}

  acquire(input: {
    windowId: number;
    webContentsId: number;
    requestId: string;
    reason: "browser-screenshot";
  }): BrowserScreenshotActivityLease | undefined {
    const stateKey = this.getStateKey(input.windowId, input.webContentsId);
    let state = this.states.get(stateKey);
    // A released lifetime still owns its original native probes until they settle.
    if (state && !state.active) return undefined;
    if (!state) {
      const targets = this.resolveActivityTargets(input.windowId, input.webContentsId);
      if (!targets) {
        this.options.log?.(
          `[browser-screenshot-activity] acquire skipped windowId=${input.windowId} webContentsId=${input.webContentsId} requestId=${input.requestId}`,
        );
        return undefined;
      }
      const transparentWindowBootstrap = startBrowserScreenshotTransparentWindowBootstrap({
        win: targets.window,
        enabled: this.options.allowTransparentWindowBootstrap === true,
        windowId: input.windowId,
        webContentsId: input.webContentsId,
        requestId: input.requestId,
        log: this.options.log,
      });
      if (transparentWindowBootstrap === false) {
        return undefined;
      }
      const drain = Promise.withResolvers<void>();
      state = {
        key: stateKey,
        windowId: input.windowId,
        webContentsId: input.webContentsId,
        tokens: new Map(),
        active: true,
        nativeCaptures: 0,
        drained: drain.promise,
        resolveDrained: drain.resolve,
        invalidationController: new AbortController(),
        transparentWindowBootstrap,
        capturePumpsAllowed: !transparentWindowBootstrap,
        pumps: {
          owner: { running: false, transientRetry: this.createTransientRetry() },
          guest: { running: false, transientRetry: this.createTransientRetry() },
        },
      };
      this.states.set(stateKey, state);
      this.scheduleCapturePumpsAfterTransparentBootstrap(state);
    } else {
      state.pumps.owner.transientRetry.reset();
      state.pumps.guest.transientRetry.reset();
    }

    const token = Symbol(input.requestId);
    state.tokens.set(token, { prepared: false });
    this.wakeCapturePumps(state);
    this.ensureCapturePumps(state);
    let released = false;
    return {
      invalidated: state.invalidationController.signal,
      drained: state.drained,
      markPrepared: () => {
        if (released) return;
        const leaseState = state.tokens.get(token);
        if (!leaseState || leaseState.prepared) return;
        leaseState.prepared = true;
        this.maybeReleaseTransparentWindowBootstrap(state);
        // Ready Continue to give owner/guest back on the back CopyFromSurface, The worst will be 35s
        // watchdog It all becomes high frequency GPU readback. owner Completed rAF Hold your hand, stop the pump guest
        // Just slow down the hidden page, cut to single in-flight of 5Hz The pulse.
        this.wakeCapturePumps(state);
        this.ensureCapturePumps(state);
      },
      release: () => {
        if (released) return;
        released = true;
        this.releaseToken(stateKey, state, token);
      },
    };
  }

  private releaseToken(stateKey: string, state: ScreenshotActivityState, token: symbol): void {
    if (this.states.get(stateKey) !== state || !state.tokens.delete(token)) return;
    this.wakeCapturePumps(state);
    if (state.tokens.size > 0) return;
    state.active = false;
    this.finishActivityIfDrained(state);
  }

  private finishActivityIfDrained(state: ScreenshotActivityState): void {
    if (
      state.active || state.nativeCaptures > 0 ||
      state.pumps.owner.running || state.pumps.guest.running
    ) return;
    this.releaseTransparentWindowBootstrap(state);
    if (this.states.get(state.key) === state) this.states.delete(state.key);
    state.resolveDrained();
  }

  private async runCapturePump(
    state: ScreenshotActivityState,
    target: "owner" | "guest",
  ): Promise<void> {
    const runtime = state.pumps[target];
    runtime.running = true;
    let pendingStartedAt = Date.now();
    let pending: Promise<CaptureProbeOutcome> | undefined = this.captureOnce(state, target);
    try {
      while (pending) {
        const mode = this.getPumpMode(state, target);
        if (mode === "stopped") {
          const completed = await pending;
          if (!completed.ok) this.invalidateActivity(state, target);
          pending = undefined;
          continue;
        }

        if (mode === "continuous") {
          // Prepare The stage must start the next and wait the first, and guarantee the next owner The two stable exam will not be
          // capturer count Returning to zero hidden The scale; each target Maximum of two in-flight.
          const nextStartedAt = Date.now();
          const next = this.captureOnce(state, target);
          const completed = await pending;
          if (!completed.ok) {
            if (!completed.transient) {
              // Fatal errors fail fast: do not wait for probes that may hang indefinitely (such as capturePage on hidden windows).
              // Invalidate activity immediately; the loop exits via the stopped branch, and captureOnce handles errors internally without unhandled rejections.
              this.invalidateActivity(state, target);
              continue;
            }
            // Recover from transient failure: attempt recovery to keep the capture pump running without losing cadence.
            const recovered = await this.recoverFromPreparingCaptureFailure(
              state,
              runtime,
              target,
              next,
            );
            pending = recovered?.pending;
            continue;
          }
          runtime.transientRetry.reset();
          pending = next;
          pendingStartedAt = nextStartedAt;
          // On hidden windows, Electron's 1x1 capturePage may resolve synchronously or immediately.
          // If pumped continuously without yielding, promise microtasks can starve the event loop,
          // blocking ready IPC, timeouts, watchdogs, and second-instance events, making the app appear hung.
          // Maintain pipelined capture overlap, but yield to the main event loop on every turn.
          await this.waitForContinuousCaptureTurn(state, runtime, target);
          continue;
        }

        const completed = await pending;
        if (!completed.ok) {
          this.invalidateActivity(state, target);
          pending = undefined;
          continue;
        }
        pending = undefined;
        await this.waitForGuestCaptureSlot(state, runtime, pendingStartedAt);
        if (this.getPumpMode(state, target) === "stopped") continue;
        pendingStartedAt = Date.now();
        pending = this.captureOnce(state, target);
      }
    } finally {
      runtime.wakeDelay = undefined;
      runtime.running = false;
      if (this.getPumpMode(state, target) !== "stopped") {
        this.ensureCapturePump(state, target);
      }
      this.finishActivityIfDrained(state);
    }
  }

  /**
   * Cold is activated guest When the first is not synthesized, prepare The stage 1×1 Discovered in the screenshot request
   * the same turn It will hit unfounded Viz surface, Chromium to throw UnknownVizError; Give any
   * One detection failure is a fatal error immediately invalidate It will make the first picture 45ms He was sentenced to death, but only to agent
   * Repeat the whole round.
   * UnknownVizError it is instantaneous — surface similar requests success immediately after creation. first failure to enter this function
   * The momentum has been confirmed; here first the next set of the parallel is expected (in the failure processing period is not allowed to repeat the parallel CopyFromSurface,
   * surface Untold and read back smoke inducting SIGSEGV), Away from the re-examination; the budget is over
   * Or to bring the fatal mistake back to the original failure invalidate the word. Ready after that ( paced The stage)
   * Failure continues to fail immediately and does not relieve.
   */
  private async recoverFromPreparingCaptureFailure(
    state: ScreenshotActivityState,
    runtime: CapturePumpRuntime,
    target: "owner" | "guest",
    next: Promise<CaptureProbeOutcome>,
  ): Promise<{ pending: Promise<CaptureProbeOutcome> } | undefined> {
    const nextCompleted = await next;
    if (this.getPumpMode(state, target) === "stopped") return undefined;
    if (nextCompleted.ok) {
      // The success was accomplished: surface It has appeared, without a need to avoid, and directly restore the normal overflow rhythm.
      runtime.transientRetry.reset();
      return { pending: this.captureOnce(state, target) };
    }
    if (
      !nextCompleted.transient ||
      !runtime.transientRetry.schedule({
        target,
        windowId: state.windowId,
        webContentsId: state.webContentsId,
      })
    ) {
      this.invalidateActivity(state, target);
      return undefined;
    }
    await this.waitForTransientCaptureRetry(state, runtime, target);
    if (this.getPumpMode(state, target) === "stopped") return undefined;
    return { pending: this.captureOnce(state, target) };
  }

  private async captureOnce(
    state: ScreenshotActivityState,
    target: "owner" | "guest",
  ): Promise<CaptureProbeOutcome> {
    if (this.getPumpMode(state, target) === "stopped") return CAPTURE_PROBE_SUCCEEDED;
    const targets = this.resolveActivityTargets(state.windowId, state.webContentsId);
    if (!targets) return CAPTURE_PROBE_FATAL;
    state.nativeCaptures += 1;
    try {
      await targets[target].capturePage(ACTIVITY_CAPTURE_RECT);
      return CAPTURE_PROBE_SUCCEEDED;
    } catch (error) {
      this.options.log?.(
        `[browser-screenshot-activity] capture failed target=${target} windowId=${state.windowId} webContentsId=${state.webContentsId} error=${error instanceof Error ? error.message : String(error)}`,
      );
      return isTransientScreenshotCaptureError(error)
        ? CAPTURE_PROBE_TRANSIENT
        : CAPTURE_PROBE_FATAL;
    } finally {
      state.nativeCaptures -= 1;
      this.finishActivityIfDrained(state);
    }
  }

  private createTransientRetry(): DesktopBrowserScreenshotTransientRetry {
    return new DesktopBrowserScreenshotTransientRetry({ log: this.options.log });
  }

  private ensureCapturePumps(state: ScreenshotActivityState): void {
    if (!state.capturePumpsAllowed) return;
    this.ensureCapturePump(state, "owner");
    this.ensureCapturePump(state, "guest");
  }

  private ensureCapturePump(state: ScreenshotActivityState, target: "owner" | "guest"): void {
    const runtime = state.pumps[target];
    if (runtime.running || this.getPumpMode(state, target) === "stopped") return;
    void this.runCapturePump(state, target);
  }

  private getPumpMode(
    state: ScreenshotActivityState,
    target: "owner" | "guest",
  ): "continuous" | "paced" | "stopped" {
    if (!state.active || state.tokens.size === 0) return "stopped";
    const preparing = Array.from(state.tokens.values()).some((token) => !token.prepared);
    if (preparing) return "continuous";
    return target === "guest" ? "paced" : "stopped";
  }

  private async waitForGuestCaptureSlot(
    state: ScreenshotActivityState,
    runtime: CapturePumpRuntime,
    captureStartedAt: number,
  ): Promise<void> {
    const remainingMs = Math.max(
      0,
      CAPTURING_GUEST_MIN_INTERVAL_MS - (Date.now() - captureStartedAt),
    );
    if (remainingMs === 0 || this.getPumpMode(state, "guest") !== "paced") return;
    await this.waitForPumpTurn(runtime, remainingMs);
  }

  private async waitForContinuousCaptureTurn(
    state: ScreenshotActivityState,
    runtime: CapturePumpRuntime,
    target: "owner" | "guest",
  ): Promise<void> {
    if (this.getPumpMode(state, target) !== "continuous") return;
    await this.waitForPumpTurn(runtime, 0);
  }

  private async waitForTransientCaptureRetry(
    state: ScreenshotActivityState,
    runtime: CapturePumpRuntime,
    target: "owner" | "guest",
  ): Promise<void> {
    if (this.getPumpMode(state, target) === "stopped") return;
    await this.waitForPumpTurn(runtime, runtime.transientRetry.retryDelayMs());
  }

  /** can be wakeCapturePumps A timely wake-up of waiting pump Each turn must be moved out before the pump continues main event loop. */
  private waitForPumpTurn(runtime: CapturePumpRuntime, delayMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (runtime.wakeDelay === finish) runtime.wakeDelay = undefined;
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      runtime.wakeDelay = finish;
    });
  }

  private wakeCapturePumps(state: ScreenshotActivityState): void {
    state.pumps.owner.wakeDelay?.();
    state.pumps.guest.wakeDelay?.();
  }

  private invalidateActivity(state: ScreenshotActivityState, target: "owner" | "guest"): void {
    if (!state.active || state.tokens.size === 0) return;
    state.active = false;
    this.wakeCapturePumps(state);
    if (!state.invalidationController.signal.aborted) {
      // The pump is not enough: coordinator have received lease It is effective, only waiting for the complete
      // surface The obvious failure makes the preparation phase fail immediately Ready It can also be refused to be delayed.
      state.invalidationController.abort(
        new Error(`browser screenshot activity capture failed for ${target}`),
      );
    }
    this.finishActivityIfDrained(state);
  }

  private resolveActivityTargets(
    windowId: number,
    webContentsId: number,
  ):
    | {
        window: BrowserWindowForActivity;
        owner: BrowserWindowForActivity["webContents"];
        guest: GuestWebContentsForActivity;
      }
    | undefined {
    const win = this.options.fromId(windowId);
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return undefined;
    const guest = this.options.fromWebContentsId(webContentsId);
    if (
      !guest ||
      guest.isDestroyed() ||
      guest.id !== webContentsId ||
      guest.hostWebContents?.id !== win.webContents.id
    ) {
      return undefined;
    }
    return { window: win, owner: win.webContents, guest };
  }

  private releaseTransparentWindowBootstrap(state: ScreenshotActivityState): void {
    if (state.capturePumpStartTimer) {
      clearTimeout(state.capturePumpStartTimer);
      state.capturePumpStartTimer = undefined;
    }
    state.transparentWindowBootstrap?.release();
    state.transparentWindowBootstrap = undefined;
  }

  private scheduleCapturePumpsAfterTransparentBootstrap(state: ScreenshotActivityState): void {
    if (!state.transparentWindowBootstrap) return;
    state.capturePumpStartTimer = setTimeout(() => {
      state.capturePumpStartTimer = undefined;
      if (!state.active || this.states.get(state.key) !== state) return;
      state.capturePumpsAllowed = true;
      // showInactive the same turn Inside the CopyFromSurface The time, Viz Not yet established surface,
      // Electron Reported UnknownVizError, actual smoke Even triggered SIGSEGV. First, give the window a limit
      // presentation grace, Start again capturer; if renderer already Ready, Only start guest paced pump.
      this.ensureCapturePumps(state);
      this.maybeReleaseTransparentWindowBootstrap(state);
    }, TRANSPARENT_WINDOW_PRESENTATION_GRACE_MS);
  }

  private maybeReleaseTransparentWindowBootstrap(state: ScreenshotActivityState): void {
    if (
      !state.capturePumpsAllowed ||
      Array.from(state.tokens.values()).some((candidate) => !candidate.prepared)
    ) {
      return;
    }
    this.releaseTransparentWindowBootstrap(state);
  }

  private getStateKey(windowId: number, webContentsId: number): string {
    return `${windowId}:${webContentsId}`;
  }
}
