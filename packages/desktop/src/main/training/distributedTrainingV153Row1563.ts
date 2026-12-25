import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  distributedCheckpointManifestSchema,
  distributedRankEventSchema,
  distributedTrainingPlanSchema,
  type DistributedCheckpointManifest,
  type DistributedJournalEntry,
  type DistributedRankEvent,
  type DistributedTrainingPlan,
} from "@orvlet/shared/train-and-export";
import type { TrainingProcess } from "./trainingProcess.js";
import { RankFailure, digestFloats, encodeFloats, reduceGradients } from "./distributedReductionV153Row1563.js";

/**
 * Distributed gradient training coordinator (specs/train-distributed-orchestration-row-1563.md).
 *
 * The coordinator owns the declared topology, per-epoch leases with fencing tokens, the gradient
 * barrier and reduction, resource limits and coordinated checkpoints. Ranks only compute gradients
 * for their shard and apply the reduced gradient they are given. Any rank failure aborts the
 * cohort; the next epoch restores every rank from the last committed checkpoint, so no rank can
 * keep an update the others did not apply.
 */

export interface RankSpec {
  readonly rank: number;
  readonly workerId: string;
  readonly route: "local" | "ssh";
  readonly host: string | null;
}

/** Starts one rank process for the given epoch and routes its stdout lines to `onLine`. */
export type RankLauncher = (rank: RankSpec, epoch: number, onLine: (line: string) => void) => TrainingProcess;

export interface DistributedTrainingOptions {
  readonly plan: DistributedTrainingPlan;
  readonly launch: RankLauncher;
  /** Directory that receives `step-N/rank-R.npz`, `step-N/manifest.json` and `latest.json`. */
  readonly checkpointDir: string;
  /** Time allowed for a rank to start and report ready; defaults to 60 s. */
  readonly startTimeoutMs?: number;
  /** How long a failed cohort's processes stay attached to record (and reject) late messages. */
  readonly fenceDrainMs?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  /** Continue from `latest.json` in `checkpointDir` (same job, revisions and world size) instead of step 0. */
  readonly resume?: boolean;
  readonly onJournal?: (entry: DistributedJournalEntry) => void;
  /** Called after each synchronized step is applied by every rank. */
  readonly onStep?: (progress: { step: number; loss: number; stepsApplied: number }) => void;
}

export interface DistributedTrainingResult {
  readonly status: "completed" | "failed" | "cancelled";
  readonly reason: string | null;
  readonly jobId: string;
  /** Step index of `gradients[0]`; non-zero after a resume. */
  readonly firstStep: number;
  readonly stepsApplied: number;
  readonly epochs: number;
  readonly recoveries: number;
  /** Reduced (synchronized) gradient per step, base64 little-endian float32, after any recovery. */
  readonly gradients: readonly string[];
  readonly losses: readonly number[];
  readonly finalParams: string | null;
  readonly finalParamsDigest: string | null;
  readonly checkpoint: DistributedCheckpointManifest | null;
  /** Every update acknowledgement by epoch/rank/step; duplicates are acknowledgements only. */
  readonly applyLog: readonly { epoch: number; rank: number; step: number; duplicate: boolean }[];
  readonly journal: readonly DistributedJournalEntry[];
}

interface Session {
  readonly spec: RankSpec;
  readonly epoch: number;
  readonly token: string;
  link: TrainingProcess | undefined;
  readonly inbox: DistributedRankEvent[];
  notify: (() => void) | undefined;
  failure: RankFailure | undefined;
  fenced: boolean;
  exited: boolean;
}

export async function runDistributedTraining(options: DistributedTrainingOptions): Promise<DistributedTrainingResult> {
  const plan = distributedTrainingPlanSchema.parse(options.plan);
  const now = options.now ?? Date.now;
  const startTimeoutMs = options.startTimeoutMs ?? 60_000;
  const fenceDrainMs = options.fenceDrainMs ?? 0;
  const ranks = [...plan.topology.ranks].sort((a, b) => a.rank - b.rank);
  const journal: DistributedJournalEntry[] = [];
  const applyLog: { epoch: number; rank: number; step: number; duplicate: boolean }[] = [];
  const gradients: string[] = [];
  const losses: number[] = [];
  let baseStep = 0;
  let epoch = 0;
  let recoveries = 0;
  let manifest: DistributedCheckpointManifest | null = null;
  let sessions: Session[] = [];
  const retired: Session[] = [];

  const note = (kind: DistributedJournalEntry["kind"], rank: number | null, step: number | null, detail: string) => {
    const entry: DistributedJournalEntry = { at: Math.max(0, Math.trunc(now())), epoch, kind, rank, step, detail: detail.slice(0, 512) };
    journal.push(entry);
    options.onJournal?.(entry);
  };

  const wake = (session: Session) => {
    const notify = session.notify;
    session.notify = undefined;
    notify?.();
  };

  const onLine = (session: Session, line: string) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      if (!session.fenced) session.failure ??= new RankFailure(session.spec.rank, "protocol", "rank sent a line that is not JSON");
      wake(session);
      return;
    }
    const parsed = distributedRankEventSchema.safeParse(value);
    if (!parsed.success) {
      if (!session.fenced) session.failure ??= new RankFailure(session.spec.rank, "protocol", "rank sent an invalid event");
      wake(session);
      return;
    }
    const event = parsed.data;
    // A fenced session (lost or expired lease) or a token/epoch other than its own grant is stale.
    if (session.fenced || event.token !== session.token || event.epoch !== session.epoch || event.rank !== session.spec.rank) {
      note("stale-message-rejected", session.spec.rank, "step" in event ? event.step : null, `${event.event} from epoch ${event.epoch} rejected`);
      return;
    }
    session.inbox.push(event);
    wake(session);
  };

  const startCohort = async (): Promise<void> => {
    epoch += 1;
    sessions = ranks.map((spec) => ({
      spec,
      epoch,
      token: randomBytes(16).toString("hex"),
      link: undefined,
      inbox: [],
      notify: undefined,
      failure: undefined,
      fenced: false,
      exited: false,
    }));
    for (const session of sessions) {
      const link = options.launch(session.spec, epoch, (line) => onLine(session, line));
      session.link = link;
      void link.exited.then((exit) => {
        session.exited = true;
        if (!session.fenced) {
          session.failure ??= new RankFailure(
            session.spec.rank,
            "exited",
            `rank ${session.spec.rank} ended (${exit.spawnError ?? `code ${exit.code}, signal ${exit.signal}`})`,
          );
        }
        wake(session);
      });
      note("lease-granted", session.spec.rank, null, `worker ${session.spec.workerId}`);
    }
  };

  const send = (session: Session, message: Record<string, unknown>) => {
    session.link?.send(JSON.stringify({ ...message, token: session.token, epoch: session.epoch }));
  };

  /** Waits for one event of `kind` for `step` from the rank; every wait is bounded by its lease. */
  const expect = async <K extends DistributedRankEvent["event"]>(
    session: Session,
    kind: K,
    options2: { step?: number; timeoutMs: number; deadline?: number },
  ): Promise<Extract<DistributedRankEvent, { event: K }>> => {
    const started = now();
    for (;;) {
      const index = session.inbox.findIndex((e) => e.event === kind || e.event === "rejected");
      if (index >= 0) {
        const [event] = session.inbox.splice(index, 1);
        if (event!.event === "rejected") {
          // A rank that cannot set up (missing model, package or data) would fail the same way again: not recoverable.
          throw new RankFailure(session.spec.rank, event!.op === "init" ? "setup" : "rejected", `rank ${session.spec.rank} rejected ${event!.op}: ${event!.reason}`);
        }
        if (options2.step !== undefined && "step" in event! && event.step !== options2.step) {
          throw new RankFailure(session.spec.rank, "protocol", `rank ${session.spec.rank} answered step ${event.step}, expected ${options2.step}`);
        }
        return event as Extract<DistributedRankEvent, { event: K }>;
      }
      if (session.failure) throw session.failure;
      // A retired (fenced) rank is waited on by nobody: a wait left over from a failed step stops here
      // instead of polling until its lease runs out.
      if (session.fenced) throw new RankFailure(session.spec.rank, "lease-expired", `rank ${session.spec.rank} was retired`);
      const timeLeft = Math.min(options2.timeoutMs - (now() - started), options2.deadline !== undefined ? options2.deadline - now() : Infinity);
      if (timeLeft <= 0) {
        const stepLimit = options2.deadline !== undefined && now() >= options2.deadline;
        const failure = new RankFailure(
          session.spec.rank,
          stepLimit ? "limit" : "lease-expired",
          stepLimit ? `step deadline passed waiting on rank ${session.spec.rank}` : `rank ${session.spec.rank} lease expired waiting for ${kind}`,
        );
        note(stepLimit ? "limit-exceeded" : "lease-expired", session.spec.rank, options2.step ?? null, failure.message);
        throw failure;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(timeLeft, 25));
        session.notify = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  };

  const all = <T>(fn: (session: Session) => Promise<T>) => Promise.all(sessions.map(fn));

  const readyCohort = async () => {
    const events = await all(async (session) => {
      send(session, {
        op: "init",
        rank: session.spec.rank,
        worldSize: plan.topology.worldSize,
        seed: plan.seed,
        learningRate: plan.learningRate,
        workload: plan.workload,
      });
      return expect(session, "ready", { timeoutMs: startTimeoutMs });
    });
    for (const event of events) {
      if (event.modelRevision !== plan.model.revision || event.dataRevision !== plan.data.revision) {
        note("revision-rejected", event.rank, null, `model ${event.modelRevision.slice(0, 12)} data ${event.dataRevision.slice(0, 12)} differ from the declared plan`);
        throw new RankFailure(event.rank, "revision", `rank ${event.rank} reported a model or data revision that differs from the plan`);
      }
    }
    const initial = new Set(events.map((e) => e.paramsDigest));
    if (initial.size !== 1) throw new RankFailure(null, "revision", "ranks disagree on their initial parameters");
  };

  const stepFile = (step: number, rank: number) => join(options.checkpointDir, `step-${step}`, `rank-${rank}.npz`);

  const commitCheckpoint = async (step: number): Promise<void> => {
    const events = await all(async (session) => {
      send(session, { op: "checkpoint", path: stepFile(step, session.spec.rank) });
      return expect(session, "checkpoint", { step, timeoutMs: plan.limits.leaseTtlMs });
    });
    const digests = new Set(events.map((e) => e.paramsDigest));
    if (digests.size !== 1) throw new RankFailure(null, "diverged", `ranks disagree on parameters at checkpoint step ${step}`);
    const next: DistributedCheckpointManifest = distributedCheckpointManifestSchema.parse({
      jobId: plan.jobId,
      step,
      epoch,
      paramsDigest: events[0]!.paramsDigest,
      modelRevision: plan.model.revision,
      dataRevision: plan.data.revision,
      worldSize: plan.topology.worldSize,
      ranks: events.map((e) => ({ rank: e.rank, path: e.path, fileDigest: e.fileDigest })),
    });
    const dir = join(options.checkpointDir, `step-${step}`);
    await mkdir(dir, { recursive: true });
    const write = async (name: string) => {
      const target = join(name === "latest.json" ? options.checkpointDir : dir, name);
      await writeFile(`${target}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(`${target}.tmp`, target);
    };
    await write("manifest.json");
    await write("latest.json");
    manifest = next;
    note("checkpoint-committed", null, step, `digest ${next.paramsDigest.slice(0, 12)}`);
  };

  const restoreCohort = async (): Promise<void> => {
    const target = manifest;
    if (!target) return;
    const events = await all(async (session) => {
      const entry = target.ranks.find((r) => r.rank === session.spec.rank);
      if (!entry) throw new RankFailure(session.spec.rank, "protocol", "checkpoint manifest has no entry for the rank");
      send(session, { op: "load", path: entry.path, fileDigest: entry.fileDigest });
      return expect(session, "loaded", { timeoutMs: plan.limits.leaseTtlMs });
    });
    for (const event of events) {
      if (event.step !== target.step || event.paramsDigest !== target.paramsDigest) {
        throw new RankFailure(event.rank, "diverged", `rank ${event.rank} restored a different state than checkpoint step ${target.step}`);
      }
    }
  };

  const runSteps = async (): Promise<void> => {
    const from = manifest?.step ?? 0;
    for (let step = from; step < plan.steps; step++) {
      if (options.signal?.aborted) throw new DOMException("cancelled", "AbortError");
      const deadline = now() + plan.limits.stepTimeoutMs;
      const events = await all(async (session) => {
        send(session, { op: "compute", step });
        return expect(session, "gradient", { step, timeoutMs: plan.limits.leaseTtlMs, deadline });
      });
      const { reduced, loss } = reduceGradients(events, plan.limits.maxGradientBytes, (rank, step, detail) => note("limit-exceeded", rank, step, detail));
      const encoded = encodeFloats(reduced);
      const digest = digestFloats(reduced);
      const acks = await all(async (session) => {
        send(session, { op: "apply", step, gradient: encoded, gradientDigest: digest });
        return expect(session, "applied", { step, timeoutMs: plan.limits.leaseTtlMs, deadline });
      });
      for (const ack of acks) applyLog.push({ epoch, rank: ack.rank, step, duplicate: ack.duplicate });
      if (new Set(acks.map((a) => a.paramsDigest)).size !== 1) throw new RankFailure(null, "diverged", `ranks diverged after step ${step}`);
      gradients[step - baseStep] = encoded;
      losses[step - baseStep] = loss;
      gradients.length = step - baseStep + 1;
      losses.length = step - baseStep + 1;
      note("step-applied", null, step, `loss ${loss.toFixed(6)}`);
      options.onStep?.({ step, loss, stepsApplied: step + 1 });
      const done = step + 1;
      if (done === plan.steps || (plan.checkpointEvery > 0 && done % plan.checkpointEvery === 0)) await commitCheckpoint(done);
    }
  };

  const retire = async (cohort: Session[], drainMs: number) => {
    for (const session of cohort) {
      session.fenced = true;
      retired.push(session);
    }
    if (drainMs > 0) await new Promise((resolve) => setTimeout(resolve, drainMs));
    await Promise.all(cohort.map((session) => session.link?.stop({ request: JSON.stringify({ op: "stop" }), graceMs: 1_000, killMs: 1_000 })));
  };

  const finish = (status: DistributedTrainingResult["status"], reason: string | null, final: { params: string; digest: string } | null): DistributedTrainingResult => ({
    status,
    reason,
    jobId: plan.jobId,
    firstStep: baseStep,
    stepsApplied: baseStep + gradients.length,
    epochs: epoch,
    recoveries,
    gradients: [...gradients],
    losses: [...losses],
    finalParams: final?.params ?? null,
    finalParamsDigest: final?.digest ?? null,
    checkpoint: manifest,
    applyLog: [...applyLog],
    journal: [...journal],
  });

  try {
    if (options.resume) {
      const latest = await readLatestDistributedCheckpoint(options.checkpointDir);
      if (!latest) return finish("failed", "no committed checkpoint to resume from", null);
      if (
        latest.jobId !== plan.jobId ||
        latest.modelRevision !== plan.model.revision ||
        latest.dataRevision !== plan.data.revision ||
        latest.worldSize !== plan.topology.worldSize ||
        latest.step > plan.steps
      ) {
        return finish("failed", "checkpoint belongs to a different job, revision or topology", null);
      }
      manifest = latest;
      baseStep = latest.step;
    }
    for (;;) {
      try {
        await startCohort();
        await readyCohort();
        if (!manifest) await commitCheckpoint(0);
        else await restoreCohort();
        if (recoveries > 0) note("recovered", null, manifest?.step ?? 0, `resumed at step ${manifest?.step ?? 0}`);
        await runSteps();
        const finals = await all(async (session) => {
          send(session, { op: "final" });
          return expect(session, "final", { timeoutMs: plan.limits.leaseTtlMs });
        });
        if (new Set(finals.map((f) => f.paramsDigest)).size !== 1) throw new RankFailure(null, "diverged", "ranks disagree on final parameters");
        const final = { params: finals[0]!.params, digest: finals[0]!.paramsDigest };
        note("completed", null, plan.steps, `digest ${final.digest.slice(0, 12)}`);
        await retire(sessions, 0);
        return finish("completed", null, final);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          await retire(sessions, 0);
          return finish("cancelled", "cancelled", null);
        }
        const failure = error instanceof RankFailure ? error : new RankFailure(null, "protocol", error instanceof Error ? error.message : String(error));
        note("rank-failed", failure.rank, null, `${failure.kind}: ${failure.message}`);
        const terminal = failure.kind === "revision" || failure.kind === "setup" || failure.kind === "limit" && failure.message.includes("maxGradientBytes");
        if (terminal || recoveries >= plan.limits.maxRecoveries) {
          await retire(sessions, 0);
          note("failed", failure.rank, null, failure.message);
          return finish("failed", failure.kind === "revision" ? "revision_mismatch" : failure.message, null);
        }
        recoveries += 1;
        note("recovery-started", failure.rank, null, `recovery ${recoveries}`);
        await retire(sessions, fenceDrainMs);
      }
    }
  } finally {
    // Late messages from retired cohorts are only rejected, never applied.
    await Promise.all(retired.map((session) => session.link?.stop({ graceMs: 500, killMs: 500 }).catch(() => undefined)));
  }
}

/** Reads the newest committed checkpoint manifest, or null when none was committed. */
export async function readLatestDistributedCheckpoint(checkpointDir: string): Promise<DistributedCheckpointManifest | null> {
  try {
    return distributedCheckpointManifestSchema.parse(JSON.parse(await readFile(join(checkpointDir, "latest.json"), "utf8")));
  } catch {
    return null;
  }
}
