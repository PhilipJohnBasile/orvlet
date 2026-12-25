// Engine builds (specs/agent-built-inference-engines.md): the Local Host owner of engine-build runs.
// It freezes the run, admits budgeted candidates, reserves and settles every attempt, judges gates
// before performance, seals immutable packages, accepts only a user's selection of a sealed eligible
// candidate, and serves it through the Orvlet Engine's OpenAI-compatible surface.
import {
  canonicalJson,
  candidateProposalSchema,
  ENGINE_BUILD_SCHEMA_VERSION,
  engineBuildWorkspaceKey,
  runRequestSchema,
  type AttemptRecord,
  type CandidateRecord,
  type EngineBuildEvaluation,
  type EngineBuildRunState,
  type FrozenRun,
  type SealManifest,
} from "../domain/engineBuildModel.js";
import { evaluateCandidate } from "../domain/engineBuildEvaluation.js";
import type {
  EngineBuildClock,
  EngineBuildDeviceLockPort,
  EngineBuildInspectorPort,
  EngineBuildRuntimePort,
  EngineBuildServeHandle,
  EngineBuildStorePort,
} from "./ports.js";

export class EngineBuildError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface EngineBuildSnapshot {
  run: FrozenRun;
  state: EngineBuildRunState;
  candidates: CandidateRecord[];
  attempts: AttemptRecord[];
  evaluations: EngineBuildEvaluation[];
}

export interface EngineBuildServiceDeps {
  store: EngineBuildStorePort;
  inspector: EngineBuildInspectorPort;
  runtime: EngineBuildRuntimePort;
  lock: EngineBuildDeviceLockPort;
  clock: EngineBuildClock;
}

export class EngineBuildService {
  private readonly serving = new Map<string, EngineBuildServeHandle>();

  constructor(private readonly deps: EngineBuildServiceDeps) {}

  /** Freezes checkpoint, target, workloads, criteria, budgets and limits; records the baseline. */
  async createRun(input: unknown): Promise<EngineBuildSnapshot> {
    const request = runRequestSchema.parse(input);
    const { inspector, clock, store } = this.deps;
    const checkpoint = await inspector.inspectCheckpoint(request.modelPath);
    const target = await inspector.inspectTarget(request.engineBinary);
    const physicalLimits = await inspector.physicalLimits(request.engineBinary, checkpoint.weightBytes);
    const runId = clock.newId("run");
    const frozen = {
      schemaVersion: ENGINE_BUILD_SCHEMA_VERSION, runId, createdAt: clock.now().toISOString(),
      workspaceKey: engineBuildWorkspaceKey(request), workspacePath: request.workspacePath,
      ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity.trim() } : {}),
      checkpoint, target, workloads: request.workloads, criteria: request.criteria, budgets: request.budgets,
      baselineProfile: request.baselineProfile, physicalLimits,
    } as const;
    const run: FrozenRun = { ...frozen, frozenDigest: clock.sha256(canonicalJson(frozen)) };
    const now = run.createdAt;
    await store.createRun(run, { runId, status: "active", segments: [{ index: 0, startedAt: now, reason: "Run created by the user." }] });
    await this.writeCandidate(run, 0, "baseline", {
      author: "user", rationale: "Baseline: the frozen baseline engine profile.", profile: request.baselineProfile,
      techniques: ["baseline"], rejectedAlternatives: [],
    });
    return this.snapshot(runId);
  }

  /** Every run id in this owner's storage. */
  async listRuns(): Promise<string[]> {
    return this.deps.store.listRuns();
  }

  /** The seal manifest of a candidate, or null when it is not sealed. */
  async readSeal(runId: string, candidateId: string): Promise<SealManifest | null> {
    await this.requireRun(runId);
    return this.deps.store.readSeal(runId, candidateId);
  }

  async snapshot(runId: string): Promise<EngineBuildSnapshot> {
    const { run, state } = await this.requireRun(runId);
    const { store } = this.deps;
    return { run, state, candidates: await store.listCandidates(runId), attempts: await store.listAttempts(runId),
      evaluations: await store.listEvaluations(runId) };
  }

  /** An agent's or user's candidate: validated, budgeted and source-frozen at creation. */
  async proposeCandidate(runId: string, input: unknown): Promise<CandidateRecord> {
    const proposal = candidateProposalSchema.parse(input);
    const { run, state } = await this.requireActive(runId);
    const candidates = await this.deps.store.listCandidates(runId);
    if (candidates.filter((candidate) => candidate.kind === "candidate").length >= run.budgets.maxCandidates) {
      throw new EngineBuildError("budget_exhausted", `The run's candidate budget (${run.budgets.maxCandidates}) is spent.`);
    }
    if (proposal.parentCandidateId && !candidates.some((candidate) => candidate.candidateId === proposal.parentCandidateId)) {
      throw new EngineBuildError("invalid_input", "The parent candidate is not part of this run.");
    }
    const sameProfile = candidates.find((candidate) => canonicalJson(candidate.profile) === canonicalJson(proposal.profile));
    if (sameProfile) throw new EngineBuildError("duplicate_candidate", `Candidate ${sameProfile.candidateId} already uses this profile.`);
    return this.writeCandidate(run, currentSegment(state), "candidate", proposal);
  }

  /**
   * Reserves one attempt, holds the device, measures the candidate on the frozen workloads, settles
   * the attempt (also on failure or cancellation) and records the gate evaluation.
   */
  async evaluate(runId: string, candidateId: string, options: { signal?: AbortSignal } = {}): Promise<{ attempt: AttemptRecord; evaluation: EngineBuildEvaluation | null }> {
    const { run, state } = await this.requireActive(runId);
    const candidate = await this.requireCandidate(runId, candidateId);
    const baselineEvaluation = await this.baselineEvaluation(run);
    if (candidate.kind === "candidate" && !baselineEvaluation) {
      throw new EngineBuildError("baseline_required", "Evaluate the baseline before any candidate.");
    }
    const attempt = await this.reserve(run, currentSegment(state), candidateId, "evaluate");
    const controller = new AbortController();
    const forward = () => controller.abort();
    options.signal?.addEventListener("abort", forward, { once: true });
    const deadline = setTimeout(() => controller.abort(new EngineBuildError("timed_out", "deadline")), run.budgets.attemptDeadlineSeconds * 1000);
    const lock = await this.deps.lock.acquire(`${runId}/${attempt.attemptId}`);
    try {
      const { measurement, processTreeEnded } = await this.deps.runtime.measure({
        engineBinary: run.target.engine.path, modelPath: run.checkpoint.path, profile: candidate.profile,
        workloads: run.workloads, deadlineMs: run.budgets.attemptDeadlineSeconds * 1000, signal: controller.signal,
      });
      const settled: AttemptRecord = { ...attempt, status: "passed", settledAt: this.deps.clock.now().toISOString(), processTreeEnded, measurement };
      await this.deps.store.writeAttempt(settled);
      const baselineAttempt = baselineEvaluation
        ? (await this.deps.store.listAttempts(runId)).find((item) => item.attemptId === baselineEvaluation.attemptId) : undefined;
      const evaluation = evaluateCandidate({
        candidateId, attemptId: attempt.attemptId, measurement,
        baseline: candidate.kind === "baseline" ? null : baselineAttempt?.measurement ?? null,
        criteria: run.criteria, profile: candidate.profile, limits: run.physicalLimits, expectedWorkloadIds: run.workloads.map((workload) => workload.id),
      });
      await this.deps.store.writeEvaluation(runId, evaluation);
      return { attempt: settled, evaluation };
    } catch (error) {
      const reason = controller.signal.reason;
      const status = reason instanceof EngineBuildError && reason.code === "timed_out" ? "timed_out"
        : controller.signal.aborted ? "cancelled" : "failed";
      const settled: AttemptRecord = { ...attempt, status, settledAt: this.deps.clock.now().toISOString(),
        error: error instanceof Error ? error.message.slice(0, 4000) : String(error).slice(0, 4000),
        processTreeEnded: (error as { processTreeEnded?: boolean }).processTreeEnded ?? true };
      await this.deps.store.writeAttempt(settled);
      return { attempt: settled, evaluation: null };
    } finally {
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", forward);
      await lock.release();
    }
  }

  /** Seals an evaluated candidate into an immutable package; failed candidates seal as ineligible. */
  async seal(runId: string, candidateId: string): Promise<SealManifest> {
    const { run } = await this.requireRun(runId);
    const candidate = await this.requireCandidate(runId, candidateId);
    const existing = await this.deps.store.readSeal(runId, candidateId);
    if (existing) return existing;
    const evaluation = (await this.deps.store.listEvaluations(runId)).findLast((item) => item.candidateId === candidateId);
    if (!evaluation) throw new EngineBuildError("not_evaluated", "Only an evaluated candidate can be sealed.");
    const attempts = (await this.deps.store.listAttempts(runId)).filter((item) => item.candidateId === candidateId);
    const evidence = attempts.find((item) => item.attemptId === evaluation.attemptId);
    const limits = [
      `Measured on ${run.target.chip}, ${run.target.osVersion}, ${run.target.physicalMemoryBytes} bytes of unified memory, one request at a time.`,
      `Valid only with Orvlet Engine ${run.target.engine.sha256} and checkpoint ${run.checkpoint.digest}.`,
      `Context up to ${candidate.profile.contextTokens ?? run.baselineProfile.contextTokens ?? "the engine default"} tokens; workloads: ${run.workloads.map((item) => item.id).join(", ")}.`,
    ];
    const notices = [
      "Orvlet Engine: Apache-2.0 (see the Orvlet LICENSE and THIRD-PARTY-NOTICES.md).",
      run.checkpoint.license.file
        ? `Model license: ${run.checkpoint.license.declared ?? "see file"} (${run.checkpoint.license.file}, sha256 ${run.checkpoint.license.sha256}).`
        : `Model license: ${run.checkpoint.license.declared ?? "not declared in the checkpoint"}.`,
    ];
    const runnable = { engineSha256: run.target.engine.sha256, checkpointDigest: run.checkpoint.digest, load: { ...candidate.profile },
      request: { endpoint: "/v1/chat/completions", temperature: 0 } };
    const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
    return this.deps.store.sealPackage(runId, {
      schemaVersion: ENGINE_BUILD_SCHEMA_VERSION, runId, candidateId, frozenDigest: run.frozenDigest,
      checkpointDigest: run.checkpoint.digest, engineSha256: run.target.engine.sha256, candidate, evaluation,
      evidenceAttemptIds: attempts.map((item) => item.attemptId), limits, notices, sealedAt: this.deps.clock.now().toISOString(),
    }, [
      { path: "engine-profile.json", contents: json(runnable) },
      { path: "candidate.json", contents: json(candidate) },
      { path: "evaluation.json", contents: json(evaluation) },
      { path: "measurement.json", contents: json(evidence?.measurement ?? null) },
      ...(evidence?.measurement?.kernelSources ?? []).map((kernel) => ({ path: `kernels/${kernel.name}.metal`, contents: kernel.source })),
      { path: "frozen-run.json", contents: json(run) },
      { path: "LIMITS.txt", contents: `${limits.join("\n")}\n` },
      { path: "NOTICE.txt", contents: `${notices.join("\n")}\n` },
    ]);
  }

  /** The user's selection: only a sealed, unchanged, eligible candidate of this exact checkpoint. */
  async select(runId: string, candidateId: string, by: "user"): Promise<EngineBuildRunState> {
    if (by !== "user") throw new EngineBuildError("forbidden", "Only the user selects a candidate.");
    const { run, state } = await this.requireRun(runId);
    const manifest = await this.deps.store.readSeal(runId, candidateId);
    if (!manifest) throw new EngineBuildError("not_sealed", "Only a sealed candidate can be selected.");
    if (!manifest.evaluation.eligible) throw new EngineBuildError("not_eligible", "This sealed candidate failed a gate and cannot be selected.");
    await this.verifyIntegrity(run, manifest);
    const next: EngineBuildRunState = { ...state, selection: { candidateId, packageDigest: manifest.packageDigest, selectedAt: this.deps.clock.now().toISOString(), by: "user" } };
    await this.deps.store.writeState(next);
    return next;
  }

  /** Serves the selected package after re-verifying the package, checkpoint and engine hashes. */
  async serveSelected(runId: string): Promise<EngineBuildServeHandle> {
    const { run, state } = await this.requireRun(runId);
    if (!state.selection) throw new EngineBuildError("not_selected", "Select a sealed eligible candidate first.");
    if (this.serving.has(runId)) throw new EngineBuildError("busy", "This run's candidate is already being served.");
    const manifest = await this.deps.store.readSeal(runId, state.selection.candidateId);
    if (!manifest || manifest.packageDigest !== state.selection.packageDigest) throw new EngineBuildError("integrity", "The selected package changed.");
    await this.verifyIntegrity(run, manifest);
    const attempt = await this.reserve(run, currentSegment(state), manifest.candidateId, "serve");
    const lock = await this.deps.lock.acquire(`${runId}/${attempt.attemptId}`);
    let handle: EngineBuildServeHandle;
    try {
      handle = await this.deps.runtime.serve({ engineBinary: run.target.engine.path, modelPath: run.checkpoint.path,
        profile: manifest.candidate.profile, signal: new AbortController().signal });
    } catch (error) {
      await lock.release();
      await this.deps.store.writeAttempt({ ...attempt, status: "failed", settledAt: this.deps.clock.now().toISOString(), error: String(error).slice(0, 4000), processTreeEnded: true });
      throw error;
    }
    if (manifest.candidate.profile.fusedDecode) {
      const sealed = manifest.files.filter((file) => file.path.startsWith("kernels/") && file.path.endsWith(".metal"))
        .map((file) => `${file.path.slice("kernels/".length, -".metal".length)}:${file.sha256}`).sort();
      const served = (handle.kernels ?? []).map((kernel) => `${kernel.name}:${kernel.sha256}`).sort();
      if (sealed.length === 0 || canonicalJson(sealed) !== canonicalJson(served)) {
        const result = await handle.stop().catch(() => ({ processTreeEnded: false }));
        await lock.release();
        const message = "The engine generated different kernels than the sealed package; serving is refused.";
        await this.deps.store.writeAttempt({ ...attempt, status: "failed", settledAt: this.deps.clock.now().toISOString(), error: message, processTreeEnded: result.processTreeEnded });
        throw new EngineBuildError("kernel_mismatch", message);
      }
    }
    const wrapped: EngineBuildServeHandle = { ...handle, stop: async () => {
      const result = await handle.stop();
      this.serving.delete(runId);
      await lock.release();
      await this.deps.store.writeAttempt({ ...attempt, status: "passed", settledAt: this.deps.clock.now().toISOString(), processTreeEnded: result.processTreeEnded });
      return result;
    } };
    this.serving.set(runId, wrapped);
    return wrapped;
  }

  /** Stops the run with an explicit reason; sealed evidence is untouched. */
  async stop(runId: string, reason: string): Promise<EngineBuildRunState> {
    const { state } = await this.requireActive(runId);
    const segments = state.segments.map((segment, index) => index === state.segments.length - 1
      ? { ...segment, stoppedAt: this.deps.clock.now().toISOString(), stopReason: reason.slice(0, 1000) } : segment);
    const next: EngineBuildRunState = { ...state, status: "stopped", segments };
    await this.deps.store.writeState(next);
    return next;
  }

  /** Resumes by adding a bounded segment; the frozen inputs must still hash to the same digest. */
  async resume(runId: string, reason: string): Promise<EngineBuildRunState> {
    const { run, state } = await this.requireRun(runId);
    if (state.status !== "stopped") throw new EngineBuildError("invalid_state", "Only a stopped run can resume.");
    const { frozenDigest, ...frozen } = run;
    if (this.deps.clock.sha256(canonicalJson(frozen)) !== frozenDigest) throw new EngineBuildError("integrity", "The frozen run record changed.");
    const checkpoint = await this.deps.inspector.inspectCheckpoint(run.checkpoint.path);
    if (checkpoint.digest !== run.checkpoint.digest) throw new EngineBuildError("integrity", "The checkpoint changed since the run was frozen.");
    const next: EngineBuildRunState = { ...state, status: "active", segments: [...state.segments,
      { index: state.segments.length, startedAt: this.deps.clock.now().toISOString(), reason: reason.slice(0, 1000) }] };
    await this.deps.store.writeState(next);
    return next;
  }

  private async verifyIntegrity(run: FrozenRun, manifest: SealManifest): Promise<void> {
    if (!(await this.deps.store.verifySeal(run.runId, manifest.candidateId))) throw new EngineBuildError("integrity", "A sealed package file changed.");
    const checkpoint = await this.deps.inspector.inspectCheckpoint(run.checkpoint.path);
    if (checkpoint.digest !== manifest.checkpointDigest) throw new EngineBuildError("integrity", "The checkpoint no longer matches the sealed identity.");
    if ((await this.deps.inspector.sha256File(run.target.engine.path)) !== manifest.engineSha256) {
      throw new EngineBuildError("integrity", "The Orvlet Engine binary no longer matches the sealed build record.");
    }
  }

  private async reserve(run: FrozenRun, segment: number, candidateId: string, purpose: AttemptRecord["purpose"]): Promise<AttemptRecord> {
    const attempts = await this.deps.store.listAttempts(run.runId);
    if (attempts.length >= run.budgets.maxAttempts) throw new EngineBuildError("budget_exhausted", `The run's attempt budget (${run.budgets.maxAttempts}) is spent.`);
    const now = this.deps.clock.now();
    const attempt: AttemptRecord = { attemptId: this.deps.clock.newId("attempt"), runId: run.runId, candidateId, segment, purpose,
      reservedAt: now.toISOString(), deadlineAt: new Date(now.getTime() + run.budgets.attemptDeadlineSeconds * 1000).toISOString(), status: "reserved" };
    await this.deps.store.writeAttempt(attempt);
    return attempt;
  }

  private async writeCandidate(run: FrozenRun, segment: number, kind: CandidateRecord["kind"], proposal: Omit<CandidateRecord, "candidateId" | "runId" | "segment" | "kind" | "engineSha256" | "createdAt" | "sourceDigest">): Promise<CandidateRecord> {
    const body = { ...proposal, runId: run.runId, segment, kind, engineSha256: run.target.engine.sha256 };
    const candidate: CandidateRecord = { ...body, candidateId: kind === "baseline" ? "baseline" : this.deps.clock.newId("candidate"),
      createdAt: this.deps.clock.now().toISOString(), sourceDigest: this.deps.clock.sha256(canonicalJson({ profile: proposal.profile, engineSha256: run.target.engine.sha256, checkpoint: run.checkpoint.digest })) };
    await this.deps.store.createCandidate(candidate);
    return candidate;
  }

  private async baselineEvaluation(run: FrozenRun): Promise<EngineBuildEvaluation | undefined> {
    return (await this.deps.store.listEvaluations(run.runId)).findLast((item) => item.candidateId === "baseline");
  }

  private async requireRun(runId: string) {
    const found = await this.deps.store.readRun(runId);
    if (!found) throw new EngineBuildError("not_found", "No such engine-build run.");
    return found;
  }

  private async requireActive(runId: string) {
    const found = await this.requireRun(runId);
    if (found.state.status !== "active") throw new EngineBuildError("invalid_state", "The run is stopped; resume it to continue.");
    return found;
  }

  private async requireCandidate(runId: string, candidateId: string): Promise<CandidateRecord> {
    const candidate = (await this.deps.store.listCandidates(runId)).find((item) => item.candidateId === candidateId);
    if (!candidate) throw new EngineBuildError("not_found", "No such candidate in this run.");
    return candidate;
  }
}

function currentSegment(state: EngineBuildRunState): number {
  return state.segments.at(-1)?.index ?? 0;
}
