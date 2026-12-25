import assert from "node:assert/strict";
import test from "node:test";
import { OpenCodeExternalAgent } from "../../adapters/src/external-agent/opencode-external-agent.ts";
import type { OpenCodeTaskCommand } from "@orvlet/shared/opencode-server";

for (const agent of [undefined, { id: "plan", name: "Plan", mode: "subagent" }, { id: "other", name: "Plan", mode: "primary" }, { id: "plan", name: "Plan", mode: "primary" }, { id: "plan", name: "Plan", mode: "all" }]) {
  test(`HTTP Plan capability requires the discovered exact callable agent: ${JSON.stringify(agent)}`, async () => {
    const calls: OpenCodeTaskCommand[] = [];
    const port = new OpenCodeExternalAgent({ binding: { version: 1, agentId: "opencode", title: "OpenCode", useWorktree: false, openCodeServerUrl: "http://127.0.0.1:1" }, workspacePath: "/fixture", transport: { async request(command) { calls.push(command); return command.op === "connect" ? { token: "fixture", catalog: { models: [], agents: agent ? [agent] : [] } } : {}; } } });
    assert.deepEqual(port.sessionOptions().execution, { transport: "opencode-http", planMode: false });
    const discovered = await port.discoverSessionOptions();
    assert.deepEqual(discovered.execution, { transport: "opencode-http", planMode: agent?.id === "plan" && (agent.mode === "primary" || agent.mode === "all") });
    assert.deepEqual(calls.map(call => call.op), ["connect", "close"], "catalog capability must not prepare or prompt a native session");
  });
}
