// `orvlet engine app-bench` (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"): the
// application-side benchmark timing over the keeper's `chat` relay, on the same pinned workload
// as the native `orvlet-engine bench`. Clocks are the CLI's own on the relayed stream (they
// include the relay hop); token counts come from the engine's `usage`. Nothing is written except
// the receipt the caller asks for.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { orvletEngineStatusSchema } from "@orvlet/shared/orvlet-engine";
import { chatTurn, type ChatMessage } from "./chat.js";

export const APP_BENCH_OBJECT = "orvlet.appBenchmark";
export const APP_BENCH_VERSION = "0.1.0";
/** The follow-up line mirrors the native bench, so cells stay comparable across paths. */
export const APP_BENCH_FOLLOW_UP_LINE = "Now say it in one sentence.";
const APP_BENCH_TIMEOUT_MS = 30 * 60_000;

/** The prompt words mirror `EngineBenchmark.prompt` exactly (same order, no empty words). */
const BENCH_WORDS = (
  "The engine measures how quickly a local model reads a long prompt and writes an answer. " +
  "Each paragraph repeats plain sentences about rivers, mountains, libraries, markets, clocks and gardens, " +
  "so the text is ordinary and the tokenizer sees common words."
).split(" ").filter((word) => word.length > 0);

/** The pinned prompt. `task` is `summarize` unless it is exactly `copy` (the engine's rule). Pure. */
export function appBenchPrompt(tokens: number, nonce: string, task = "summarize"): string {
  let text = `Benchmark ${nonce}.\n`;
  let count = 0;
  // The engine's budget is integer arithmetic: max(4, (tokens - 24) * 10 / 14), truncated.
  const budget = Math.max(4, Math.floor(((tokens - 24) * 10) / 14));
  while (count < budget) {
    text += `${BENCH_WORDS[count % BENCH_WORDS.length]} `;
    count += 1;
  }
  return text + (task === "copy" ? "\nRepeat the text above word for word." : "\nSummarize the text above in a few sentences.");
}

/**
 * The workload pin. The rule mirrors `EngineBenchmark.promptSHA256`: `role\\ncontent` lines of
 * every message in order, joined by `\\n`, SHA-256 over the UTF-8. A run with the same messages
 * on another path hashes identically. Pure.
 */
export function appBenchPromptSHA256(messages: readonly Pick<ChatMessage, "role" | "content">[]): string {
  const joined = messages.map((message) => `${message.role}\n${message.content}`).join("\n");
  return createHash("sha256").update(joined, "utf8").digest("hex");
}

/** One measured application turn. Times are app-observed on the relayed stream. */
export const appBenchRunSchema = z.object({
  label: z.string().max(128),
  residency: z.enum(["cold", "resident"]),
  cachePolicy: z.enum(["fresh_kv", "reused_kv"]),
  promptSHA256: z.string().length(64),
  promptTokens: z.number().int().nonnegative().nullish(),
  cachedTokens: z.number().int().nonnegative().nullish(),
  outputTokens: z.number().int().nonnegative().nullish(),
  /** True when the observed policy contradicts the run's cell; the sample is kept, never re-labeled. */
  cachePolicyMismatch: z.boolean().nullish(),
  followUp: z.boolean().nullish(),
  /** Dispatch to the first visible delta, relay hop included. Null when no text arrived. */
  appFirstTextMs: z.number().nonnegative().nullish(),
  /** Output tokens after the first over the first-to-last delta window; null when unmeasurable. */
  appDecodeTokensPerSecond: z.number().nonnegative().nullish(),
  /** Dispatch to the relayed answer completing. */
  appTotalMs: z.number().nonnegative(),
  finishReason: z.string().max(64).nullish(),
});
export type AppBenchRun = z.infer<typeof appBenchRunSchema>;

export const appBenchScenarioSchema = z.object({
  scenario: z.enum(["cancellation", "engine_error"]),
  outcome: z.string().max(64),
  /** Non-empty text deltas observed before the scenario ended. */
  deltasObserved: z.number().int().nonnegative(),
  /** Dispatch to the scenario ending (the cancel close, or the relay's error). */
  appElapsedMs: z.number().nonnegative(),
  promptSHA256: z.string().length(64).nullish(),
  note: z.string().max(1024).nullish(),
});
export type AppBenchScenario = z.infer<typeof appBenchScenarioSchema>;

export const appBenchReceiptSchema = z.object({
  object: z.literal(APP_BENCH_OBJECT),
  version: z.string().max(32),
  createdAt: z.string().max(64),
  workload: z.record(z.string().max(64), z.string().max(512)),
  model: z.string().min(1).max(2048),
  settings: z.object({
    promptTokens: z.number().int(),
    maxTokens: z.number().int(),
    runs: z.number().int(),
    task: z.string().max(32),
    pairs: z.boolean(),
    temperature: z.number(),
  }),
  runs: z.array(appBenchRunSchema).max(40),
  /**
   * Requests the engine's status reported as served before the first measured turn. The first
   * turn is `cold` only when this is 0 (the process's first request after the model load);
   * otherwise it is `resident` and the cold cell is declared unavailable. Null when unknown.
   */
  engineRequestsServedBefore: z.number().int().nonnegative().nullish(),
  pairCells: z
    .array(z.object({ label: z.string().max(64), runIndices: z.array(z.number().int().nonnegative()).max(40), note: z.string().max(1024).nullish() }))
    .max(8)
    .nullish(),
  scenarioRuns: z.array(appBenchScenarioSchema).max(8).nullish(),
  summary: z
    .object({
      medianAppFirstTextMs: z.number().nonnegative().nullish(),
      medianAppTotalMs: z.number().nonnegative().nullish(),
      medianAppDecodeTokensPerSecond: z.number().nonnegative().nullish(),
    })
    .nullish(),
});
export type AppBenchReceipt = z.infer<typeof appBenchReceiptSchema>;

export interface AppBenchOptions {
  model?: string;
  promptTokens?: number;
  maxTokens?: number;
  runs?: number;
  task?: string;
  /** Pinned-workload label (`<label> run <n>` nonces); omitted keeps per-run UUIDs. */
  workload?: string;
  /** Every run gets a follow-up repeating its conversation plus one user line. */
  pairs?: boolean;
  /** Cancel a request after this many non-empty deltas (its own connection, then reconnect). */
  cancelAfterDeltas?: number;
}

/**
 * The control surface the driver needs (one request method plus close for the cancel scenario).
 * `ProviderHostControl` satisfies it; the casts at the `chatTurn` call sites narrow from this
 * owned interface to the relay's full one.
 */
export interface AppBenchControl {
  request(method: string, params?: Record<string, unknown>, timeoutMs?: number, onEvent?: (event: Record<string, unknown>) => void): Promise<unknown>;
  close(): void;
}

type ChatTurnControl = Parameters<typeof chatTurn>[0];
function asChatControl(control: AppBenchControl): ChatTurnControl {
  return control as ChatTurnControl;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function nonceFor(workload: string | undefined, kind: string, index: number): string {
  if (workload) return `${workload} ${kind} ${index + 1}`;
  return `${kind} ${index + 1} ${randomUUID()}`;
}

async function resolveModel(control: AppBenchControl, explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const status = orvletEngineStatusSchema.safeParse(await control.request("status", undefined, 5_000));
  const id = status.success ? (status.data.model?.id ?? status.data.model?.alias) : undefined;
  if (!id) throw new Error("No model is loaded. Name one: orvlet engine app-bench <model> (orvlet engine ls lists them).");
  return id;
}

/** The loaded model for the bench: the named one, else the selected slot. Exported for the command. */
export async function resolveAppBenchModel(control: AppBenchControl, explicit?: string): Promise<string> {
  return resolveModel(control, explicit);
}

/**
 * How many requests the engine has served so far, from its status; undefined when the status
 * does not say. Read before the first measured turn: only a count of 0 makes that turn `cold`.
 */
export async function engineRequestsServed(control: AppBenchControl): Promise<number | undefined> {
  const status = orvletEngineStatusSchema.safeParse(await control.request("status", undefined, 5_000));
  return status.success ? status.data.requestsServed : undefined;
}

/**
 * The residency of the bench's first turn: `cold` only when the engine reports zero served
 * requests (the process's first request after the model load); an unknown or positive count is
 * `resident`, never a claimed cold. Pure.
 */
export function firstTurnResidency(requestsServedBefore: number | undefined): "cold" | "resident" {
  return requestsServedBefore === 0 ? "cold" : "resident";
}

function policyOf(cached?: number): "fresh_kv" | "reused_kv" {
  return cached !== undefined && cached > 0 ? "reused_kv" : "fresh_kv";
}

/** One completed relay turn as a receipt run. A turn with no visible text keeps no first-text clock. Pure. */
function turnRun(input: {
  label: string;
  residency: "cold" | "resident";
  messages: ChatMessage[];
  turn: { text: string; finishReason: string | null; usage: { promptTokens?: number; cachedPromptTokens?: number; completionTokens?: number }; stats: { timeToFirstTokenMs?: number; tokensPerSecond?: number; totalMs: number } };
  expected: "fresh_kv" | "reused_kv";
  followUp?: true;
}): AppBenchRun {
  const { label, residency, messages, turn, expected, followUp } = input;
  const policy = policyOf(turn.usage.cachedPromptTokens);
  return {
    label,
    residency,
    cachePolicy: policy,
    ...(policy !== expected ? { cachePolicyMismatch: true as const } : {}),
    ...(followUp ? { followUp } : {}),
    promptSHA256: appBenchPromptSHA256(messages),
    ...(turn.usage.promptTokens !== undefined ? { promptTokens: turn.usage.promptTokens } : {}),
    ...(turn.usage.cachedPromptTokens !== undefined ? { cachedTokens: turn.usage.cachedPromptTokens } : {}),
    ...(turn.usage.completionTokens !== undefined ? { outputTokens: turn.usage.completionTokens } : {}),
    ...(turn.stats.timeToFirstTokenMs !== undefined ? { appFirstTextMs: turn.stats.timeToFirstTokenMs } : {}),
    ...(turn.stats.tokensPerSecond !== undefined ? { appDecodeTokensPerSecond: turn.stats.tokensPerSecond } : {}),
    appTotalMs: turn.stats.totalMs,
    ...(turn.finishReason ? { finishReason: turn.finishReason } : {}),
  };
}

/**
 * The measured turns (runs plus their pairs follow-ups) on one control connection. Never closes
 * it. A turn the relay fails becomes an `engine_error` scenario sample and the bench continues
 * with the remaining turns, so one failure cannot hide the raw samples around it.
 */
export async function runAppBenchTurns(input: {
  control: AppBenchControl;
  model: string;
  options: Required<Pick<AppBenchOptions, "promptTokens" | "maxTokens" | "runs">> & AppBenchOptions;
  /** The engine's served-request count before the first turn (`engineRequestsServed`); only 0 makes it cold. */
  requestsServedBefore: number | undefined;
  clock?: () => number;
}): Promise<{ runs: AppBenchRun[]; scenarioRuns: AppBenchScenario[] }> {
  const { control, model, options, requestsServedBefore, clock } = input;
  const task = options.task ?? "summarize";
  const runs: AppBenchRun[] = [];
  const scenarioRuns: AppBenchScenario[] = [];
  for (let index = 0; index < options.runs; index += 1) {
    const messages: ChatMessage[] = [
      { role: "user", content: appBenchPrompt(options.promptTokens, nonceFor(options.workload, "run", index), task) },
    ];
    const residency = index === 0 ? firstTurnResidency(requestsServedBefore) : "resident";
    try {
      const turn = await chatTurn(asChatControl(control), { model, messages, maxTokens: options.maxTokens, temperature: 0 }, () => {}, clock);
      runs.push(turnRun({
        label: options.workload ? `${options.workload} run ${index + 1}` : `run ${index + 1}`,
        residency,
        messages,
        turn,
        expected: "fresh_kv",
      }));
      if (options.pairs) {
        const followMessages: ChatMessage[] = [
          ...messages,
          { role: "assistant", content: turn.text },
          { role: "user", content: APP_BENCH_FOLLOW_UP_LINE },
        ];
        const follow = await chatTurn(asChatControl(control), { model, messages: followMessages, maxTokens: options.maxTokens, temperature: 0 }, () => {}, clock);
        runs.push(turnRun({
          label: options.workload ? `${options.workload} follow-up ${index + 1}` : `follow-up ${index + 1}`,
          residency: "resident",
          messages: followMessages,
          turn: follow,
          expected: "reused_kv",
          followUp: true,
        }));
      }
    } catch (error) {
      scenarioRuns.push({
        scenario: "engine_error",
        outcome: "engine_error",
        deltasObserved: 0,
        appElapsedMs: 0,
        promptSHA256: appBenchPromptSHA256(messages),
        note: `The relay failed run ${index + 1} before any timing completed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return { runs, scenarioRuns };
}

/**
 * The cancellation scenario on its own connection: after `cancelAfterDeltas` non-empty deltas it
 * closes the connection (the keeper aborts the loopback HTTP request, which cancels generation)
 * and keeps the `cancelled` sample with what was observed. Closes the connection either way.
 */
export async function runAppBenchCancel(input: {
  connect: () => Promise<AppBenchControl>;
  model: string;
  options: Required<Pick<AppBenchOptions, "promptTokens" | "maxTokens">> & AppBenchOptions;
  clock?: () => number;
}): Promise<AppBenchScenario> {
  const { connect, model, options, clock = () => performance.now() } = input;
  const after = options.cancelAfterDeltas ?? 1;
  const control = await connect();
  const messages: ChatMessage[] = [
    { role: "user", content: appBenchPrompt(options.promptTokens, nonceFor(options.workload, "cancel", 0), options.task ?? "summarize") },
  ];
  const sentAt = clock();
  let deltas = 0;
  let closing = false;
  try {
    await control.request("chat", { model, messages, maxTokens: options.maxTokens, temperature: 0 }, APP_BENCH_TIMEOUT_MS, (event) => {
      if (typeof event.text !== "string" || event.text.length === 0 || event.event !== "delta") return;
      deltas += 1;
      if (deltas >= after && !closing) {
        closing = true;
        control.close();
      }
    });
    return {
      scenario: "cancellation",
      outcome: "completed_unexpectedly",
      deltasObserved: deltas,
      appElapsedMs: clock() - sentAt,
      promptSHA256: appBenchPromptSHA256(messages),
      note: `The request completed on its own after ${deltas} deltas, before reaching the cancel threshold (${after} deltas); it was never cancelled and this scenario is not usable as a cancellation sample.`,
    };
  } catch (error) {
    return {
      scenario: "cancellation",
      outcome: closing ? "cancelled" : "engine_error",
      deltasObserved: deltas,
      appElapsedMs: clock() - sentAt,
      promptSHA256: appBenchPromptSHA256(messages),
      note: closing
        ? `The request was cancelled after ${deltas} deltas by closing the control connection; the keeper aborts the loopback HTTP request, which cancels generation.`
        : `The request failed before the cancel threshold without this tool closing the connection: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    // The cancel path already closed the connection to abort generation; every other path ends
    // the session here, so the connection closes exactly once either way.
    if (!closing) control.close();
  }
}

/** Assembles the receipt from measured turns and scenarios. Pure. */
export function buildAppBenchReceipt(input: {
  model: string;
  options: Required<Pick<AppBenchOptions, "promptTokens" | "maxTokens" | "runs">> & AppBenchOptions;
  runs: AppBenchRun[];
  scenarioRuns: AppBenchScenario[];
  requestsServedBefore?: number | undefined;
  createdAt?: string;
}): AppBenchReceipt {
  const { model, options, runs, scenarioRuns, requestsServedBefore, createdAt } = input;
  const task = options.task ?? "summarize";
  const measured = runs.filter((run) => run.followUp !== true);
  const receipt: AppBenchReceipt = {
    object: APP_BENCH_OBJECT,
    version: APP_BENCH_VERSION,
    createdAt: createdAt ?? new Date().toISOString(),
    workload: {
      promptGenerator: "appBenchPrompt(tokens:nonce:task:), mirroring EngineBenchmark.prompt",
      nonceScheme: options.workload ? `${options.workload} run <n>` : "run <n> <fresh UUID>",
      promptSHA256Rule: "sha256 over the UTF-8 of every message's 'role\\ncontent' line, joined by '\\n' (the engine's rule)",
      temperature: "0",
      followUpLine: APP_BENCH_FOLLOW_UP_LINE,
    },
    model,
    settings: { promptTokens: options.promptTokens, maxTokens: options.maxTokens, runs: options.runs, task, pairs: options.pairs ?? false, temperature: 0 },
    runs,
    ...(requestsServedBefore !== undefined ? { engineRequestsServedBefore: requestsServedBefore } : {}),
    summary: {
      medianAppFirstTextMs: median(measured.flatMap((run) => run.appFirstTextMs !== undefined && run.appFirstTextMs !== null ? [run.appFirstTextMs] : [])),
      medianAppTotalMs: median(measured.map((run) => run.appTotalMs)),
      medianAppDecodeTokensPerSecond: median(measured.flatMap((run) => run.appDecodeTokensPerSecond !== undefined && run.appDecodeTokensPerSecond !== null ? [run.appDecodeTokensPerSecond] : [])),
    },
  };
  if (options.pairs) {
    const coldIndices = runs.flatMap((run, index) => (run.residency === "cold" && run.followUp !== true ? [index] : []));
    receipt.pairCells = [
      {
        label: "cold_fresh_kv",
        runIndices: coldIndices,
        note:
          coldIndices.length > 0
            ? "The process's first request after the model load (the engine reported 0 served requests before it); the engine's load time is not part of any app clock."
            : requestsServedBefore === undefined
              ? "Unavailable: the engine's status did not report its served-request count, so no turn is claimed as cold. The cell is declared, not silently omitted."
              : `Unavailable: the engine had already served ${requestsServedBefore} request(s) before this bench, so its first turn is resident. The cell is declared, not silently omitted.`,
      },
      { label: "resident_fresh_kv", runIndices: runs.flatMap((run, index) => run.residency === "resident" && run.followUp !== true ? [index] : []), note: "Later turns, each with a unique prompt prefix (cachedTokens 0)." },
      { label: "resident_reused_kv", runIndices: runs.flatMap((run, index) => (run.followUp === true ? [index] : [])), note: "Follow-ups that repeat their run's conversation plus one user line and reuse the kept prefix." },
      { label: "cold_reused_kv", runIndices: [], note: "Unavailable by construction: a session with no prior turn has no key/value cache to reuse. The pair is declared, not silently omitted." },
    ];
  }
  if (scenarioRuns.length > 0) receipt.scenarioRuns = scenarioRuns;
  return appBenchReceiptSchema.parse(receipt);
}

/**
 * The full application benchmark: measured turns on `control`, then the cancellation scenario on
 * a fresh connection when asked. Closes only the connection it opens itself.
 */
export async function runAppBenchmark(input: {
  control: AppBenchControl;
  connect: () => Promise<AppBenchControl>;
  options: AppBenchOptions;
  clock?: () => number;
  createdAt?: string;
}): Promise<AppBenchReceipt> {
  const { control, connect, options, clock, createdAt } = input;
  const full = {
    promptTokens: options.promptTokens ?? 512,
    maxTokens: options.maxTokens ?? 128,
    runs: options.runs ?? 3,
    ...options,
  };
  const model = await resolveModel(control, options.model);
  const requestsServedBefore = await engineRequestsServed(control);
  const { runs, scenarioRuns } = await runAppBenchTurns({ control, model, options: full, requestsServedBefore, clock });
  const scenarios = [...scenarioRuns];
  if (options.cancelAfterDeltas !== undefined) {
    scenarios.push(await runAppBenchCancel({ connect, model, options: full, clock }));
  }
  return buildAppBenchReceipt({ model, options: full, runs, scenarioRuns: scenarios, requestsServedBefore, ...(createdAt ? { createdAt } : {}) });
}
