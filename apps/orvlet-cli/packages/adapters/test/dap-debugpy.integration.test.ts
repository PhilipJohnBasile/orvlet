// Real debugpy run (specs/debugging.md "Verification"); skipped when debugpy is not importable.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/dap-debugpy.integration.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DebugResult } from "@orvlet/contracts";
import { DebugSessionManager, detectDebugAdapters } from "../src/dap/index.ts";

const PROGRAM = `def total_price(items):
    total = 0
    for price, quantity in items:
        total += price * quantity
    return total


def main():
    cart = [(3, 2), (4, 1)]
    result = total_price(cart)
    print("total", result)


main()
`;

function ok<T>(result: DebugResult<T>): T {
  if (result.status !== "ok") assert.fail(`${result.code}: ${result.message}`);
  return result.value;
}

/** pids of debugpy adapter, launcher and debuggee processes. */
function debugpyPids(): Set<string> {
  return new Set(
    execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n")
      .filter((line) => /debugpy|cart\.py/u.test(line) && !line.includes("ps -ax"))
      .map((line) => line.trim().split(/\s+/u)[0]!),
  );
}

test("debugpy: breakpoint, locals, step, evaluate, terminate", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-debugpy-"));
  const adapters = (
    await detectDebugAdapters({ userConfigPath: join(root, "none.json"), env: process.env })
  ).filter((adapter) => adapter.name === "debugpy");
  if (adapters.length === 0) {
    t.skip("debugpy is not importable from python3 on this machine");
    await rm(root, { recursive: true, force: true });
    return;
  }
  const program = join(root, "cart.py");
  await writeFile(program, PROGRAM);
  const before = debugpyPids();
  const started = () => [...debugpyPids()].filter((pid) => !before.has(pid));
  const manager = new DebugSessionManager({ adapters, env: process.env });
  const opts = { timeoutMs: 30_000 };
  try {
    ok(await manager.setBreakpoint({ path: program, line: 4 }, opts));
    const stop = ok(await manager.launch({ program, cwd: root, workspaceRoot: root }, opts));
    assert.equal(stop.session.state, "stopped", JSON.stringify(stop));
    assert.equal(stop.session.stop?.line, 4);
    assert.equal(stop.session.stop?.frameName, "total_price");
    const locals = Object.fromEntries((stop.details?.variables ?? []).map((variable) => [variable.name, variable.value]));
    assert.equal(locals.total, "0");
    assert.equal(locals.price, "3");
    const evaluated = ok(await manager.evaluate({ expression: "price * quantity" }, opts));
    assert.equal(evaluated.result, "6");
    const stepped = ok(await manager.resume({ kind: "next" }, opts));
    assert.equal(stepped.outcome, "stopped");
    assert.equal(stepped.session.stop?.line, 3);
    const stack = ok(await manager.stackTrace({ levels: 10 }, opts));
    assert.deepEqual(stack.frames.slice(0, 3).map((frame) => frame.name), ["total_price", "main", "<module>"]);
    ok(await manager.removeBreakpoint({ path: program, line: 4 }, opts));
    const finished = ok(await manager.resume({ kind: "continue" }, opts));
    assert.equal(finished.outcome, "terminated");
    assert.match(ok(manager.output({})).text, /total 10/u);
    ok(await manager.setBreakpoint({ path: program, line: 4 }, opts));
    ok(await manager.launch({ program, cwd: root, workspaceRoot: root }, opts));
    ok(await manager.terminate(opts));
    const deadline = Date.now() + 5_000;
    while (started().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(started(), []);
  } finally {
    await manager.release();
    await rm(root, { recursive: true, force: true });
  }
});
