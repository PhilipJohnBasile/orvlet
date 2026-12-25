import type { ProviderRegistryView } from "@orvlet/provider";
import { isRemoteWorkspaceIdentity, resolveWorkspaceKey } from "@orvlet/shared";
import { HYBRID_MODEL_ID } from "@orvlet/shared/hybrid-routing";
import { runWithBudget } from "@orvlet/shared/model-pool";
import {
  COUNCIL_PRESETS,
  CROSS_LAB_5X5_PRESETS,
  comparisonModelIdSchema,
  councilSessionConfigSchema,
  planDiverseCrossLabSeats,
} from "@orvlet/shared/model-comparisons";
import {
  CONVENE_COUNCIL_HOST_TIMEOUT_MS,
  CONVENE_COUNCIL_REMOTE_MESSAGE,
  orvletConveneCouncilResponseSchema,
  type OrvletConveneCouncilRequestParams,
  type OrvletConveneCouncilResponse,
} from "@orvlet/shared/orvlet-protocol";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IModelComparisonService } from "./modelComparison.js";

type CouncilProvider = Pick<ProviderRegistryView["providers"][number], "providerId"> & {
  config: Pick<ProviderRegistryView["providers"][number]["config"], "visibility">;
  models: readonly { modelId: string; config: { enabled?: boolean } }[];
};

const logger = createServiceLogger("convene-council");
type FailureCode = Extract<OrvletConveneCouncilResponse, { ok: false }>["code"];
const failure = (code: FailureCode, message: string): OrvletConveneCouncilResponse => ({ ok: false, code, message });

function enabledGroups(providers: readonly CouncilProvider[]): string[][] {
  return providers
    .filter(({ providerId, config }) => providerId !== "external-agent" && config.visibility !== "hidden")
    .map(({ providerId, models }) => models
      .filter(({ modelId, config }) => modelId !== HYBRID_MODEL_ID && config.enabled !== false)
      .map(({ modelId }) => `${providerId}/${modelId}`)
      .filter((id) => comparisonModelIdSchema.safeParse(id).success))
    .filter((models) => models.length > 0);
}

type SettledCouncil = Extract<OrvletConveneCouncilResponse, { ok: true }>;

function waitForCouncil(
  service: IModelComparisonService,
  identity: { comparisonId: string; turnId: string },
  config: Pick<SettledCouncil, "preset" | "chairModel" | "delegateModels">,
  targetBar: number | undefined,
  signal: AbortSignal,
): Promise<SettledCouncil> {
  const { comparisonId, turnId } = identity;
  return new Promise((resolve, reject) => {
    let finished = false;
    let reading = false;
    let dirty = false;
    const subscription = service.onDidChangeComparison((change) => {
      if (change.comparisonId === comparisonId) refresh();
    });
    function finish() {
      finished = true;
      subscription.dispose();
      signal.removeEventListener("abort", abort);
    }
    function abort() {
      finish();
      reject(signal.reason);
    }
    function refresh() {
      if (finished) return;
      if (reading) {
        dirty = true;
        return;
      }
      reading = true;
      void (async () => {
        do {
          dirty = false;
          const view = await service.getComparison({ comparisonId });
          if (finished) return;
          const turn = view?.turns.find((candidate) => candidate.id === turnId);
          if (!view || !turn) throw new Error("The council session was removed.");
          const crossLab = turn.crossLab5x5;
          if (crossLab) {
            const terminal = crossLab.stage === "ratified" || crossLab.stage === "deadlocked" || crossLab.stage === "error" || crossLab.stage === "cancelled" || crossLab.stage === "awaiting_ballot_approval";
            if (!terminal || view.running) continue;
          } else {
            if (turn.answers.some(({ status }) => status === "pending")) continue;
            const chair = turn.council;
            if (chair?.status === "pending" || (!chair && view.running)) continue;
          }
          const chair = turn.council;
          const verdict = chair ? {
            status: chair.status,
            consensus: chair.consensus,
            disagreements: chair.disagreements,
            scores: chair.scores,
            rubricScores: chair.rubricScores,
            dissenterHighlights: chair.dissenterHighlights,
            recommendation: chair.recommendation,
            error: chair.error,
            durationMs: chair.durationMs,
          } : {
            status: crossLab?.ratification ? "done" : "error",
            ...(crossLab?.ratification
              ? { recommendation: crossLab.ratification.actionPlan.slice(0, 4000) }
              : { error: crossLab?.error ?? "The council ended before the chair returned a verdict." }),
          };
          const result = orvletConveneCouncilResponseSchema.parse({
            ok: true,
            ...identity,
            ...config,
            ...(view.councilConfig?.protocol ? { protocol: view.councilConfig.protocol } : {}),
            ...(crossLab?.ratification?.decisionId ? { decisionId: crossLab.ratification.decisionId } : {}),
            ...(crossLab?.ratification?.telemetry ? { effectiveVotes: crossLab.ratification.telemetry.effectiveVotes } : {}),
            ...(crossLab?.ratification?.motionTallies ? { motionTallies: crossLab.ratification.motionTallies } : {}),
            title: view.title,
            delegates: turn.answers.map(({ status, model, text, error, durationMs, inputTokens, outputTokens }) =>
              ({ status: status === "pending" ? "error" : status, model, text, error, durationMs, inputTokens, outputTokens })),
            verdict,
            ...(targetBar !== undefined && chair?.barPassed !== undefined
              ? { barResult: { target: targetBar, passed: chair.barPassed } }
              : {}),
          });
          if (!result.ok) throw new Error("Invalid council result.");
          finish();
          resolve(result);
        } while (dirty);
      })().catch((error: unknown) => {
        if (finished) return;
        finish();
        reject(error);
      }).finally(() => {
        reading = false;
        if (dirty) refresh();
      });
    }
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else refresh();
  });
}

export function createConveneCouncilHost(options: {
  service: IModelComparisonService;
  getProviders(): readonly CouncilProvider[];
}) {
  return async (
    request: OrvletConveneCouncilRequestParams & { signal: AbortSignal },
  ): Promise<OrvletConveneCouncilResponse> => {
    const { workspace, sessionId, prompt, title, preset } = request;
    const workspaceIdentity = workspace.workspaceIdentity?.trim();
    if (workspace.remoteSessionId || isRemoteWorkspaceIdentity(workspaceIdentity ?? "")) {
      return failure("remote_unsupported", CONVENE_COUNCIL_REMOTE_MESSAGE);
    }
    const { service } = options;
    const result = await runWithBudget(async (deadline) => {
      const signal = AbortSignal.any([request.signal, deadline]);
      signal.throwIfAborted();
      const isCrossLab = request.protocol === "cross-lab-5x5";
      const groups = enabledGroups(options.getProviders());
      const eligible = new Set(groups.flat());
      const minRequired = isCrossLab ? 1 : 2;
      if (eligible.size < minRequired) {
        return failure("insufficient_models", isCrossLab
          ? "At least one enabled model is required to convene a 5x5 Cross-Lab Council. Enable a model in Settings -> Models."
          : "At least two enabled models are required to convene a council. Enable another model in Settings -> Models.");
      }
      const defaults = COUNCIL_PRESETS[preset];
      let models: string[];
      let chairModel: string;
      let parsed: ReturnType<typeof councilSessionConfigSchema.safeParse>;
      if (isCrossLab) {
        const rosterPresetId = request.rosterPresetId ?? "research-ml-5x5";
        const templates = CROSS_LAB_5X5_PRESETS[rosterPresetId].seats;
        const candidateList = (request.models ?? [...eligible]).map((id) => ({ id, providerId: id.slice(0, Math.max(0, id.indexOf("/"))) }));
        if (request.models && !request.models.every((model) => eligible.has(model))) {
          return failure("invalid_request", "Choose enabled Council models for every delegate and the chair.");
        }
        const plannedSeats = planDiverseCrossLabSeats(candidateList, templates.slice(0, request.models ? Math.min(templates.length, Math.max(2, request.models.length)) : templates.length));
        models = plannedSeats.map((seat) => seat.model);
        chairModel = request.chairModel ?? models[0]!;
        if (!eligible.has(chairModel)) {
          return failure("invalid_request", "Choose enabled Council models for every delegate and the chair.");
        }
        parsed = councilSessionConfigSchema.safeParse({
          preset,
          protocol: "cross-lab-5x5",
          executionMode: request.executionMode ?? "read-only-agent",
          rosterPresetId,
          quorum: request.quorum ?? Math.min(3, plannedSeats.length),
          autoAdvanceWave2: request.autoAdvanceWave2 ?? true,
          ...(request.initialMotions ? { initialMotions: request.initialMotions } : {}),
          seats: plannedSeats,
          chairModel,
          rubric: request.rubric ?? defaults.rubric,
          autoRunChair: true,
        });
      } else {
        models = request.models ?? [...new Set([...groups.map((group) => group[0]!), ...eligible])].slice(0, 3);
        chairModel = request.chairModel ?? models[0]!;
        if (![...models, chairModel].every((model) => eligible.has(model))) {
          return failure("invalid_request", "Choose enabled Council models for every delegate and the chair.");
        }
        if ((request.dissenterModel && !models.includes(request.dissenterModel)) ||
            Object.keys(request.seatRoles ?? {}).some((model) => !models.includes(model))) {
          return failure("invalid_request", "Assign the dissenter and specialist lenses to selected delegate models.");
        }
        const dissenter = request.dissenterModel ?? (defaults.dissenter ? models.at(-1) : undefined);
        parsed = councilSessionConfigSchema.safeParse({
          preset,
          seats: models.map((model) => ({ model, role: request.seatRoles?.[model], nonVoting: model === dissenter })),
          chairModel,
          rubric: request.rubric ?? defaults.rubric,
          targetBar: request.targetBar,
          autoRunChair: true,
        });
      }
      if (!parsed.success) {
        return failure("invalid_request", preset === "custom" && !request.rubric
          ? "Provide a rubric for a custom Council."
          : parsed.error.issues[0]?.message ?? "Invalid Council configuration.");
      }
      const { id: comparisonId } = await service.createComparison({
        mode: "side-by-side", models, title, config: parsed.data,
        origin: { sessionId, workspaceKey: resolveWorkspaceKey(workspace) },
      });
      signal.throwIfAborted();
      const admitted = service.sendPrompt({
        comparisonId,
        prompt,
        workspacePath: workspace.workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      const stop = () => {
        void service.stopTurn({ comparisonId }).catch(() => {
          logger.warn(undefined, "Could not stop a Council turn");
        });
      };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      try {
        const turnId = (await admitted).turns.at(-1)?.id;
        signal.throwIfAborted();
        if (!turnId) return failure("failed", "The Council turn could not be started.");
        const settled = await waitForCouncil(service, { comparisonId, turnId }, { preset, chairModel, delegateModels: models }, request.targetBar, signal);
        if (isCrossLab && settled.ok && settled.motionTallies?.length && !settled.decisionId) {
          const entry = await service.ratifyCrossLabDecision({
            workspacePath: workspace.workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            comparisonId,
            turnId,
          }).catch(() => null);
          if (entry) return { ...settled, decisionId: entry.decisionId };
        }
        return settled;
      } finally {
        signal.removeEventListener("abort", stop);
      }
    }, CONVENE_COUNCIL_HOST_TIMEOUT_MS);
    if (request.signal.aborted) return failure("cancelled", "The Council was cancelled.");
    if (result.status === "ok") return result.value;
    if (result.status === "timeout") return failure("failed", "The Council exceeded its five-minute limit.");
    logger.warn(undefined, "The Council turn could not be completed");
    return failure("failed", "The Council could not complete. Check Council history for any saved results.");
  };
}
