// Run with: pnpm exec tsx --test packages/services/test/agentSessionList.row3101.test.ts
// Row 3101: an ACP agent's own session list (paged, malformed entries skipped, refused without the capability) and the import registry
// that makes importing the same native session twice open the same task.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createNativeImportRegistry, listNativeAgentSessions } from "../src/external-agents/agentSessionList.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-session-list-agent.mjs", import.meta.url));
const launch = (extra: Record<string, string> = {}) => ({ title: "Fake Agent", command: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? "", ...extra } });

test("lists two pages, skips a malformed entry and keeps the agent's own titles", async () => {
  const sessions = await listNativeAgentSessions(launch(), process.cwd());
  assert.deepEqual(sessions.map((session) => session.sessionId), ["s-1", "s-2"]);
  assert.equal(sessions[0]?.title, "First chat");
  assert.equal(sessions[1]?.title, undefined, "a blank title is not invented");
  assert.equal(sessions[0]?.updatedAt, "2026-11-01T10:00:00Z");
});

test("refuses an agent that did not announce session listing", async () => {
  await assert.rejects(listNativeAgentSessions(launch({ FAKE_NO_LIST: "1" }), process.cwd()), /does not offer a list of its own sessions/u);
});

test("the import registry returns the same task for the same agent, native id and project", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-imports-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registry = createNativeImportRegistry(() => join(dir, "agent-session-imports.json"));
  assert.equal(await registry.find("a", "s-1", "/p"), undefined);
  await registry.record({ agentId: "a", nativeSessionId: "s-1", workspacePath: "/p", taskId: "task-1" }, 1);
  assert.equal(await registry.find("a", "s-1", "/p"), "task-1");
  assert.equal(await registry.find("a", "s-1", "/other"), undefined, "another project is another import");
  assert.equal(await registry.find("b", "s-1", "/p"), undefined, "another agent is another import");
  await registry.record({ agentId: "a", nativeSessionId: "s-1", workspacePath: "/p", taskId: "task-2" }, 2);
  assert.equal(await registry.find("a", "s-1", "/p"), "task-2", "recording again replaces, never duplicates");
});
