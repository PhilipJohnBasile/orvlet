import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { backgroundHoldReasons, backgroundHoldText, nextUserActive, type TrainingJob } from "@orvlet/shared/train-and-export";
import type { TrainingJobStore } from "./trainingJobStore.js";
import type { TrainingRunner } from "./trainingRunner.js";

type EnginePolicy = {
  backgroundPaused: boolean;
  reasons: readonly string[];
  conditions?: { thermalState?: number; powerSource?: string; lowPowerMode?: boolean };
};

/**
 * Pause leases belong to the training supervisor; policy observations belong to the engine.
 * Rows 1217 and 2809: every fine-tune pauses while the engine's power policy says background work is
 * paused; a job started as `background` additionally yields to the user (system idle time), to heat and
 * to battery, and resumes from its checkpoint when those clear.
 */
export function createTrainingPowerPolicy(store: TrainingJobStore, runner: TrainingRunner,
  chatModel: (id: string) => Promise<OrvletEngineModel>, logger: { warn(message: string): void },
  extra: { sampleIdleSeconds?: () => number | undefined; pollMs?: number; onWorkChange?: () => void } = {}) {
  let powerPolicy: { backgroundPaused: boolean; reasons: readonly string[] } | undefined;
  // The engine's observation and the user's presence are separate inputs; the policy is their union (row 2809).
  let enginePolicy: EnginePolicy | undefined;
  let userActive = false;
  let activitySeen = false;
  // Background jobs sample the idle clock themselves (specs/train-background-yield-row-2809.md): a
  // separate state from the settings-gated studio boolean above, fail-closed until a reading says idle.
  let backgroundUserActive = true;
  let idleReadKnown = false;
  const recompute = () => {
    // After the user has been seen active, "no observation" means released, so a paused job may resume.
    if (!enginePolicy && !userActive) { powerPolicy = activitySeen ? { backgroundPaused: false, reasons: [] } : undefined; return; }
    powerPolicy = {
      backgroundPaused: Boolean(enginePolicy?.backgroundPaused) || userActive,
      reasons: [...(enginePolicy?.reasons ?? []), ...(userActive ? ["user-active"] : [])],
    };
  };
  /** Jobs this supervisor paused (or deferred), with the reasons shown on the job. */
  const powerPaused = new Map<string, { reasons: readonly string[] }>();
  // Jobs started as `background`: the shared job record has no such field (and the store strips unknown
  // fields on load), so the mark lives with the pause leases for this process and is shown on the job
  // view, where the Train page has always read it (`false` after an explicit Resume).
  const backgroundMarks = new Map<string, boolean>();
  let reconcilingPower = false;
  let disposed = false;
  let powerTimer: ReturnType<typeof setInterval> | undefined;

  const hasWork = (): boolean => !disposed && (powerPaused.size > 0 || store.active()?.kind === "train");
  const disarmTimer = (): void => {
    if (powerTimer !== undefined) {
      clearInterval(powerTimer);
      powerTimer = undefined;
    }
  };
  const syncTimer = (): void => {
    if (hasWork()) {
      if (powerTimer === undefined) {
        powerTimer = setInterval(() => void reconcilePower(), extra.pollMs ?? 500);
        powerTimer.unref?.();
      }
    } else {
      disarmTimer();
    }
    extra.onWorkChange?.();
  };

  // Samples the user's idle time for background jobs. A missing sampler, a read that throws or an
  // unusable value counts as unknown, so a background job never runs on a guess.
  const sampleUserActive = (): boolean => {
    let idle: number | undefined;
    try { idle = extra.sampleIdleSeconds?.(); } catch { idle = undefined; }
    idleReadKnown = idle !== undefined && Number.isFinite(idle) && idle >= 0;
    backgroundUserActive = nextUserActive(backgroundUserActive, idle);
    return backgroundUserActive;
  };
  const holdFor = (job: Pick<TrainingJob, "id"> | undefined, forceBackground = false): string[] => {
    const engineReasons = powerPolicy?.backgroundPaused ? [...powerPolicy.reasons] : [];
    if (!forceBackground && !(job && backgroundMarks.get(job.id) === true)) return engineReasons;
    return backgroundHoldReasons({
      userActive: backgroundUserActive || userActive,
      // The studio boolean is only true from a usable reading, so it also proves the idle time is known.
      idleKnown: idleReadKnown || userActive,
      ...(enginePolicy ? { engine: enginePolicy } : {}),
    });
  };
  // This supervisor owns pause leases. The engine supplies policy, never training job state.
  const reconcilePower = async () => {
    if (disposed || reconcilingPower) return;
    if (!hasWork()) {
      syncTimer();
      return;
    }
    reconcilingPower = true;
    try {
      await store.load();
      if (disposed) return;
      sampleUserActive();
      const active = store.active();
      if (active?.kind === "train" && active.state === "running") {
        const reasons = holdFor(active);
        if (reasons.length > 0) {
          powerPaused.set(active.id, { reasons });
          runner.pause(active.id);
        }
        return;
      }
      if (active) return;
      for (const [id, lease] of powerPaused) {
        const job = store.get(id);
        if (!job || ["completed", "failed", "stopped", "interrupted"].includes(job.state)) { powerPaused.delete(id); continue; }
        if (job.state !== "paused" || !job.baseModel) continue;
        const reasons = holdFor(job);
        if (reasons.length > 0) { powerPaused.set(id, { reasons }); continue; }
        let model: Awaited<ReturnType<typeof chatModel>>;
        try { model = await chatModel(job.baseModel); }
        catch (error) { powerPaused.delete(id); throw error; }
        // User Pause/Stop or a newer observation wins over the asynchronous model lookup.
        if (disposed || holdFor(store.get(id)).length > 0 || powerPaused.get(id) !== lease || store.get(id)?.state !== "paused" || store.active()) return;
        powerPaused.delete(id);
        const resumed = runner.apply(id, { type: "command", command: "resume" });
        if (resumed?.state === "queued") void runner.runTraining(id, { modelPath: model.path, userResumed: true });
        return;
      }
    } catch (error) {
      logger.warn(`Training power policy: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      reconcilingPower = false;
      syncTimer();
    }
  };
  const unsubscribeStore = typeof store.subscribe === "function" ? store.subscribe(() => syncTimer()) : undefined;
  syncTimer();

  return {
    apply(policy: EnginePolicy) {
      enginePolicy = { backgroundPaused: policy.backgroundPaused, reasons: [...policy.reasons], ...(policy.conditions ? { conditions: { ...policy.conditions } } : {}) };
      recompute();
      syncTimer();
      void reconcilePower();
    },
    /** Row 2809: true while the user is using the Mac and training is set to run only while they are away. */
    applyActivity(active: boolean) {
      if (userActive === active) return;
      userActive = active;
      activitySeen ||= active;
      recompute();
      syncTimer();
      void reconcilePower();
    },
    applySavedMode(mode: "performance" | "balanced" | "quiet", engineActive: boolean) {
      if (mode !== "performance" || engineActive) return;
      // Release a training admission decision without inventing a native observation.
      enginePolicy = { backgroundPaused: false, reasons: [] };
      recompute();
      syncTimer();
      void reconcilePower();
    },
    assertAllowed() {
      if (userActive) throw new Error("Training is set to run only while you are away. Start it when the Mac is idle, or turn that setting off in Train.");
      if (powerPolicy?.backgroundPaused) throw new Error("Training is paused by the engine power policy. Choose Performance mode to train now.");
    },
    /** Reasons a job started now as `background` would have to wait (empty: it may start). */
    backgroundHold(): string[] {
      sampleUserActive();
      return holdFor(undefined, true);
    },
    /** Marks a job as started in the background, so the poll yields it to the user, heat and battery. */
    markBackground(id: string) { backgroundMarks.set(id, true); syncTimer(); },
    /** An explicit Resume runs the job now: it stops yielding to the user. */
    forgetBackground(id: string) { if (backgroundMarks.has(id)) backgroundMarks.set(id, false); syncTimer(); },
    /** A background job that cannot start yet waits as a paused job; the poll resumes it from step 0. */
    deferBackground(id: string, reasons: readonly string[]) {
      const job = store.get(id);
      if (!job) return;
      backgroundMarks.set(id, true);
      powerPaused.set(id, { reasons });
      store.put({ ...job, state: "paused" });
      syncTimer();
    },
    unclaim(id: string) { powerPaused.delete(id); syncTimer(); },
    hasWork,
    isPolling(): boolean { return powerTimer !== undefined; },
    sync: syncTimer,
    onSystemResume() {
      syncTimer();
      if (hasWork()) void reconcilePower();
    },
    view(job: TrainingJob): TrainingJob {
      const background = backgroundMarks.get(job.id);
      const shown: TrainingJob = background === undefined ? job : ({ ...job, background } as TrainingJob & { readonly background: boolean });
      const lease = powerPaused.get(job.id);
      if (!lease) return shown;
      if (background === true) return { ...shown, detail: backgroundHoldText(lease.reasons) };
      return { ...shown, detail: userActive && !enginePolicy?.backgroundPaused ? "Paused while you use the Mac. It resumes from its last checkpoint when you step away." : `Paused for power (${powerPolicy?.reasons.join(", ") || "power policy"})` };
    },
    dispose() {
      disposed = true;
      unsubscribeStore?.();
      disarmTimer();
    },
  };
}
