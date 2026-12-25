// Row 1412 live acceptance (specs/orvlet-engine-language-model-provider-v153-row-1412.md): the separate
// sample Mac app `orvlet-engine-fm-sample` uses a real Orvlet Engine model through Foundation Models'
// LanguageModelSession. The engine is the release binary built from this checkout, started with Main's
// own process starter; the named key comes from Main's own key store; the model is Qwen3-0.6B (MLX)
// already in the Hugging Face cache. Skipped without the sample app, the engine binary or the model.
// Run: pnpm exec tsx --test tests/orvlet-engine-language-model-provider-live.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

const sample = process.env.ORVLET_FM_SAMPLE ??
  join(process.cwd(), "packages/desktop/native/orvlet-engine-language-model/Examples/OrvletEngineFMSample/.build/release/orvlet-engine-fm-sample");
const binary = await liveEngineBinary();
const skip = !binary ? "no fresh release engine binary" : !existsSync(sample) ? "no sample app build" : !modelOnDisk(QWEN3_MLX) ? "no Qwen3 model" : false;

/** Loopback only: every other IP destination is denied to the sandboxed process. */
const loopbackOnly = `(version 1)
(allow default)
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))
`;

interface Run {
  readonly code: number | null;
  readonly lines: Record<string, unknown>[];
  readonly last: Record<string, unknown>;
  readonly stderr: string;
}

function run(command: string, args: string[], stdin: string, sandboxProfile?: string): Promise<Run> {
  const file = sandboxProfile ? "/usr/bin/sandbox-exec" : command;
  const argv = sandboxProfile ? ["-f", sandboxProfile, command, ...args] : args;
  return new Promise((resolve, reject) => {
    const child = spawn(file, argv, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      resolve({ code, lines, last: lines.at(-1) ?? {}, stderr });
    });
    child.stdin.end(stdin);
  });
}

async function engineIdleWith(engine: LiveEngine, model: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  let status: { state?: string; model?: { id?: string } | null } = {};
  while (Date.now() < deadline) {
    status = (await engine.process.request("status", {}, { timeoutMs: 10_000 })) as typeof status;
    if (status.state === "ready" && status.model?.id === model) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`The engine did not return to ready with ${model}: ${JSON.stringify(status)}`);
}

test("a separate Mac app streams, cancels and selects a local Orvlet Engine model through LanguageModelSession", { skip }, async () => {
  const { home, dispose } = await liveModelHome([QWEN3_MLX]);
  const scratch = await mkdtemp("/tmp/orvlet-fm-live-");
  const profile = join(scratch, "loopback-only.sb");
  await writeFile(profile, loopbackOnly);
  let engine: LiveEngine | undefined;
  try {
    engine = await startLiveEngine(binary!, home);
    const model = (await engineModels(engine)).find((entry) => entry.id.startsWith(QWEN3_MLX))?.id;
    assert.ok(model, "the engine lists Qwen3 from the disposable home");
    await loadModel(engine, model);
    const store = namedKeyStore(engine, home);
    const key = await store.create("Sample app", ["inference", "models:read"]);
    // A second key keeps the gateway listening after the first is revoked.
    await store.create("Another app", ["models:read"]);
    const keyLine = `${key.key}\n`;

    // Model selection: the listing marks the loaded chat model.
    const listing = await run(sample, ["models", "--endpoint", key.endpoint], keyLine);
    assert.equal(listing.code, 0, listing.stderr);
    const models = listing.last.models as { id: string; loaded: boolean; format?: string; contextLength?: number }[];
    const listed = models.find((entry) => entry.id === model);
    assert.equal(listed?.loaded, true, JSON.stringify(models));
    assert.equal(listed?.format, "mlx");
    assert.ok((listed?.contextLength ?? 0) > 0, "a loaded model reports its serving context");

    // A streamed answer with usage, from the model the listing marks as loaded.
    const answer = await run(sample, ["respond", "--endpoint", key.endpoint, "--model", "loaded",
      "--prompt", "Name three colors of the rainbow.", "--max-tokens", "48"], keyLine);
    assert.equal(answer.code, 0, answer.stderr);
    assert.equal(answer.last.ok, true);
    assert.equal(answer.last.model, model);
    assert.ok(String(answer.last.text).trim().length > 0);
    assert.ok(Number(answer.last.updates) >= 2, "the response streamed in several updates");
    const usage = answer.last.usage as { inputTokens: number; outputTokens: number };
    assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0 && usage.outputTokens <= 48, JSON.stringify(usage));
    console.log(`[1412] streamed ${answer.last.updates} updates, first after ${answer.last.firstUpdateMs} ms: ${JSON.stringify(answer.last.text)}`);

    // Cancelling the stream ends the request; the engine finishes the turn and serves the next one.
    const cancel = await run(sample, ["cancel", "--endpoint", key.endpoint, "--model", model,
      "--prompt", "Count from 1 to 1000, one number per line.", "--max-tokens", "3000", "--after-updates", "3"], keyLine);
    assert.equal(cancel.code, 0, cancel.stderr);
    assert.equal(cancel.last.endedBy, "cancellation", JSON.stringify(cancel.last));
    assert.ok(Number(cancel.last.cancelToEndMs) < 2000, JSON.stringify(cancel.last));
    await engineIdleWith(engine, model);
    const afterCancel = await run(sample, ["respond", "--endpoint", key.endpoint, "--model", model, "--prompt", "Say hello.", "--max-tokens", "16"], keyLine);
    assert.equal(afterCancel.last.ok, true, afterCancel.stderr);

    // Offline: the same app in a sandbox that allows only loopback connections.
    const control = await run("/usr/bin/nc", ["-z", "-w", "2", "192.0.2.1", "443"], "", profile);
    assert.notEqual(control.code, 0, "the profile denies a non-loopback connection");
    const sandboxed = await run(sample, ["respond", "--endpoint", key.endpoint, "--model", "loaded",
      "--prompt", "Name one planet.", "--max-tokens", "24"], keyLine, profile);
    assert.equal(sandboxed.code, 0, sandboxed.stderr);
    assert.equal(sandboxed.last.ok, true);
    assert.ok(String(sandboxed.last.text).trim().length > 0);

    // Explicit unavailability: an unloaded model, a revoked key, a stopped engine. No fallback model.
    await engine.process.request("unload", {}, { timeoutMs: 60_000 });
    const unloaded = await run(sample, ["respond", "--endpoint", key.endpoint, "--model", model, "--prompt", "Hi."], keyLine);
    assert.equal(unloaded.code, 3);
    assert.equal((unloaded.last.error as { code: string }).code, "model_not_loaded");
    const noneLoaded = await run(sample, ["respond", "--endpoint", key.endpoint, "--model", "loaded", "--prompt", "Hi."], keyLine);
    assert.equal((noneLoaded.last.error as { code: string }).code, "no_loaded_model");
    await key.revoke();
    const revoked = await run(sample, ["models", "--endpoint", key.endpoint], keyLine);
    assert.equal((revoked.last.error as { code: string; detail?: string }).code, "http_status");
    await engine.stop();
    engine = undefined;
    const stopped = await run(sample, ["models", "--endpoint", key.endpoint], keyLine);
    assert.equal(stopped.code, 2);
    assert.equal((stopped.last.error as { code: string }).code, "engine_unavailable");
    for (const result of [unloaded, revoked, stopped]) assert.ok(!JSON.stringify(result.last).includes(key.key), "no key in output");
  } finally {
    await engine?.stop().catch(() => undefined);
    await dispose();
    await rm(scratch, { recursive: true, force: true });
  }
});
