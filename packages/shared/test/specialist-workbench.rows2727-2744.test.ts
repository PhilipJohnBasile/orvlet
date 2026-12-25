// Rows 2727-2744: every workbench tool runs its sample and the key claims of each row hold.
import assert from "node:assert/strict";
import test from "node:test";
import { SPECIALIST_TOOLS } from "../src/specialist-workbench.js";

const run = async (id: string, patch?: (input: any) => void): Promise<any> => {
  const tool = SPECIALIST_TOOLS.find((t) => t.id === id)!;
  const input = JSON.parse(tool.sample);
  patch?.(input);
  return tool.run(input);
};

test("every row 2727-2744 is covered by a tool whose sample runs", async () => {
  const rows = new Set(SPECIALIST_TOOLS.flatMap((t) => t.rows));
  for (let r = 2727; r <= 2744; r++) assert.ok(rows.has(r), `row ${r} has a tool`);
  for (const tool of SPECIALIST_TOOLS) assert.notEqual(await tool.run(JSON.parse(tool.sample)), undefined, tool.id);
});

test("gates", async () => {
  const c = await run("certify");
  assert.equal(c.status, "cannot_certify");
  assert.ok(c.cannotCertify.includes("Zzxq") && c.cannotCertify.includes("mini widget"));
  const g = await run("number-guard");
  assert.equal(g.guard.status, "stripped");
  assert.deepEqual(g.guard.removed, ["41"]);
  assert.equal((await run("scoreboard")).find((r: any) => r.capability === "lookup").hardFailures, 1);
  assert.equal((await run("judge-agreement")).agreement.alarm, true);
  assert.equal((await run("anchors")).passed, true);
  assert.equal((await run("pooled")).status, "pooled");
  assert.equal((await run("pooled", (i) => { i.seedMeans = [8]; })).status, "draw");
  assert.equal((await run("completion-gate")).ok, false);
  assert.equal((await run("source-ledger")).exportAsShippable.allowed, false);
  assert.equal((await run("cost-cap")).status, "refused");
  assert.equal((await run("cost-cap", (i) => { i.confirmAmount = 5.2; })).status, "ran");
  assert.equal((await run("route")).path, "deterministic");
  const slow = await run("route", (i) => { i.text = "why does it feel warm"; i.modelDelayMs = 400; i.budgetMs = 20; });
  assert.equal(slow.path, "fallback");
  const b = await run("budget");
  assert.equal(b.status, "timeout");
  assert.ok(b.returnedAfterMs < 1000);
  const e = await run("extraction");
  assert.equal(e.resumedComplete, true);
  assert.equal(e.stoppedAfter.nextWindow, 1);
  assert.equal((await run("paired", (i) => { i.baseline = [1]; i.treatment = [2]; })).verdict, "single_draw");
  assert.equal((await run("paired")).verdict, "better");
});
