// MLX continuous batching and batch priorities through the REAL native engine process, its control
// channel and its loopback HTTP API (specs/orvlet-engine-mlx-continuous-batching-v153-row-1120.md,
// specs/orvlet-engine-serving.md). Opt-in: needs a built engine and a model home that already holds
// the model (default mlx-community/Qwen3-0.6B-4bit). Nothing is downloaded. Skipped otherwise.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   [ORVLET_ENGINE_TEST_BATCH_MODEL=mlx-community/Qwen3-8B-4bit] [ORVLET_ENGINE_TEST_RECEIPT=<file.json>] \
//   node --import tsx --test tests/orvlet-engine-mlx-batching-process.test.ts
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
const MODEL = process.env.ORVLET_ENGINE_TEST_BATCH_MODEL ?? "mlx-community/Qwen3-0.6B-4bit";
const TOKEN = "cd".repeat(32);
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;
const MAX_TOKENS = MODEL.includes("8B") ? 96 : 160;

/** Four prompts of very different lengths that keep the model writing for the whole limit. */
const PROMPTS = [
  "Count from 1 to 400 in digits, separated by commas.",
  "Write a long story about a lighthouse keeper during a winter storm. " +
    "Describe the sea, the wind, the light and the people in great detail. ".repeat(20),
  "List one hundred animals, one per line, with one fact about each.",
  "The committee reviewed the river survey, the bridge loads and the budget for the next year. ".repeat(60) +
    "Summarize the text above in detail and then list ten questions a reader might ask about it.",
];

interface Completion {
  choices: { message: { content: string } }[];
  usage: { prompt_tokens: number; completion_tokens: number };
}
interface Batching {
  slots: number;
  running: number;
  waiting: number;
  peak: number;
  steps: number;
  sharedSteps: number;
  decodeRows?: number;
  exclusiveForwards?: number;
}
interface Status {
  batching?: Batching | null;
  requestsWaiting: number;
  waitingBackground?: number | null;
  memory: { reservedBytes: number; mlxActiveBytes: number };
}

const seconds = (start: number): number => (performance.now() - start) / 1000;
const OCEAN = "Name the largest ocean. Answer with one word.";
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function chat(
  port: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Completion }> {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as Completion };
}

/** Streams one request and reports how many data frames arrived; resolves at the end or abort. */
async function streamChat(
  port: number,
  body: Record<string, unknown>,
  signal: AbortSignal,
  onFrame: (frames: number) => void,
): Promise<{ frames: number; error?: string }> {
  let frames = 0;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      frames += decoder.decode(value).split("\n").filter((line) => line.startsWith("data:")).length;
      onFrame(frames);
    }
    return { frames };
  } catch (error) {
    return { frames, error: (error as Error).name };
  }
}

async function startEngine(state: string): Promise<OrvletEngineProcess> {
  return startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { home: home!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
}

async function status(engine: OrvletEngineProcess): Promise<Status> {
  return (await engine.request("status")) as Status;
}

async function waitFor(engine: OrvletEngineProcess, predicate: (status: Status) => boolean, timeoutMs = 60_000): Promise<Status> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await status(engine);
    if (predicate(current)) return current;
    assert.ok(Date.now() < deadline, `timed out waiting for the engine: ${JSON.stringify(current.batching)}`);
    await sleep(10);
  }
}

test(
  "parallel MLX requests in the real engine process: serial-equal outputs, measured throughput, cancel, priority, switch and restart",
  { skip, timeout: 1_200_000 },
  async (t) => {
    const state = await mkdtemp(join(tmpdir(), "orvlet-mlx-batching-"));
    let engine = await startEngine(state);
    t.after(async () => {
      await engine.stop();
      await rm(state, { recursive: true, force: true });
    });
    const listing = (await engine.request("listModels")) as { id: string }[];
    const model = listing.find((entry) => entry.id === MODEL || entry.id.startsWith(`${MODEL}/`))?.id;
    assert.ok(model, `${MODEL} must already be in the model home: ${listing.map((entry) => entry.id).join(", ")}`);
    const ask = (prompt: string, maxTokens: number): Record<string, unknown> => ({
      model,
      temperature: 0,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: prompt }],
    });
    const text = (completion: Completion): string => completion.choices[0]!.message.content;
    const receipt: Record<string, unknown> = { model: MODEL, binary, engineVersion: engine.version, firstPid: engine.pid };
    // Written even when a later section fails, so the sections that passed keep their measurements.
    t.after(async () => {
      t.diagnostic(JSON.stringify(receipt));
      if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    });
    const load = (params: Record<string, unknown>) => engine.request("load", { model, contextTokens: 4096, ...params }, { timeoutMs: 300_000 });

    // 1. One-at-a-time references, then the same prompts at once on a `parallel: 4` load. Prompts stay
    // under the 2048-token prefill chunk, so both profiles prefill each prompt in one forward.
    await load({ prefillChunk: 2048 });
    assert.equal((await chat(engine.port, ask("Say hello.", 4))).status, 200);
    const serialStart = performance.now();
    const serial: Completion[] = [];
    for (const prompt of PROMPTS) {
      const reply = await chat(engine.port, ask(prompt, MAX_TOKENS));
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      serial.push(reply.json);
    }
    const serialSeconds = seconds(serialStart);
    // The priority section compares its interactive answer with this prompt run alone on the same model.
    const oceanAlone = await chat(engine.port, ask(OCEAN, 8));
    assert.equal(oceanAlone.status, 200, JSON.stringify(oceanAlone.json));

    await load({ prefillChunk: 2048, parallel: 4 });
    assert.equal((await chat(engine.port, ask("Say hello.", 4))).status, 200);
    const before = (await status(engine)).batching!;
    assert.equal(before.slots, 4, "the MLX model loaded with four decode rows");
    const batchedStart = performance.now();
    const batched = await Promise.all(PROMPTS.map((prompt) => chat(engine.port, ask(prompt, MAX_TOKENS))));
    const batchedSeconds = seconds(batchedStart);
    const after = (await status(engine)).batching!;
    batched.forEach((reply, index) => {
      assert.equal(reply.status, 200, JSON.stringify(reply.json));
      assert.equal(text(reply.json), text(serial[index]!), `row ${index}: batched greedy output equals serial decoding`);
      assert.equal(reply.json.usage.completion_tokens, serial[index]!.usage.completion_tokens);
    });
    const outputTokens = serial.reduce((sum, completion) => sum + completion.usage.completion_tokens, 0);
    const steps = after.steps - before.steps;
    receipt.throughput = {
      requests: PROMPTS.length,
      maxTokens: MAX_TOKENS,
      promptTokens: serial.map((completion) => completion.usage.prompt_tokens),
      outputTokens,
      serialSeconds,
      batchedSeconds,
      serialTokensPerSecond: outputTokens / serialSeconds,
      batchedTokensPerSecond: outputTokens / batchedSeconds,
      speedup: serialSeconds / batchedSeconds,
      decodeSteps: steps,
      sharedSteps: after.sharedSteps - before.sharedSteps,
      meanRowsPerStep: steps > 0 ? ((after.decodeRows ?? 0) - (before.decodeRows ?? 0)) / steps : 0,
      peakRows: after.peak,
    };
    assert.ok(after.sharedSteps > before.sharedSteps, "the batched run shared real model forwards");
    assert.ok(outputTokens / batchedSeconds > outputTokens / serialSeconds, "batched decoding serves more tokens per second");

    // 2. Cancellation: one of three rows is aborted by its client after it has streamed; the other rows
    // finish with serial-equal output and every reservation returns.
    const idle = await waitFor(engine, (current) => current.batching?.running === 0);
    const reservedBaseline = idle.memory.reservedBytes;
    const controller = new AbortController();
    let streamed = 0;
    const cancelled = streamChat(engine.port, ask(PROMPTS[1]!, 1_000), controller.signal, (frames) => {
      streamed = frames;
    });
    const rowB = chat(engine.port, ask(PROMPTS[0]!, MAX_TOKENS));
    const rowC = chat(engine.port, ask(PROMPTS[2]!, MAX_TOKENS));
    const sharing = await waitFor(engine, (current) => (current.batching?.running ?? 0) >= 3 && streamed >= 5);
    const reservedDuringBatch = sharing.memory.reservedBytes;
    controller.abort();
    const abortedStream = await cancelled;
    const [b, c] = await Promise.all([rowB, rowC]);
    assert.equal(text(b.json), text(serial[0]!), "a sibling of the cancelled row keeps its serial-equal output");
    assert.equal(text(c.json), text(serial[2]!));
    const drained = await waitFor(engine, (current) => current.batching?.running === 0);
    receipt.cancellation = {
      rowsRunningAtCancel: sharing.batching?.running,
      cancelledFramesBeforeAbort: abortedStream.frames,
      cancelledError: abortedStream.error ?? null,
      reservedBaselineBytes: reservedBaseline,
      reservedDuringBatchBytes: reservedDuringBatch,
      reservedAfterBytes: drained.memory.reservedBytes,
    };
    assert.equal(abortedStream.error, "AbortError");
    assert.ok(reservedDuringBatch > reservedBaseline, "running rows held their own reservations");
    assert.equal(drained.memory.reservedBytes, reservedBaseline, "every row's reservation was released, the cancelled one too");

    // 3. Priority (row 1119): on a `parallel: 2` load a background request keeps the other slot for
    // interactive work, so a second background request waits while an interactive one joins at once.
    await load({ parallel: 2 });
    const priorityStart = performance.now();
    const longBackground = chat(engine.port, ask(PROMPTS[0]!, 300), { "x-orvlet-priority": "background" }).then((reply) => ({
      reply,
      at: seconds(priorityStart),
    }));
    await waitFor(engine, (current) => (current.batching?.running ?? 0) >= 1 && (current.batching?.steps ?? 0) > 0);
    const secondBackground = chat(engine.port, ask(PROMPTS[2]!, 16), { "x-orvlet-priority": "background" }).then((reply) => ({
      reply,
      at: seconds(priorityStart),
    }));
    const queued = await waitFor(engine, (current) => (current.waitingBackground ?? 0) >= 1);
    const interactiveStart = seconds(priorityStart);
    const interactive = await chat(engine.port, ask(OCEAN, 8));
    const interactiveEnd = seconds(priorityStart);
    const first = await longBackground;
    const second = await secondBackground;
    receipt.priority = {
      waitingBackgroundWhileASlotWasFree: queued.waitingBackground,
      interactiveSeconds: interactiveEnd - interactiveStart,
      interactiveFinishedAt: interactiveEnd,
      firstBackgroundFinishedAt: first.at,
      secondBackgroundFinishedAt: second.at,
    };
    assert.equal(interactive.status, 200);
    assert.equal(text(interactive.json), text(oceanAlone.json), "the interactive row equals the same prompt run alone");
    assert.ok(interactiveEnd < first.at, "the interactive request joined the running batch and finished first");
    assert.ok(second.at > first.at, "the second background request ran when a background slot freed");
    assert.equal(first.reply.status, 200);
    assert.equal(second.reply.status, 200);

    // 4. A model switch (another load profile) waits for the running rows, which keep their outputs.
    const switchRows = [chat(engine.port, ask(PROMPTS[0]!, MAX_TOKENS)), chat(engine.port, ask(PROMPTS[2]!, MAX_TOKENS))];
    await waitFor(engine, (current) => (current.batching?.running ?? 0) >= 2 && (current.batching?.sharedSteps ?? 0) > 0);
    const switched = (await load({ prefillChunk: 2048 })) as Status;
    const [switchA, switchB] = await Promise.all(switchRows);
    assert.equal(text(switchA.json), text(serial[0]!), "a row running at the switch finished with its own output");
    assert.equal(text(switchB.json), text(serial[2]!));
    assert.ok(!switched.batching, "the one-request profile replaced the batch profile");
    receipt.modelSwitch = { batchingAfterSwitch: switched.batching ?? null };

    // 5. Restart: the engine stops while two rows run; a new engine process starts clean and serves the
    // same outputs.
    await load({ prefillChunk: 2048, parallel: 2 });
    const interrupted = [chat(engine.port, ask(PROMPTS[1]!, 1_000)), chat(engine.port, ask(PROMPTS[3]!, 1_000))].map((request) =>
      request.then(
        (reply) => `status ${reply.status}`,
        (error: Error) => error.name,
      ),
    );
    await waitFor(engine, (current) => (current.batching?.running ?? 0) >= 2 && (current.batching?.sharedSteps ?? 0) > 0);
    const firstPid = engine.pid;
    await engine.stop();
    const interruptedOutcomes = await Promise.all(interrupted);
    engine = await startEngine(state);
    await load({ prefillChunk: 2048, parallel: 2 });
    const fresh = (await status(engine)).batching!;
    const restarted = await Promise.all([chat(engine.port, ask(PROMPTS[0]!, MAX_TOKENS)), chat(engine.port, ask(PROMPTS[2]!, MAX_TOKENS))]);
    assert.equal(text(restarted[0]!.json), text(serial[0]!), "after a restart the batch serves the same output");
    assert.equal(text(restarted[1]!.json), text(serial[2]!));
    receipt.restart = {
      firstPid,
      secondPid: engine.pid,
      interruptedOutcomes,
      countersAfterRestart: { steps: fresh.steps, sharedSteps: fresh.sharedSteps, running: fresh.running },
    };
    assert.notEqual(engine.pid, firstPid);
    assert.ok(interruptedOutcomes.every((outcome) => outcome !== "status 200"), "no interrupted row reported success");
    assert.equal(fresh.steps, 0, "the new process starts with no batch state");

  },
);
