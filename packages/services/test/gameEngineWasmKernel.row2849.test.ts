// Run with: pnpm exec tsx --test packages/services/test/gameEngineWasmKernel.row2849.test.ts
// Row 2849 (web target, WebAssembly): the generated game builds a wasm32 physics kernel from src/kernel.c with the local clang,
// and the game plays identically on it: every frame's digest and the final state equal the TypeScript physics.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createGameEngine } from "../src/game-engine/gameEngineHost.js";
import { findWasmClang, loadKernel } from "../src/game-engine/gameEngineKernel.js";

test("the wasm kernel builds and matches the TypeScript physics on every frame", { timeout: 240_000 }, async (t) => {
  if (!(await findWasmClang())) {
    t.skip("no wasm32-capable clang on this machine");
    return;
  }
  const ws = await mkdtemp(join(tmpdir(), "orvlet-game-wasm-"));
  const engine = createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
  try {
    const created = await engine.handle({ taskId: "task-1", workspacePath: ws, request: { kind: "create", name: "Star Runner", target: "web" } });
    assert.equal(created.kind, "project");
    if (created.kind !== "project") throw new Error("unreachable");
    const built = await engine.handle({ taskId: "task-1", workspacePath: ws, request: { kind: "build", projectId: created.project.id } });
    assert.equal(built.kind, "build");
    const root = await realpath(join(ws, created.project.folder));
    const wasmPath = join(root, "dist/kernel.wasm");
    assert.ok((await readFile(wasmPath)).length > 100, "dist/kernel.wasm exists");
    const core = (await import(`${pathToFileURL(join(root, "dist/core.mjs")).href}?w=${Date.now()}`)) as {
      createState(seed: number): Record<string, unknown>;
      step(state: Record<string, unknown>, input: { left: boolean; right: boolean; jump: boolean; start: boolean }, input2?: unknown): unknown;
      digest(state: Record<string, unknown>): number;
      useKernel(kernel: unknown): void;
      physicsBackend(): string;
    };
    const script = (frame: number) => ({ left: frame % 97 > 80, right: frame % 120 < 90, jump: frame % 37 < 5, start: false });
    const run = (kernel: unknown) => {
      core.useKernel(kernel);
      const state = core.createState(7);
      const digests: number[] = [];
      for (let frame = 1; frame <= 1500; frame += 1) {
        core.step(state, script(frame), frame > 700 ? script(frame + 13) : undefined);
        digests.push(core.digest(state));
      }
      return { digests, state: JSON.parse(JSON.stringify(state)) as unknown, backend: core.physicsBackend() };
    };
    const ts = run(null);
    const kernel = await loadKernel(wasmPath);
    assert.ok(kernel, "the kernel instantiates");
    const wasm = run(kernel);
    assert.equal(ts.backend, "ts");
    assert.equal(wasm.backend, "wasm");
    assert.deepEqual(wasm.digests, ts.digests, "every frame digest is identical");
    assert.deepEqual(wasm.state, ts.state, "the final state is identical");
    assert.ok(new Set(ts.digests).size > 100, "the script actually moves the game");
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});
