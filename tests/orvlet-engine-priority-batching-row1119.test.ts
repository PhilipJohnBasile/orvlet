// Row 1119: request priority on a real MLX batch through the REAL native engine process and its
// loopback HTTP API (specs/engine-request-priority-propagation-v153-row-1119.md,
// specs/orvlet-engine-serving.md "Priorities"). Every request is a real `/v1/chat/completions` call
// carrying `x-orvlet-priority`; every row is checked against a serial reference of the same engine,
// so priority scheduling cannot mix KV state between rows. Opt-in: needs a built engine and a model
// home that already holds mlx-community/Qwen3-0.6B-4bit. Nothing is downloaded. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   [ORVLET_ENGINE_TEST_RECEIPT=<file.json>] \
//   node --import tsx --test tests/orvlet-engine-priority-batching-row1119.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const receiptPath = process.env.ORVLET_ENGINE_TEST_RECEIPT;
const MODEL = "mlx-community/Qwen3-0.6B-4bit";
const TOKEN = "ef".repeat(32);
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

const LONG = "Count from 1 to 400 in digits, separated by commas.";
const SHORT = "List one hundred animals, one per line, with one fact about each.";
const STORY =
  "Write a long story about a lighthouse keeper during a winter storm. " +
  "Describe the sea, the wind, the light and the people in great detail. ".repeat(20);
const OCEAN = "Name the largest ocean. Answer with one word.";
const SYSTEM = Array.from({ length: 24 }, (_, index) => `Rule ${index + 1}: answer in clear English and explain the reasoning in concrete terms.`).join(" ");
const PUMP = "Explain how a bicycle hand pump works, step by step.";
const THERMOMETER = "Explain how a kitchen thermometer measures temperature, step by step.";

interface Completion {
  choices: { message: { content: string } }[];
  usage: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
}
interface Batching {
  slots: number;
  running: number;
  peak: number;
  steps: number;
  sharedSteps: number;
}
interface Status {
  batching?: Batching | null;
  requestsWaiting: number;
  waitingBackground?: number | null;
  memory: { reservedBytes: number };
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function chat(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<{ status: number; json: Completion }> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
  return { status: response.status, json: (await response.json()) as Completion };
}

/** Streams one request and reports how many data frames arrived; resolves at the end or abort. */
async function streamChat(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal,
  onFrames: (frames: number) => void,
): Promise<{ frames: number; error?: string }> {
  let frames = 0;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      frames += decoder.decode(value).split("\n").filter((line) => line.startsWith("data:")).length;
      onFrames(frames);
    }
    return { frames };
  } catch (error) {
    return { frames, error: (error as Error).name };
  }
}

test(
  "row 1119: priority classes on a real MLX batch keep rows isolated, cancel cleanly and respect cache partitions",
  { skip, timeout: 900_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), "orvlet-priority-row1119-"));
    const engine: OrvletEngineProcess = await startOrvletEngineProcess({
      executablePath: binary,
      token: TOKEN,
      engineOptions: { home: home!, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 },
      logger: { info() {}, warn() {} },
      startTimeoutMs: 30_000,
    });
    t.after(async () => {
      await engine.stop();
      await rm(state, { recursive: true, force: true });
    });
    const status = async (): Promise<Status> => (await engine.request("status")) as Status;
    const waitFor = async (predicate: (current: Status) => boolean, timeoutMs = 60_000): Promise<Status> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const current = await status();
        if (predicate(current)) return current;
        assert.ok(Date.now() < deadline, `timed out waiting for the engine: ${JSON.stringify(current)}`);
        await sleep(5);
      }
    };
    const listing = (await engine.request("listModels")) as { id: string }[];
    const model = listing.find((entry) => entry.id === MODEL || entry.id.startsWith(`${MODEL}/`))?.id;
    assert.ok(model, `${MODEL} must already be in the model home`);
    const ask = (prompt: string, maxTokens: number, partition?: string): Record<string, unknown> => ({
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: partition
        ? [
            { role: "system", content: SYSTEM },
            { role: "user", content: prompt },
          ]
        : [{ role: "user", content: prompt }],
      ...(partition ? { prompt_cache_key: `row1119-${partition}` } : {}),
    });
    const text = (completion: Completion): string => completion.choices[0]!.message.content;
    const cached = (completion: Completion): number => completion.usage.prompt_tokens_details?.cached_tokens ?? 0;
    const background = { "x-orvlet-priority": "background" };
    const interactive = { "x-orvlet-priority": "interactive" };
    const load = (parallel: number) =>
      engine.request("load", { model, contextTokens: 4096, prefillChunk: 2048, parallel }, { timeoutMs: 300_000 });
    const receipt: Record<string, unknown> = { model: MODEL, binary, engineVersion: engine.version, pid: engine.pid };

    // 1. Serial references on the one-request profile, each in its own cold cache partition.
    await load(1);
    const reference = async (body: Record<string, unknown>): Promise<string> => {
      const reply = await chat(engine.port, body);
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      return text(reply.json);
    };
    const ref = {
      long: await reference(ask(LONG, 160)),
      short: await reference(ask(SHORT, 64)),
      ocean: await reference(ask(OCEAN, 8)),
      pump: await reference(ask(PUMP, 96, "serial-pump")),
      thermometer: await reference(ask(THERMOMETER, 96, "serial-thermometer")),
    };

    // 2. On a two-row batch, background work holds at most one slot: a second background request waits
    // although a slot is free, a cancelled background waiter leaves the queue, and an interactive request
    // joins the running batch at once. Every row still produces its own serial-reference output.
    await load(2);
    assert.equal((await status()).batching?.slots, 2, "the model loaded with two decode rows");
    const start = performance.now();
    const at = (): number => (performance.now() - start) / 1000;
    const longBackground = chat(engine.port, ask(LONG, 160), background).then((reply) => ({ reply, at: at() }));
    await waitFor((current) => (current.batching?.running ?? 0) >= 1 && (current.batching?.steps ?? 0) > 0);
    const secondBackground = chat(engine.port, ask(SHORT, 64), background).then((reply) => ({ reply, at: at() }));
    const queued = await waitFor((current) => (current.waitingBackground ?? 0) >= 1);
    const runningWhileQueued = queued.batching?.running ?? 0;
    const waiterAbort = new AbortController();
    const cancelledWaiter = chat(engine.port, ask("Say one word.", 4), background, waiterAbort.signal).then(
      (reply) => `status ${reply.status}`,
      (error: Error) => error.name,
    );
    await waitFor((current) => current.requestsWaiting >= 2);
    waiterAbort.abort();
    const waiterOutcome = await cancelledWaiter;
    const afterAbort = await waitFor((current) => current.requestsWaiting <= 1, 10_000);
    const sharedBefore = (await status()).batching!.sharedSteps;
    const interactiveStart = at();
    const ocean = await chat(engine.port, ask(OCEAN, 8), interactive);
    const interactiveEnd = at();
    const sharedDuringInteractive = (await status()).batching!.sharedSteps - sharedBefore;
    const first = await longBackground;
    const second = await secondBackground;
    receipt.prioritySlot = {
      runningWhileSecondBackgroundQueued: runningWhileQueued,
      waitingBackgroundWhileASlotWasFree: queued.waitingBackground,
      cancelledWaiterOutcome: waiterOutcome,
      requestsWaitingAfterAbort: afterAbort.requestsWaiting,
      interactiveSeconds: interactiveEnd - interactiveStart,
      interactiveFinishedAt: interactiveEnd,
      sharedStepsDuringInteractive: sharedDuringInteractive,
      firstBackgroundFinishedAt: first.at,
      secondBackgroundFinishedAt: second.at,
      outputsEqualSerial: {
        interactive: text(ocean.json) === ref.ocean,
        firstBackground: text(first.reply.json) === ref.long,
        secondBackground: text(second.reply.json) === ref.short,
      },
    };
    assert.equal(runningWhileQueued, 1, "only one row ran while the second background request waited");
    assert.equal(queued.waitingBackground, 1, "a second background request waits although a slot is free");
    assert.equal(waiterOutcome, "AbortError", "the cancelled waiter ended with its own abort");
    assert.equal(afterAbort.requestsWaiting, 1, "the cancelled waiter left the queue; the other waiter stayed");
    assert.equal(ocean.status, 200);
    assert.equal(text(ocean.json), ref.ocean, "the interactive row equals its serial reference");
    assert.ok(sharedDuringInteractive > 0, "the interactive row shared real model forwards with the background row");
    assert.ok(interactiveEnd < first.at, "the interactive request joined the running batch and finished first");
    assert.equal(text(first.reply.json), ref.long, "the long background row equals its serial reference");
    assert.equal(text(second.reply.json), ref.short, "the queued background row equals its serial reference");
    assert.ok(second.at > first.at, "the second background request ran after the background slot freed");

    // 3. Cancelling a running background row leaves the interactive row beside it intact and returns
    // every reservation.
    const idle = await waitFor((current) => current.batching?.running === 0 && current.requestsWaiting === 0);
    const reservedBaseline = idle.memory.reservedBytes;
    const rowAbort = new AbortController();
    let streamed = 0;
    const cancelledRow = streamChat(engine.port, ask(STORY, 1_000), background, rowAbort.signal, (frames) => {
      streamed = frames;
    });
    await waitFor((current) => (current.batching?.running ?? 0) >= 1 && streamed > 0);
    const sharedBeforeCancel = (await status()).batching!.sharedSteps;
    const survivor = chat(engine.port, ask(SHORT, 64), interactive);
    await waitFor((current) => (current.batching?.running ?? 0) >= 2 && (current.batching?.sharedSteps ?? 0) > sharedBeforeCancel);
    rowAbort.abort();
    const aborted = await cancelledRow;
    const survived = await survivor;
    const drained = await waitFor((current) => current.batching?.running === 0 && current.requestsWaiting === 0);
    receipt.runningCancel = {
      cancelledFramesBeforeAbort: aborted.frames,
      cancelledError: aborted.error ?? null,
      survivorEqualsSerial: text(survived.json) === ref.short,
      reservedBaseline,
      reservedAfterDrain: drained.memory.reservedBytes,
    };
    assert.equal(aborted.error, "AbortError");
    assert.equal(survived.status, 200);
    assert.equal(text(survived.json), ref.short, "the interactive sibling of a cancelled background row keeps its output");
    assert.equal(drained.memory.reservedBytes, reservedBaseline, "the cancelled row's reservation was released");

    // 4. Cache partitions across priority classes: a background and an interactive sibling in one
    // explicit partition both reuse its completed prefix and keep their serial outputs; a request in a
    // different partition reuses nothing.
    const seed = await chat(engine.port, ask("List several common hand tools and explain one use for each.", 32, "shared"), interactive);
    assert.equal(seed.status, 200);
    const sharedBeforeSiblings = (await status()).batching!.sharedSteps;
    const [pump, thermometer] = await Promise.all([
      chat(engine.port, ask(PUMP, 96, "shared"), background),
      chat(engine.port, ask(THERMOMETER, 96, "shared"), interactive),
    ]);
    const sharedSiblingSteps = (await status()).batching!.sharedSteps - sharedBeforeSiblings;
    const isolated = await chat(engine.port, ask(PUMP, 96, "isolated"), interactive);
    receipt.partitions = {
      seedCachedTokens: cached(seed.json),
      backgroundSiblingCachedTokens: cached(pump.json),
      interactiveSiblingCachedTokens: cached(thermometer.json),
      sharedStepsDuringSiblings: sharedSiblingSteps,
      isolatedCachedTokens: cached(isolated.json),
      outputsEqualSerial: {
        backgroundSibling: text(pump.json) === ref.pump,
        interactiveSibling: text(thermometer.json) === ref.thermometer,
        isolated: text(isolated.json) === ref.pump,
      },
    };
    assert.equal(pump.status, 200);
    assert.equal(thermometer.status, 200);
    assert.ok(cached(pump.json) >= 32, "the background sibling reused the partition's prefix");
    assert.ok(cached(thermometer.json) >= 32, "the interactive sibling reused the partition's prefix");
    assert.equal(text(pump.json), ref.pump, "prefix reuse keeps the background sibling's serial output");
    assert.equal(text(thermometer.json), ref.thermometer, "prefix reuse keeps the interactive sibling's serial output");
    assert.equal(cached(isolated.json), 0, "a different partition cannot reuse the shared prefix");
    assert.equal(text(isolated.json), ref.pump, "the isolated request equals its serial reference");
    assert.ok(sharedSiblingSteps > 0, "the two siblings of different priority shared real model forwards");

    t.diagnostic(JSON.stringify(receipt));
    if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  },
);
