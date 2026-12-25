// Row 2821 (specs/model-studio-async-rl-row2821.md): reward and advantages, the overlap measure, and the runner with a
// fake trainer process and a fake Engine: rollouts overlap updates, adapters are hot-swapped by library id,
// the sequential baseline never overlaps, the final adapter is kept, failures leave nothing behind.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describeAsyncRl, groupAdvantages, overlapReward, overlapSeconds, asyncRlRequestSchemas, type AsyncRlRecord } from "../packages/shared/src/train-and-export/index.ts";
import { AsyncRlRunner, parseRlRows, type AsyncRlDeps } from "../packages/desktop/src/main/training/studioAsyncRlRow2821.ts";
import type { StartTrainingProcess } from "../packages/desktop/src/main/training/trainingProcess.ts";

const startSchema = asyncRlRequestSchemas[0];

test("reward is word-overlap F1 and advantages are relative to the prompt's group", () => {
  assert.equal(overlapReward("CODE-7", "code-7"), 1);
  assert.equal(overlapReward("banana split", "code-7"), 0);
  assert.ok(Math.abs(overlapReward("the code is 7", "code 7") - 2 / 3) < 1e-9);
  assert.deepEqual(groupAdvantages([[1, 0], [0.5, 0.5]]), [[0.5, -0.5], [0, 0]]);
  assert.equal(parseRlRows('{"prompt":"a","completion":"b"}\nnot json\n{"messages":[{"role":"user","content":"q"},{"role":"assistant","content":"r"}]}\n').length, 2);
});

test("overlap counts only seconds in which a rollout and an update both ran", () => {
  const record = { rollouts: [{ batch: 0, policyVersion: 0, samples: 1, start: 0, end: 10_000 }, { batch: 1, policyVersion: 0, samples: 1, start: 10_000, end: 20_000 }], updates: [{ step: 1, start: 10_000, end: 14_000 }, { step: 2, start: 18_000, end: 24_000 }] };
  assert.equal(overlapSeconds(record), 6);
  assert.equal(overlapSeconds({ rollouts: record.rollouts, updates: [{ step: 1, start: 0, end: 5_000 }] }), 5);
  assert.equal(overlapSeconds({ rollouts: [], updates: record.updates }), 0);
});

test("the request schema bounds the run and defaults to the pipelined mode", () => {
  const parsed = startSchema.parse({ op: "startAsyncRl", model: "m", datasetPath: "/d.jsonl", name: "rl" });
  assert.equal(parsed.pipelined, true);
  assert.equal(startSchema.safeParse({ op: "startAsyncRl", model: "m", datasetPath: "/d.jsonl", name: "rl", batches: 99 }).success, false);
  assert.equal(startSchema.safeParse({ op: "startAsyncRl", model: "m", datasetPath: "relative.jsonl", name: "rl" }).success, false);
});

interface Harness { deps: AsyncRlDeps; dir: string; requests: { lora?: unknown; model: string }[]; sent: unknown[] }

async function harness(options: { updateMs?: number; generateMs?: number; failUpdate?: boolean } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "async-rl-"));
  const adaptersRoot = join(dir, "adapters");
  const requests: Harness["requests"] = [];
  const sent: unknown[] = [];
  const startProcess: StartTrainingProcess = (spawn) => {
    let exit: (value: { code: number | null; signal: null }) => void = () => undefined;
    const exited = new Promise<{ code: number | null; signal: null }>((resolve) => { exit = resolve; });
    setTimeout(() => spawn.onLine?.(JSON.stringify({ event: "rlReady", loadSeconds: 0.1 })), 5);
    return {
      pid: 1,
      exited,
      send(line: string) {
        const message = JSON.parse(line) as { op: string; step?: number; outDirectory?: string; samples?: unknown[] };
        sent.push(message);
        if (message.op === "update") {
          setTimeout(async () => {
            if (options.failUpdate) { spawn.onLine?.(JSON.stringify({ event: "error", message: "The trainer ran out of memory." })); return; }
            await mkdir(message.outDirectory!, { recursive: true });
            await writeFile(join(message.outDirectory!, "adapters.safetensors"), `weights ${message.step}`);
            await writeFile(join(message.outDirectory!, "adapter_config.json"), "{}");
            spawn.onLine?.(JSON.stringify({ event: "rlUpdated", step: message.step, skipped: false, loss: 1 / message.step!, outDirectory: message.outDirectory }));
          }, options.updateMs ?? 20);
        } else exit({ code: 0, signal: null });
      },
      async stop() { exit({ code: 0, signal: null }); return { code: 0, signal: null }; },
    };
  };
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/lora-adapters")) {
      const names = (await readdir(adaptersRoot).catch(() => [])).filter((name) => !name.startsWith(".")).sort();
      return new Response(JSON.stringify(names.map((path, index) => ({ id: index + 1, path, scale: 0 }))), { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[]; model: string; lora?: { id: number }[] };
    requests.push({ model: body.model, ...(body.lora ? { lora: body.lora } : {}) });
    await new Promise((resolve) => setTimeout(resolve, options.generateMs ?? 40));
    const answer = body.lora ? body.messages[0]!.content.replace("Say ", "") : "no idea";
    return new Response(JSON.stringify({ choices: [{ message: { content: answer } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  await writeFile(join(dir, "rows.jsonl"), Array.from({ length: 16 }, (_, i) => JSON.stringify({ prompt: `Say code-${i}`, completion: `code-${i}` })).join("\n"));
  const deps: AsyncRlDeps = {
    root: join(dir, "runs"), adaptersRoot, now: Date.now, python: "python3", workerScript: "w.py", env: {}, startProcess, modelId: "orvlet/tiny", modelPath: "/models/tiny",
    engineEndpoint: async () => ({ baseUrl: "http://127.0.0.1:4000/v1", token: "t".repeat(32), generation: 1 }) as never,
    fetch: fetchImpl, logger: { warn() {} },
  };
  return { deps, dir, requests, sent };
}

async function finished(runner: AsyncRlRunner, id: string): Promise<AsyncRlRecord> {
  for (let i = 0; i < 400; i += 1) {
    const record = (await runner.list()).find((item) => item.id === id)!;
    if (record.state !== "running") return record;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The run did not finish.");
}

const request = (dir: string, extra: object = {}) => startSchema.parse({ op: "startAsyncRl", model: "orvlet/tiny", datasetPath: join(dir, "rows.jsonl"), name: "rl", batches: 4, promptsPerBatch: 2, groupSize: 2, heldOutRows: 4, ...extra });

test("pipelined run: rollouts overlap updates, later rollouts use the hot-swapped adapter, the final adapter is kept", async () => {
  const h = await harness();
  try {
    const runner = new AsyncRlRunner(join(h.dir, "rl.json"));
    const started = await runner.start(request(h.dir), h.deps);
    const record = await finished(runner, started.id);
    assert.equal(record.state, "completed", record.error);
    assert.ok(record.overlapSeconds! > 0.01, `rollouts overlapped the updates (${record.overlapSeconds})`);
    assert.equal(record.updates.length, 4);
    const versions = record.rollouts.sort((a, b) => a.batch - b.batch).map((item) => item.policyVersion);
    assert.equal(versions[0], 0);
    assert.ok(versions.every((version, index) => version <= index), `a batch is never generated by a policy newer than its predecessors: ${versions}`);
    assert.ok(versions.at(-1)! >= 2, `later batches used trained adapters: ${versions}`);
    assert.ok(h.requests.some((item) => item.lora), "rollouts selected an adapter with the request-level lora field");
    assert.ok(record.heldOut!.final! > record.heldOut!.base!, `held-out reward rose (${record.heldOut!.base} -> ${record.heldOut!.final})`);
    assert.deepEqual(await readdir(h.deps.adaptersRoot), ["rl"]);
    const saved = JSON.parse(await readFile(join(h.deps.adaptersRoot, "rl", ".orvlet-adapter.json"), "utf8")) as { id: string; baseModel: string; asyncRl: { policyVersion: number } };
    assert.equal(saved.id, "rl");
    assert.equal(saved.baseModel, "orvlet/tiny");
    assert.equal(saved.asyncRl.policyVersion, 4);
    assert.equal(runner.busy(), false);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("the sequential baseline never overlaps and always generates with the newest policy", async () => {
  const h = await harness();
  try {
    const runner = new AsyncRlRunner(join(h.dir, "rl.json"));
    const started = await runner.start(request(h.dir, { pipelined: false }), h.deps);
    const record = await finished(runner, started.id);
    assert.equal(record.state, "completed", record.error);
    assert.equal(record.overlapSeconds, 0);
    assert.deepEqual(record.rollouts.sort((a, b) => a.batch - b.batch).map((item) => item.policyVersion), [0, 1, 2, 3]);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a trainer failure fails the run and leaves no adapter behind", async () => {
  const h = await harness({ failUpdate: true });
  try {
    const runner = new AsyncRlRunner(join(h.dir, "rl.json"));
    const started = await runner.start(request(h.dir), h.deps);
    const record = await finished(runner, started.id);
    assert.equal(record.state, "failed");
    assert.match(record.error ?? "", /out of memory/u);
    assert.deepEqual(await readdir(h.deps.adaptersRoot).catch(() => []), []);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a stopped run ends as stopped and a too-small dataset is refused before anything starts", async () => {
  const h = await harness({ generateMs: 200 });
  try {
    const runner = new AsyncRlRunner(join(h.dir, "rl.json"));
    const started = await runner.start(request(h.dir), h.deps);
    await new Promise((resolve) => setTimeout(resolve, 100));
    runner.stop(started.id);
    const record = await finished(runner, started.id);
    assert.equal(record.state, "stopped");
    await writeFile(join(h.dir, "small.jsonl"), '{"prompt":"a","completion":"b"}\n');
    await assert.rejects(runner.start({ ...request(h.dir), datasetPath: join(h.dir, "small.jsonl") }, h.deps), /needs at least/u);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("Studio S-7: an audited verifier scores the rollouts (pass is 1), errors fail, the curve and the record say so, and the verifier is closed", async () => {
  const h = await harness();
  try {
    let closed = 0;
    const seen: unknown[] = [];
    const verifier = {
      auditId: "abc123abc123", falsePositiveRate: 0.02, networkDenied: true, close: async () => { closed += 1; },
      verify: async (sample: unknown) => { seen.push(sample); const { completion: text, prompt } = sample as { completion: string; prompt: string }; if (prompt.includes("code-3")) throw new Error("verifier crashed"); return text.startsWith("code-"); },
    };
    const runner = new AsyncRlRunner(join(h.dir, "rl.json"));
    const started = await runner.start(request(h.dir), { ...h.deps, verifier });
    assert.deepEqual(started.reward, { kind: "verifier", auditId: "abc123abc123", falsePositiveRate: 0.02, networkDenied: true });
    const record = await finished(runner, started.id);
    assert.equal(record.state, "completed", record.error);
    const curve = record.rollouts.sort((a, b) => a.batch - b.batch).map((item) => item.meanReward);
    assert.ok(curve.every((value) => value !== undefined && value >= 0 && value <= 1), `mean rewards: ${curve}`);
    assert.equal(curve[0], 0, "the base model never passes the verifier");
    assert.ok(curve.at(-1)! > curve[0]!, `later batches pass more: ${curve}`);
    assert.ok(seen.every((sample) => typeof (sample as { prompt: string; expected: string }).prompt === "string" && typeof (sample as { expected: string }).expected === "string"), "the verifier gets prompt, completion and expected");
    assert.equal(closed, 1);
    assert.ok((record.reward?.verifierErrors ?? 0) > 0, "crashed verifier calls are counted, not hidden");
    assert.match(describeAsyncRl(record).join("\n"), /verifier errors \(timeouts or crashes\) were counted as fails/u);
    assert.equal(record.heldOut!.final! >= record.heldOut!.base!, true);
    assert.match(describeAsyncRl(record).join("\n"), /Reward: audited verifier abc123abc123 \(false-positive rate 2\.0%\)/u);
  } finally {
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("a final held-out reward below the base model's is flagged in the record's description", () => {
  const record = { id: "i", at: 1, name: "n", model: "m", state: "completed", pipelined: true, totalBatches: 2, rollouts: [], updates: [], heldOut: { rows: 4, base: 1, final: 0 } } as never;
  assert.match(describeAsyncRl(record).join("\n"), /Warning: the held-out reward fell below the base model's/u);
  const better = { ...(record as object), heldOut: { rows: 4, base: 0.4, final: 0.6 } } as never;
  assert.doesNotMatch(describeAsyncRl(better).join("\n"), /Warning/u);
});
