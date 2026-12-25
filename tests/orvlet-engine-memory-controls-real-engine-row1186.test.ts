// Row 1186 (specs/orvlet-engine-memory-controls-v153-row-1186.md): the remaining actual-native gates.
// Run with (opt-in; needs a built engine, loads no model, opens no microphone/camera/screen):
//   ORVLET_ROW1186_REAL_ENGINE=1 ORVLET_ENGINE_TEST_BINARY=<orvlet-engine> [ORVLET_ROW1186_EVIDENCE=<file>] \
//   pnpm exec tsx --test tests/orvlet-engine-memory-controls-real-engine-row1186.test.ts
// The real Main supervisor drives the real native engine process in an isolated HOME. Checked on the
// actual control channel: stopped refusal (no start), a clear on the running engine, a configure the
// native boundary rejects (old limits stay effective), a configure reset of every cap back to the
// engine defaults (including a default above the 56 GiB test ceiling), and a stale clear reply from an
// engine that Main has since replaced.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import type { OrvletEngineOptions } from "../packages/shared/src/orvlet-engine.ts";

const BINARY = process.env.ORVLET_ENGINE_TEST_BINARY;
const skip =
  process.env.ORVLET_ROW1186_REAL_ENGINE !== "1"
    ? "opt-in: set ORVLET_ROW1186_REAL_ENGINE=1"
    : !BINARY || !existsSync(BINARY)
      ? "set ORVLET_ENGINE_TEST_BINARY to a built orvlet-engine"
      : false;

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

test("row 1186 actual native memory-control gates", { skip, timeout: 240_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1186-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const evidence: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    engineBinary: BINARY,
    engineSHA256: createHash("sha256").update(await readFile(BINARY!)).digest("hex"),
  };

  let caps: Pick<OrvletEngineOptions, "memoryLimitBytes" | "cacheLimitBytes" | "wiredLimitBytes"> = {};
  const base = (): OrvletEngineOptions => ({
    idleUnloadSeconds: 0,
    promptReuse: true,
    automaticPromptCachePersistence: false,
    home,
    stateDirectory: join(home, "engine"),
    ...caps,
  });
  const processes: OrvletEngineProcess[] = [];
  let gate: Promise<void> | undefined;
  let starts = 0;
  const warnings: string[] = [];
  const supervisor = createOrvletEngineSupervisor({
    executablePath: BINARY!,
    env: { PATH: process.env.PATH, HOME: home, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    logger: { info() {}, warn: (message: string) => { warnings.push(message); } },
    engineOptions: base,
    startTimeoutMs: 120_000,
    startProcess: async startOptions => {
      starts++;
      const real = await startOrvletEngineProcess(startOptions);
      processes.push(real);
      // The reply is the engine's own; only its delivery to Main is held while a test replaces the engine.
      return new Proxy(real, {
        get(target, key) {
          if (key === "request") {
            return async (method: string, params?: Record<string, unknown>, o?: { timeoutMs?: number }) => {
              const value = await target.request(method, params, o);
              if (method === "clearMLXBufferCache" && gate) await gate;
              return value;
            };
          }
          const member = Reflect.get(target, key);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
    },
  });
  t.after(() => supervisor.dispose());
  const limits = (state: Awaited<ReturnType<typeof supervisor.refreshStatus>>) => {
    const m = state.status?.memory;
    assert.ok(m, "engine reported memory status");
    return { memory: m.mlxMemoryLimitBytes, cache: m.mlxCacheLimitBytes, active: m.mlxActiveBytes, cached: m.mlxCacheBytes, peak: m.mlxPeakBytes };
  };

  // 1. Stopped actual: Main has no engine; the operation refuses and starts nothing.
  assert.equal(supervisor.state().process, "stopped");
  assert.equal(await supervisor.clearMLXBufferCache(), undefined);
  assert.equal(starts, 0);
  assert.equal(supervisor.state().process, "stopped");
  evidence.stoppedActualRPC = { result: "undefined", starts, state: "stopped" };

  // 2. Default start; baseline limits and a clear on the running engine (no model resident).
  await supervisor.start();
  const baseline = limits(await supervisor.refreshStatus());
  evidence.defaultLimits = baseline;
  const cleared = await supervisor.clearMLXBufferCache();
  assert.ok(cleared);
  assert.equal(cleared.deferred, false);
  evidence.runningClear = { deferred: cleared.deferred, cachedBytesAfter: cleared.status.memory?.mlxCacheBytes };

  // 3. Configure explicit caps at or below 56 GiB through the supervisor's tracked configure.
  caps = { memoryLimitBytes: 20 * GiB, cacheLimitBytes: 64 * MiB, wiredLimitBytes: 16 * GiB };
  await supervisor.reconfigure();
  const capped = limits(await supervisor.refreshStatus());
  assert.equal(capped.memory, 20 * GiB);
  assert.equal(capped.cache, 64 * MiB);
  evidence.cappedLimits = capped;

  // 4. Rejected reconfigure on the native boundary (bypassing Main's own validation): old limits stay.
  const live = processes.at(-1)!;
  const rejections: Record<string, unknown> = {};
  for (const [name, options] of Object.entries({
    cacheAboveTiB: { ...base(), cacheLimitBytes: 2 * 1024 * GiB },
    memoryBelowMin: { ...base(), memoryLimitBytes: 1 * MiB },
    wiredAboveTiB: { ...base(), wiredLimitBytes: 2 * 1024 * GiB },
  })) {
    // The native boundary answers a rejected configure with a terminal `failed` outcome.
    const outcome = (await live.request("configure", { options })) as { state?: string; mutationApplied?: boolean; error?: string };
    assert.equal(outcome.state, "failed", `${name}: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.mutationApplied, false);
    rejections[name] = { state: outcome.state, mutationApplied: outcome.mutationApplied, error: outcome.error };
  }
  const afterRejected = limits(await supervisor.refreshStatus());
  assert.equal(afterRejected.memory, capped.memory);
  assert.equal(afterRejected.cache, capped.cache);
  evidence.rejectedReconfigureActual = { rejections, limitsAfter: afterRejected };

  // 5. Main-side rejection: invalid saved options never reach the engine and the old limits remain.
  caps = { cacheLimitBytes: 2 * 1024 * GiB };
  warnings.length = 0;
  await supervisor.reconfigure();
  assert.ok(warnings.some(w => /configure failed/.test(w)), `expected a configure failure warning: ${JSON.stringify(warnings)}`);
  const afterMain = limits(await supervisor.refreshStatus());
  assert.equal(afterMain.cache, capped.cache);
  evidence.mainRejectedReconfigure = { warning: warnings[0], limitsAfter: afterMain };

  // 6. Full reset: every saved cap removed returns the engine defaults, including any default above 56 GiB.
  caps = {};
  await supervisor.reconfigure();
  const reset = limits(await supervisor.refreshStatus());
  assert.equal(reset.memory, baseline.memory);
  assert.equal(reset.cache, baseline.cache);
  evidence.fullReset = { limits: reset, defaultAboveTestCeiling: (reset.memory ?? 0) > 56 * GiB, testCeilingBytes: 56 * GiB };

  // 7. Stale actual: the engine's own reply arrives after Main replaced the engine and is refused.
  let release!: () => void;
  gate = new Promise<void>(resolve => { release = resolve; });
  const pending = supervisor.clearMLXBufferCache();
  const outcome = pending.then(() => "accepted", (error: Error) => error.message);
  await new Promise(resolve => setTimeout(resolve, 500));
  await supervisor.stop();
  release();
  const message = await outcome;
  assert.match(message, /engine changed/);
  gate = undefined;
  evidence.staleActualRPC = { result: message, stoppedBeforeReplyDelivered: true };
  assert.equal(await supervisor.clearMLXBufferCache(), undefined);
  evidence.stoppedAfterStaleRefusal = true;

  await supervisor.stop();
  evidence.finishedAt = new Date().toISOString();
  evidence.engineStarts = starts;
  const out = process.env.ORVLET_ROW1186_EVIDENCE;
  if (out) await writeFile(out, JSON.stringify(evidence, null, 2) + "\n");
});
