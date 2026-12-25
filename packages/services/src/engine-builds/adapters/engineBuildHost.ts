// Engine builds on the Local Host (specs/agent-built-inference-engines.md, "Local Host service, window
// and agent tool"): the facade the window (RPC) and the agent's EngineBuild tool (interaction/engineBuild)
// use. The run owner keeps every record; this facade owns only this Host process's transient state: the
// one running evaluation and the serving engines. The bearer token of a served engine leaves it only
// as the stored credential of the model provider the user registered (useAsProvider).
import {
  ENGINE_BUILD_DEFAULT_BUDGETS,
  ENGINE_BUILD_DEFAULT_CRITERIA,
  ENGINE_BUILD_DEFAULT_WORKLOADS,
  engineBuildAgentRequestSchema,
  engineBuildHostRequestSchema,
  type EngineBuildCandidateView,
  type EngineBuildHostResult,
  type EngineBuildRunView,
} from "@orvlet/shared/engine-builds-host";
import type { IEngineBuildHostService } from "../hostContract.js";
import type { EngineBuildService, EngineBuildSnapshot } from "../app/engineBuildService.js";
import type { EngineBuildServeHandle } from "../app/ports.js";

export interface EngineBuildHostOptions {
  /** Resolves the run owner, or a reason it is unavailable (no bundled engine on this Host). */
  service: () => Promise<EngineBuildService | { unavailable: string }>;
  /** The bundled Orvlet Engine binary frozen into new runs. */
  engineBinary?: string;
  /** One chat completion through a served package (injected for tests). */
  fetch?: typeof fetch;
  /**
   * The model-provider owner (specs/agent-built-inference-engines.md, "Model provider"): creates or
   * updates the personal provider named `providerName` with the served endpoint, its bearer token as
   * the provider's stored credential, and the served model id. With `createIfMissing: false` it only
   * updates an existing provider and returns null when there is none.
   */
  providers?: {
    register(input: { providerName: string; baseUrl: string; apiKey: string; modelId: string; contextTokens?: number; createIfMissing: boolean }): Promise<{ providerId: string } | null>;
    find(providerName: string): Promise<{ providerId: string } | null>;
  };
}

/** The provider name a run registers as; stable so a later serve updates the same provider. */
export function engineBuildProviderName(runId: string): string {
  return `Engine build ${runId.slice(0, 12)}`;
}

interface RunningEvaluation {
  runId: string;
  candidateId: string;
  startedAt: string;
  controller: AbortController;
  done: Promise<unknown>;
}

export function createEngineBuildHost(options: EngineBuildHostOptions): IEngineBuildHostService {
  let running: RunningEvaluation | null = null;
  const serving = new Map<string, { candidateId: string; handle: EngineBuildServeHandle }>();
  const fetcher = options.fetch ?? fetch;

  async function owner(): Promise<EngineBuildService> {
    const resolved = await options.service();
    if ("unavailable" in resolved) throw new Error(resolved.unavailable);
    return resolved;
  }

  function view(snapshot: EngineBuildSnapshot, sealed: Map<string, string>): EngineBuildRunView {
    const { run, state } = snapshot;
    const candidates: EngineBuildCandidateView[] = snapshot.candidates.map((candidate) => {
      const attempts = snapshot.attempts.filter((attempt) => attempt.candidateId === candidate.candidateId && attempt.purpose === "evaluate");
      const last = attempts.at(-1);
      const evaluation = snapshot.evaluations.findLast((item) => item.candidateId === candidate.candidateId);
      const isRunning = running?.runId === run.runId && running.candidateId === candidate.candidateId;
      const attempt = isRunning ? "running" : last ? (last.status === "reserved" ? "interrupted" : last.status) : undefined;
      return {
        candidateId: candidate.candidateId,
        kind: candidate.kind,
        author: candidate.author,
        rationale: candidate.rationale,
        profile: { ...candidate.profile },
        segment: candidate.segment,
        ...(attempt ? { attempt } : {}),
        ...(last?.error && !isRunning ? { attemptError: last.error } : {}),
        ...(evaluation
          ? {
              eligible: evaluation.eligible,
              gates: { ...evaluation.gates },
              medianDecodeTokensPerSecond: evaluation.performance.medianDecodeTokensPerSecond,
              decodeVersusBaseline: evaluation.performance.decodeVersusBaseline,
            }
          : {}),
        ...(sealed.has(candidate.candidateId) ? { sealed: true, packageDigest: sealed.get(candidate.candidateId)! } : {}),
      };
    });
    const served = serving.get(run.runId);
    return {
      runId: run.runId,
      createdAt: run.createdAt,
      status: state.status,
      modelPath: run.checkpoint.path,
      checkpointDigest: run.checkpoint.digest,
      engineSha256: run.target.engine.sha256,
      chip: run.target.chip,
      decodeCeilingTokensPerSecond: run.physicalLimits.decodeCeilingTokensPerSecond,
      workloads: run.workloads.map((workload) => ({ id: workload.id, prompt: workload.prompt, maxTokens: workload.maxTokens, repetitions: workload.repetitions })),
      budgets: { maxCandidates: run.budgets.maxCandidates, maxAttempts: run.budgets.maxAttempts, attemptsUsed: snapshot.attempts.length },
      segments: state.segments.map((segment) => ({ index: segment.index, reason: segment.reason, ...(segment.stopReason ? { stopReason: segment.stopReason } : {}) })),
      candidates,
      ...(state.selection ? { selection: { candidateId: state.selection.candidateId, packageDigest: state.selection.packageDigest, selectedAt: state.selection.selectedAt } } : {}),
      ...(running?.runId === run.runId ? { evaluating: { candidateId: running.candidateId, startedAt: running.startedAt } } : {}),
      ...(served ? { serving: { candidateId: served.candidateId, baseUrl: served.handle.baseUrl, modelId: served.handle.modelId } } : {}),
    };
  }

  async function runView(service: EngineBuildService, runId: string): Promise<EngineBuildRunView> {
    const snapshot = await service.snapshot(runId);
    const sealed = new Map<string, string>();
    for (const candidate of snapshot.candidates) {
      const manifest = await service.readSeal(runId, candidate.candidateId);
      if (manifest) sealed.set(candidate.candidateId, manifest.packageDigest);
    }
    const providerName = engineBuildProviderName(runId);
    const provider = await options.providers?.find(providerName).catch(() => null);
    return { ...view(snapshot, sealed), ...(provider ? { provider: { providerId: provider.providerId, providerName } } : {}) };
  }

  /** Points the run's provider at the current serving endpoint; creates it only when asked. */
  async function syncProvider(service: EngineBuildService, runId: string, createIfMissing: boolean): Promise<void> {
    const served = serving.get(runId);
    if (!served || !options.providers) return;
    // The served candidate's frozen context size is the provider model's context window.
    const snapshot = await service.snapshot(runId);
    const contextTokens = snapshot.candidates.find((candidate) => candidate.candidateId === served.candidateId)?.profile.contextTokens;
    await options.providers.register({
      providerName: engineBuildProviderName(runId),
      baseUrl: served.handle.baseUrl,
      apiKey: served.handle.token,
      modelId: served.handle.modelId,
      ...(typeof contextTokens === "number" ? { contextTokens } : {}),
      createIfMissing,
    });
  }

  function startEvaluation(service: EngineBuildService, runId: string, candidateId: string): RunningEvaluation {
    if (running) throw new Error(`An evaluation is already running (${running.runId}/${running.candidateId}); wait for it or cancel it.`);
    if (serving.size > 0) throw new Error("A selected candidate is being served; stop serving before evaluating.");
    const controller = new AbortController();
    const job: RunningEvaluation = {
      runId,
      candidateId,
      startedAt: new Date().toISOString(),
      controller,
      done: Promise.resolve(),
    };
    job.done = service.evaluate(runId, candidateId, { signal: controller.signal }).finally(() => {
      if (running === job) running = null;
    });
    // The attempt record carries the outcome; a rejected evaluation (for example a missing baseline) is
    // still visible to the caller that waits on `done`.
    job.done.catch(() => {});
    running = job;
    return job;
  }

  async function handle(input: unknown): Promise<EngineBuildHostResult> {
    const request = engineBuildHostRequestSchema.parse(input);
    if (request.op === "listRuns") {
      const resolved = await options.service();
      if ("unavailable" in resolved) return { op: "listRuns", available: false, reason: resolved.unavailable, runs: [] };
      const runs = [];
      for (const runId of await resolved.listRuns()) {
        const snapshot = await resolved.snapshot(runId);
        runs.push({
          runId,
          createdAt: snapshot.run.createdAt,
          modelPath: snapshot.run.checkpoint.path,
          status: snapshot.state.status,
          candidates: snapshot.candidates.length,
          ...(snapshot.state.selection ? { selectedCandidateId: snapshot.state.selection.candidateId } : {}),
        });
      }
      runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { op: "listRuns", available: true, runs };
    }
    const service = await owner();
    switch (request.op) {
      case "getRun":
        return { op: "getRun", run: await runView(service, request.runId) };
      case "createRun": {
        if (!options.engineBinary) throw new Error("The bundled Orvlet Engine is not available on this Host.");
        const workloads = request.prompts
          ? request.prompts.map((prompt, index) => ({ ...ENGINE_BUILD_DEFAULT_WORKLOADS[index % ENGINE_BUILD_DEFAULT_WORKLOADS.length]!, id: `workload-${index + 1}`, prompt }))
          : ENGINE_BUILD_DEFAULT_WORKLOADS.map((workload) => ({ ...workload }));
        const created = await service.createRun({
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity.trim() } : {}),
          modelPath: request.modelPath,
          engineBinary: options.engineBinary,
          requestedBy: "user",
          workloads,
          criteria: { ...ENGINE_BUILD_DEFAULT_CRITERIA },
          budgets: { ...ENGINE_BUILD_DEFAULT_BUDGETS },
          baselineProfile: { contextTokens: request.contextTokens },
        });
        return { op: "createRun", run: await runView(service, created.run.runId) };
      }
      case "proposeCandidate":
        await service.proposeCandidate(request.runId, { author: "user", ...request.proposal });
        return { op: "proposeCandidate", run: await runView(service, request.runId) };
      case "evaluate":
        startEvaluation(service, request.runId, request.candidateId);
        return { op: "evaluate", run: await runView(service, request.runId) };
      case "cancelEvaluation":
        if (running?.runId === request.runId) {
          running.controller.abort();
          await running.done.catch(() => {});
        }
        return { op: "cancelEvaluation", run: await runView(service, request.runId) };
      case "seal":
        await service.seal(request.runId, request.candidateId);
        return { op: "seal", run: await runView(service, request.runId) };
      case "select":
        await service.select(request.runId, request.candidateId, "user");
        return { op: "select", run: await runView(service, request.runId) };
      case "serve": {
        if (running) throw new Error("An evaluation is running; wait for it before serving.");
        if (!serving.has(request.runId)) {
          const handleServed = await service.serveSelected(request.runId);
          const snapshot = await service.snapshot(request.runId);
          serving.set(request.runId, { candidateId: snapshot.state.selection!.candidateId, handle: handleServed });
          // A provider registered earlier follows the new endpoint and token (each serve has its own).
          await syncProvider(service, request.runId, false);
        }
        return { op: "serve", run: await runView(service, request.runId) };
      }
      case "useAsProvider": {
        if (!options.providers) throw new Error("Model providers are not available on this Host.");
        if (!serving.has(request.runId)) throw new Error("Serve the selected candidate before using it as a model provider.");
        await syncProvider(service, request.runId, true);
        return { op: "useAsProvider", run: await runView(service, request.runId) };
      }
      case "chat": {
        const served = serving.get(request.runId);
        if (!served) throw new Error("Serve the selected candidate before chatting with it.");
        const response = await fetcher(`${served.handle.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${served.handle.token}` },
          body: JSON.stringify({ model: served.handle.modelId, messages: [{ role: "user", content: request.prompt }], max_tokens: request.maxTokens, temperature: 0, stream: false }),
          signal: AbortSignal.timeout(120_000),
        });
        if (!response.ok) throw new Error(`The served engine answered HTTP ${response.status}.`);
        const body = (await response.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
        const choice = body.choices?.[0];
        return { op: "chat", run: await runView(service, request.runId), text: choice?.message?.content ?? "", finishReason: choice?.finish_reason ?? "unknown" };
      }
      case "stopServing": {
        const served = serving.get(request.runId);
        if (served) {
          serving.delete(request.runId);
          await served.handle.stop();
        }
        return { op: "stopServing", run: await runView(service, request.runId) };
      }
      case "stop":
        await service.stop(request.runId, request.reason);
        return { op: "stop", run: await runView(service, request.runId) };
      case "resume":
        await service.resume(request.runId, request.reason);
        return { op: "resume", run: await runView(service, request.runId) };
    }
  }

  function describe(run: EngineBuildRunView): string {
    const lines = [
      `Run ${run.runId} (${run.status}) on ${run.modelPath}, ${run.chip}; decode ceiling ${run.decodeCeilingTokensPerSecond.toFixed(0)} tok/s.`,
      `Budgets: ${run.candidates.filter((item) => item.kind === "candidate").length}/${run.budgets.maxCandidates} candidates, ${run.budgets.attemptsUsed}/${run.budgets.maxAttempts} attempts.`,
      `Workloads: ${run.workloads.map((workload) => `${workload.id} (${workload.maxTokens} tokens x${workload.repetitions})`).join(", ")}.`,
      "Candidates:",
      ...run.candidates.map((candidate) => {
        const gates = candidate.gates ? Object.entries(candidate.gates).map(([name, gate]) => `${name} ${gate.passed ? "pass" : "FAIL"}`).join(", ") : "not evaluated";
        const speed = candidate.medianDecodeTokensPerSecond !== undefined ? `, ${candidate.medianDecodeTokensPerSecond.toFixed(1)} tok/s (${candidate.decodeVersusBaseline?.toFixed(3)}x baseline)` : "";
        return `- ${candidate.candidateId} [${candidate.kind}, ${candidate.author}] profile ${JSON.stringify(candidate.profile)}: ${candidate.attempt ?? "no attempt"}${candidate.attemptError ? ` (${candidate.attemptError.slice(0, 200)})` : ""}; ${gates}${speed}${candidate.eligible !== undefined ? `; eligible ${candidate.eligible}` : ""}${candidate.sealed ? "; sealed" : ""}`;
      }),
      ...(run.selection ? [`Selected by the user: ${run.selection.candidateId}.`] : []),
      "Only the user can select, serve, stop or resume this run, in Settings > Model library > Engine builds.",
    ];
    return lines.join("\n");
  }

  async function agent(input: unknown, context: { agentName: string; workspacePath: string; workspaceIdentity?: string; signal?: AbortSignal }): Promise<string> {
    const request = engineBuildAgentRequestSchema.parse(input);
    const service = await owner();
    const workspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
    const ownRun = async (runId: string) => {
      const snapshot = await service.snapshot(runId);
      if (snapshot.run.workspaceKey !== workspaceKey) throw new Error(`Run ${runId} belongs to another workspace.`);
      return snapshot;
    };
    if (request.action === "status") {
      if (request.runId) {
        await ownRun(request.runId);
        return describe(await runView(service, request.runId));
      }
      const mine = [];
      for (const runId of await service.listRuns()) {
        const snapshot = await service.snapshot(runId);
        if (snapshot.run.workspaceKey === workspaceKey) mine.push(`- ${runId} (${snapshot.state.status}) ${snapshot.run.checkpoint.path}, ${snapshot.candidates.length} candidate(s)`);
      }
      return mine.length ? ["Engine-build runs of this workspace:", ...mine].join("\n") : "This workspace has no engine-build run. The user creates one in Settings > Model library > Engine builds.";
    }
    await ownRun(request.runId);
    if (request.action === "cancel") {
      if (running?.runId !== request.runId) return "No evaluation of this run is running.";
      running.controller.abort();
      await running.done.catch(() => {});
      return "The running evaluation was cancelled; its attempt settles as cancelled.";
    }
    if (request.action === "propose_candidate") {
      const candidate = await service.proposeCandidate(request.runId, { author: `agent:${context.agentName}`, ...request.proposal });
      return `Proposed ${candidate.candidateId} (source digest ${candidate.sourceDigest.slice(0, 12)}…). Evaluate it with action "evaluate".\n\n${describe(await runView(service, request.runId))}`;
    }
    const job = startEvaluation(service, request.runId, request.candidateId);
    const onAbort = () => job.controller.abort();
    context.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await job.done;
    } finally {
      context.signal?.removeEventListener("abort", onAbort);
    }
    return describe(await runView(service, request.runId));
  }

  return {
    handle,
    agent,
    async dispose() {
      running?.controller.abort();
      await running?.done.catch(() => {});
      for (const [runId, served] of serving) {
        serving.delete(runId);
        await served.handle.stop().catch(() => {});
      }
    },
  };
}
