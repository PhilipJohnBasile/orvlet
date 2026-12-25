// Row 1193 live acceptance (specs/orvlet-engine-client-row-1193.md): the embeddable Orvlet Engine client
// (`orvlet-engine-client` over stdio, and the minimal tool that embeds the library) against the real
// release engine built from this checkout, started with Main's own process starter, a named key from
// Main's own key store, and Qwen3-0.6B (MLX) already in the Hugging Face cache. Every failure must
// leave no client process behind and the engine idle with the user's model still loaded.
// Skipped without the built client, the engine binary or the model.
// Run: pnpm exec tsx --test tests/orvlet-engine-client-live.test.ts
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import {
  QWEN3_MLX,
  engineModels,
  liveEngineBinary,
  liveModelHome,
  loadModel,
  modelOnDisk,
  namedKeyStore,
  startLiveEngine,
  type LiveEngine,
} from "./support/engineLiveHarness.ts";

const packageDir = join(process.cwd(), "packages/desktop/native/orvlet-engine-client");
const client = process.env.ORVLET_ENGINE_CLIENT ?? join(packageDir, ".build/release/orvlet-engine-client");
const minimalTool = join(packageDir, "Examples/MinimalTool/.build/release/orvlet-engine-minimal-tool");
const binary = await liveEngineBinary();
const skip = !binary ? "no fresh release engine binary" : !existsSync(client) || !existsSync(minimalTool) ? "no client build"
  : !modelOnDisk(QWEN3_MLX) ? "no Qwen3 model" : false;

const loopbackOnly = `(version 1)
(allow default)
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))
`;

interface Outcome {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly result: { ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };
  readonly stdout: string;
}

function collect(child: ChildProcess): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const line = stdout.split("\n").find(Boolean);
      resolve({ code, signal, result: line ? JSON.parse(line) : { ok: false }, stdout });
    });
  });
}

function runClient(request: Record<string, unknown>, sandboxProfile?: string): Promise<Outcome> {
  const child = sandboxProfile
    ? spawn("/usr/bin/sandbox-exec", ["-f", sandboxProfile, client], { stdio: ["pipe", "pipe", "inherit"] })
    : spawn(client, [], { stdio: ["pipe", "pipe", "inherit"] });
  const outcome = collect(child);
  child.stdin!.end(`${JSON.stringify(request)}\n`);
  return outcome;
}

/** A loopback port nothing listens on (taken from the kernel, then released). */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await condition()) return Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${what} did not happen within ${timeoutMs} ms`);
}

async function status(engine: LiveEngine) {
  return (await engine.process.request("status", {}, { timeoutMs: 10_000 })) as {
    state: string;
    model?: { id: string } | null;
    requestsWaiting: number;
    requestsServed: number;
  };
}

/** No orphan model owner: the engine is idle again with the same model loaded. */
async function assertEngineKeepsModel(engine: LiveEngine, model: string): Promise<number> {
  return waitFor(async () => {
    const current = await status(engine);
    return current.state === "ready" && current.model?.id === model && current.requestsWaiting === 0;
  }, 15_000, `the engine returning to ready with ${model}`);
}

test("isolated tools send bounded requests to the selected Orvlet Engine and leave nothing behind", { skip }, async () => {
  const { home, dispose } = await liveModelHome([QWEN3_MLX]);
  const scratch = await mkdtemp("/tmp/orvlet-client-live-");
  const profile = join(scratch, "loopback-only.sb");
  await writeFile(profile, loopbackOnly);
  let engine: LiveEngine | undefined;
  try {
    engine = await startLiveEngine(binary!, home);
    const model = (await engineModels(engine)).find((entry) => entry.id.startsWith(QWEN3_MLX))?.id;
    assert.ok(model);
    await loadModel(engine, model);
    const key = await namedKeyStore(engine, home).create("Isolated tool", ["inference"]);
    const base = { endpoint: key.endpoint, apiKey: key.key, model };
    const ask = (content: string, extra: Record<string, unknown> = {}) =>
      ({ ...base, messages: [{ role: "user", content }], temperature: 0, ...extra });

    // A bounded request returns validated text, finish reason and usage.
    const answer = await runClient(ask("Name two primary colors.", { maxOutputTokens: 32, deadlineSeconds: 60 }));
    assert.equal(answer.code, 0, answer.stdout);
    assert.equal(answer.result.ok, true);
    const result = answer.result.result!;
    assert.equal(result.model, model);
    assert.ok(String(result.text).trim().length > 0);
    assert.ok(["stop", "length"].includes(String(result.finishReason)));
    const usage = result.usage as { promptTokens: number; completionTokens: number };
    assert.ok(usage.promptTokens > 0 && usage.completionTokens > 0 && usage.completionTokens <= 32, JSON.stringify(usage));
    console.log(`[1193] stdio answer ${JSON.stringify(result.text)} usage ${JSON.stringify(usage)}`);

    // The minimal tool that embeds the library.
    const minimal = spawn(minimalTool, [key.endpoint, model], { stdio: ["pipe", "pipe", "pipe"] });
    let minimalOut = "";
    minimal.stdout!.on("data", (chunk: Buffer) => (minimalOut += chunk.toString("utf8")));
    minimal.stdin!.end(`${key.key}\nWhat is two plus two? Answer with one number.\n`);
    const minimalCode = await new Promise<number | null>((resolve) => minimal.on("close", resolve));
    assert.equal(minimalCode, 0, minimalOut);
    assert.match(minimalOut, /usage: prompt=\d+ completion=\d+ finish=(stop|length)/u);

    // Malformed and over-budget requests are refused before anything reaches the engine.
    const servedBefore = (await status(engine)).requestsServed;
    const malformed = await runClient({ ...ask("Hi"), surprise: true });
    assert.equal(malformed.code, 2);
    assert.equal(malformed.result.error?.code, "invalid_request");
    const overInput = await runClient(ask("x".repeat(64), { maxInputBytes: 16 }));
    assert.equal(overInput.result.error?.code, "invalid_request");
    const overOutput = await runClient(ask("Hi", { maxOutputTokens: 9000 }));
    assert.equal(overOutput.result.error?.code, "invalid_request");
    assert.equal((await status(engine)).requestsServed, servedBefore, "refused requests never reached the engine");

    // An unloaded model and an unavailable engine are explicit, and nothing is loaded for them.
    const absent = await runClient({ ...ask("Hi"), model: "mlx-community/not-loaded-model" });
    assert.equal(absent.code, 1);
    assert.equal(absent.result.error?.code, "model_not_loaded");
    const closedPort = await runClient({ ...ask("Hi"), endpoint: `http://127.0.0.1:${await freePort()}/v1` });
    assert.equal(closedPort.code, 1);
    assert.equal(closedPort.result.error?.code, "engine_unavailable");
    await assertEngineKeepsModel(engine, model);

    // Cancelled by SIGTERM mid-generation: the client exits, the engine ends the turn.
    const long = ask("Count from 1 to 2000, one number per line.", { maxOutputTokens: 4000, deadlineSeconds: 600 });
    const cancelled = spawn(client, [], { stdio: ["pipe", "pipe", "inherit"] });
    const cancelledOutcome = collect(cancelled);
    cancelled.stdin!.end(`${JSON.stringify(long)}\n`);
    await waitFor(async () => (await status(engine!)).state === "busy", 30_000, "the engine starting the generation");
    cancelled.kill("SIGTERM");
    const cancelledResult = await cancelledOutcome;
    assert.equal(cancelledResult.code, 130);
    assert.equal(cancelledResult.result.error?.code, "cancelled");
    assert.equal(alive(cancelled.pid!), false, "no orphan client process");
    const idleAfterCancel = await assertEngineKeepsModel(engine, model);
    console.log(`[1193] SIGTERM cancel: engine idle again ${idleAfterCancel} ms after the client exited`);

    // The tool's parent dies mid-generation: the client notices and ends its request.
    const parent = spawn(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const child = spawn(${JSON.stringify(client)}, [], { stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.end(${JSON.stringify(JSON.stringify(long))} + "\\n");
      process.stdout.write(String(child.pid) + "\\n");
      setInterval(() => {}, 1000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    const orphanPid = await new Promise<number>((resolve) => parent.stdout!.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
    await waitFor(async () => (await status(engine!)).state === "busy", 30_000, "the orphan candidate generating");
    parent.kill("SIGKILL");
    const orphanGoneMs = await waitFor(() => !alive(orphanPid), 5_000, "the client exiting after its parent died");
    await assertEngineKeepsModel(engine, model);
    console.log(`[1193] parent death: client gone ${orphanGoneMs} ms after its parent was killed`);

    // Over budget in time: the deadline cancels the generation.
    const deadline = await runClient({ ...long, deadlineSeconds: 1 });
    assert.equal(deadline.result.error?.code, "deadline_exceeded");
    await assertEngineKeepsModel(engine, model);

    // The engine still serves promptly after every failure.
    const after = await runClient(ask("Say yes.", { maxOutputTokens: 8 }));
    assert.equal(after.result.ok, true);

    // Offline: a sandbox that allows only loopback connections.
    const control = spawn("/usr/bin/sandbox-exec", ["-f", profile, "/usr/bin/nc", "-z", "-w", "2", "192.0.2.1", "443"], { stdio: "ignore" });
    assert.notEqual(await new Promise((resolve) => control.on("close", resolve)), 0, "the profile denies a non-loopback connection");
    const sandboxed = await runClient(ask("Name one ocean.", { maxOutputTokens: 24 }), profile);
    assert.equal(sandboxed.code, 0, sandboxed.stdout);
    assert.equal(sandboxed.result.ok, true);

    // A stopped engine is unavailable; no other endpoint is tried.
    await engine.stop();
    engine = undefined;
    const stopped = await runClient(ask("Hi"));
    assert.equal(stopped.result.error?.code, "engine_unavailable");
    for (const outcome of [answer, malformed, absent, cancelledResult, deadline, stopped]) {
      assert.ok(!outcome.stdout.includes(key.key), "the key never appears in output");
    }
  } finally {
    await engine?.stop().catch(() => undefined);
    await dispose();
    await rm(scratch, { recursive: true, force: true });
  }
});
