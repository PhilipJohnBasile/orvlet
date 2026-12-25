// `orvlet engine ps|load|import|chat` (specs/persistent-provider-hosts.md, "Engine daemon from the
// command line" and "CLI parity"), on a control connection to the daemon's keeper.
import { writeFile } from "node:fs/promises";
import { buildOrvletEngineOptions, type OrvletEngineOptionSettings } from "@orvlet/shared/orvlet-engine-options";
import { orvletEngineModelSchema, orvletEngineStatusSchema, type OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import { findRunningProviderHost, type ProviderHostControl } from "@orvlet/shared/provider-host-control";
import { engineLoadParams, type Parsed } from "./args.js";
import { runAppBenchCancel, runAppBenchTurns, buildAppBenchReceipt, engineRequestsServed, resolveAppBenchModel, type AppBenchOptions } from "./app-bench.js";
import { runChat } from "./chat.js";
import { estimateLoad, formatLoadEstimate } from "./estimate.js";
import { formatLoadedModel, formatResidentSlots, parseResidentSlots } from "./format.js";
import { executeImport, formatImportPlan, planImport } from "./import.js";

const LOAD_TIMEOUT_MS = 15 * 60_000;

export type WithControl = <T>(action: (control: ProviderHostControl) => Promise<T>) => Promise<{ ok: true; value: T } | { ok: false; code: number }>;

export interface ModelCommandContext {
  parsed: Parsed;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  folder: string;
  home: string;
  env: NodeJS.ProcessEnv;
  withControl: WithControl;
  readSettings: () => Record<string, unknown>;
  dataRoot: (settings: Record<string, unknown>) => string;
}

function parseStatus(value: unknown): OrvletEngineStatus | undefined {
  const parsed = orvletEngineStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function out(context: ModelCommandContext, value: unknown, text: string): void {
  context.stdout.write(context.parsed.json ? `${JSON.stringify(value)}\n` : `${text}\n`);
}

/** Every resident slot; an engine without `loadedModels` falls back to `status.model`. */
export async function runPs(context: ModelCommandContext): Promise<number> {
  const result = await context.withControl(async (control) => {
    const slots = parseResidentSlots(await control.request("loadedModels", undefined, 5_000).catch(() => undefined));
    if (slots) return { slots };
    return { status: parseStatus(await control.request("status", undefined, 5_000)) };
  });
  if (!result.ok) return result.code;
  const { slots, status } = result.value as { slots?: ReturnType<typeof parseResidentSlots>; status?: OrvletEngineStatus };
  if (slots) out(context, { models: slots }, formatResidentSlots(slots));
  else out(context, { model: status?.model ?? null, loadingModel: status?.loadingModel ?? null }, status ? formatLoadedModel(status) : "The engine did not report its status.");
  return 0;
}

export async function runLoad(context: ModelCommandContext): Promise<number> {
  const { parsed } = context;
  if (parsed.estimateOnly) {
    const result = await context.withControl(async (control) => {
      const status = parseStatus(await control.request("status", undefined, 5_000));
      const models = orvletEngineModelSchema.array().safeParse(await control.request("listModels", {}, 120_000));
      if (!models.success) throw new Error("The engine returned a model list this CLI cannot read.");
      return estimateLoad({
        models: models.data,
        model: parsed.model ?? "",
        ...(parsed.draftModel ? { draftModel: parsed.draftModel } : {}),
        ...(parsed.context ? { context: parsed.context } : {}),
        ...(parsed.kvBits ? { kvBits: parsed.kvBits } : {}),
        physicalBytes: status?.memory.physicalBytes ?? 0,
      });
    });
    if (!result.ok) return result.code;
    if ("error" in result.value) {
      context.stderr.write(`${result.value.error}\n`);
      return 1;
    }
    out(context, { estimate: result.value }, formatLoadEstimate(result.value));
    return 0;
  }
  const result = await context.withControl(async (control) =>
    parseStatus(await control.request("load", engineLoadParams(parsed), LOAD_TIMEOUT_MS)),
  );
  if (!result.ok) return result.code;
  out(context, { status: result.value ?? null }, result.value ? `Loaded: ${formatLoadedModel(result.value)}` : "Loaded.");
  return 0;
}

/** The models folder: the running engine's, else the one the desktop settings give the engine. */
async function modelsDirectory(context: ModelCommandContext): Promise<{ directory: string; running: boolean }> {
  const found = await findRunningProviderHost(context.folder);
  if (found.kind === "running") {
    const result = await context.withControl(async (control) => parseStatus(await control.request("status", undefined, 5_000)));
    if (result.ok && result.value?.modelsDirectory) return { directory: result.value.modelsDirectory, running: true };
  }
  const settings = context.readSettings();
  const options = buildOrvletEngineOptions(settings as OrvletEngineOptionSettings, context.dataRoot(settings), context.home) as { modelsDirectory?: string };
  if (!options.modelsDirectory) throw new Error("Orvlet's models folder is not configured.");
  return { directory: options.modelsDirectory, running: found.kind === "running" };
}

export async function runImport(context: ModelCommandContext): Promise<number> {
  const { parsed } = context;
  const { directory, running } = await modelsDirectory(context);
  const plan = await planImport({
    path: parsed.path ?? "",
    ...(parsed.importMode ? { mode: parsed.importMode } : {}),
    ...(parsed.repository ? { repository: parsed.repository } : {}),
    modelsDirectory: directory,
  });
  if ("error" in plan) {
    context.stderr.write(`${plan.error}\n`);
    return 1;
  }
  if (parsed.dryRun) {
    out(context, { dryRun: true, plan }, formatImportPlan(plan, true));
    return 0;
  }
  if (!parsed.json) context.stdout.write(`${formatImportPlan(plan, false)}\n`);
  const files = await executeImport(plan);
  let modelId: string | undefined;
  if (running) {
    const listed = await context.withControl(async (control) =>
      orvletEngineModelSchema.array().safeParse(await control.request("listModels", { refresh: true }, 120_000)),
    );
    if (listed.ok && listed.value.success) {
      modelId = listed.value.data.find((model) => model.path === plan.destination || model.path.startsWith(`${plan.destination}/`))?.id;
    }
  }
  out(
    context,
    { imported: true, destination: plan.destination, mode: plan.mode, files, model: modelId ?? null },
    `Imported into ${plan.destination}.${modelId ? ` Model id: ${modelId}` : running ? " The engine lists it after its next refresh." : " Start the engine to use it (orvlet engine up)."}`,
  );
  return 0;
}

export async function runChatCommand(context: ModelCommandContext): Promise<number> {
  const { parsed } = context;
  const result = await context.withControl(async (control) => {
    let model = parsed.model;
    if (!model) {
      const status = parseStatus(await control.request("status", undefined, 5_000));
      model = status?.model?.alias ?? status?.model?.id ?? undefined;
      if (!model) throw new Error("No model is loaded. Name one: orvlet engine chat <model> (orvlet engine ls lists them).");
    }
    return runChat({ control, parsed, model, stdin: context.stdin, stdout: context.stdout, stderr: context.stderr });
  });
  return result.ok ? result.value : result.code;
}

/** `orvlet engine app-bench` (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"). */
export async function runAppBenchCommand(context: ModelCommandContext): Promise<number> {
  const { parsed } = context;
  const options: AppBenchOptions = {
    ...(parsed.model ? { model: parsed.model } : {}),
    promptTokens: parsed.promptTokens ?? 512,
    maxTokens: parsed.maxTokens ?? 128,
    runs: parsed.runs ?? 3,
    ...(parsed.task ? { task: parsed.task } : {}),
    ...(parsed.workload ? { workload: parsed.workload } : {}),
    ...(parsed.pairs ? { pairs: true } : {}),
    ...(parsed.cancelAfterDeltas !== undefined ? { cancelAfterDeltas: parsed.cancelAfterDeltas } : {}),
  };
  const full = { promptTokens: options.promptTokens ?? 512, maxTokens: options.maxTokens ?? 128, runs: options.runs ?? 3, ...options };
  const turns = await context.withControl(async (control) => {
    const model = await resolveAppBenchModel(control, options.model);
    // Read before the first turn: only an engine that has served nothing makes that turn cold.
    const requestsServedBefore = await engineRequestsServed(control);
    return { model, requestsServedBefore, ...(await runAppBenchTurns({ control, model, options: full, requestsServedBefore })) };
  });
  if (!turns.ok) return turns.code;
  const scenarios = [...turns.value.scenarioRuns];
  if (options.cancelAfterDeltas !== undefined) {
    // The cancel scenario closes its own connection, so it runs on a second connection that
    // carries nothing else; the driver's close is idempotent with the `withControl` teardown.
    const cancel = await context.withControl(async (control) =>
      runAppBenchCancel({ connect: async () => control, model: turns.value.model, options: full }),
    );
    if (!cancel.ok) return cancel.code;
    scenarios.push(cancel.value);
  }
  const receipt = buildAppBenchReceipt({
    model: turns.value.model,
    options: full,
    runs: turns.value.runs,
    scenarioRuns: scenarios,
    requestsServedBefore: turns.value.requestsServedBefore,
  });
  if (parsed.output) await writeFile(parsed.output, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (parsed.json) {
    context.stdout.write(`${JSON.stringify(receipt)}\n`);
  } else {
    for (const run of receipt.runs) {
      const first = run.appFirstTextMs !== undefined && run.appFirstTextMs !== null ? `first text ${(run.appFirstTextMs / 1000).toFixed(2)} s` : "no text";
      const decode = run.appDecodeTokensPerSecond !== undefined && run.appDecodeTokensPerSecond !== null ? `, ${run.appDecodeTokensPerSecond.toFixed(1)} tokens/s` : "";
      const cache = run.cachedTokens !== undefined && run.cachedTokens !== null ? ` (${run.cachedTokens} cached)` : "";
      const mismatch = run.cachePolicyMismatch ? " [cache-policy mismatch]" : "";
      context.stdout.write(`[${run.label} | ${run.residency} ${run.cachePolicy} | ${first}${decode} | total ${(run.appTotalMs / 1000).toFixed(2)} s | output ${run.outputTokens ?? "?"} tokens${cache}${mismatch}]\n`);
    }
    for (const scenario of receipt.scenarioRuns ?? []) {
      context.stdout.write(`[${scenario.scenario}: ${scenario.outcome} after ${scenario.deltasObserved} deltas in ${(scenario.appElapsedMs / 1000).toFixed(2)} s]\n`);
    }
  }
  return receipt.runs.length === 0 ? 1 : 0;
}
