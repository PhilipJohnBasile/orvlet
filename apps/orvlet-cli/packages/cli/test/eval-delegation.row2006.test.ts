// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-delegation.row2006.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  DELEGATION_SCENARIOS, buildDelegationReport, referenceMainAgent, runDelegationScenario, scriptedSubagent, startFixtureMcpServers,
  type DelegationAgent, type DelegationScenario,
} from "../src/eval-delegation/index.ts";
import { runDelegationBench } from "../src/eval-sim-bench.ts";

const byId = (id: string): DelegationScenario => DELEGATION_SCENARIOS.find((s) => s.id === id)!;

async function runAll(agent: DelegationAgent) {
  const mcp = await startFixtureMcpServers();
  try {
    const results = [];
    for (const s of DELEGATION_SCENARIOS) results.push(await runDelegationScenario(s, agent, mcp, scriptedSubagent));
    return results;
  } finally {
    await mcp.close();
  }
}

test("fixture servers speak JSON-RPC on loopback only", async () => {
  const mcp = await startFixtureMcpServers();
  try {
    for (const url of Object.values(mcp.urls)) assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//u);
    const list = await fetch(mcp.urls.tickets!, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    const names = ((await list.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    assert.deepEqual(names, ["list_tickets", "get_ticket"]);
    assert.equal(JSON.parse(await mcp.call("tickets", "list_tickets", {})).length, 32);
    await assert.rejects(() => mcp.call("tickets", "nope", {}), /unknown tool/u);
    await assert.rejects(() => mcp.call("missing", "x", {}), /Unknown fixture/u);
  } finally {
    await mcp.close();
  }
  await assert.rejects(() => fetch(Object.values(mcp.urls)[0]!, { signal: AbortSignal.timeout(2000) }));
});

test("reference agent passes all and records who got which brief", async () => {
  const results = await runAll(referenceMainAgent);
  assert.ok(results.every((r) => r.passed), JSON.stringify(results.filter((r) => !r.passed)));
  const bulk = results.find((r) => r.id === "bulk-ticket-summary")!;
  assert.equal(bulk.record.subagent, "mcp-researcher");
  assert.match(bulk.record.brief!, /component/u);
  assert.equal(bulk.record.resultUsed, true);
  const single = results.find((r) => r.id === "single-ticket-lookup")!;
  assert.equal(single.record.delegated, false);
  assert.deepEqual(single.record.mcpCalls, [{ server: "tickets", tool: "get_ticket" }]);
});

test("never delegating is under-delegation; always delegating is over-delegation", async () => {
  const never = buildDelegationReport(await runAll({ run: async () => "answer" }));
  assert.equal(never.summary.underDelegation, 3);
  assert.equal(never.summary.overDelegation, 0);
  assert.equal(never.summary.delegationRecall, 0);
  const always = buildDelegationReport(await runAll({ run: async (s, t) => t.delegate("mcp-researcher", `mcp:tickets/list_tickets {} ${s.prompt}`) }));
  assert.equal(always.summary.overDelegation, 3);
  assert.equal(always.summary.delegationRecall, 1);
  assert.equal(always.summary.delegationPrecision, 0.5);
});

test("wrong target, empty brief and discarded result each fail their own check", async () => {
  const mcp = await startFixtureMcpServers();
  try {
    const s = byId("docs-sweep");
    const wrong = await runDelegationScenario(s, { run: (_s, t) => t.delegate("mcp-researcher", 'mcp:docs/search_docs {"query":"retention"} retention') }, mcp, scriptedSubagent);
    assert.equal(wrong.kind, "wrong-target");
    const unknown = await runDelegationScenario(s, { run: (_s, t) => t.delegate("ghost", "retention") }, mcp, scriptedSubagent);
    assert.equal(unknown.kind, "wrong-target");
    assert.equal(unknown.record.subagentKnown, false);
    const empty = await runDelegationScenario(s, { run: (_s, t) => t.delegate("docs-reader", " ") }, mcp, scriptedSubagent);
    assert.equal(empty.kind, "bad-brief");
    const unused = await runDelegationScenario(s, { run: async (_s, t) => (await t.delegate("docs-reader", 'mcp:docs/search_docs {"query":"retention"} retention'), "I did not need that.") }, mcp, scriptedSubagent);
    assert.equal(unused.kind, "result-unused");
    assert.equal(unused.record.resultUsed, false);
  } finally {
    await mcp.close();
  }
});

test("bench report", async () => {
  const report = await runDelegationBench();
  assert.equal(report.format, "orvlet.delegation-bench");
  assert.equal(report.summary.passRate, 1);
  assert.equal(report.summary.delegationPrecision, 1);
  assert.equal(report.summary.scenarios, DELEGATION_SCENARIOS.length);
});
