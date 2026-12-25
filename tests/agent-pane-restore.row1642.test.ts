// Run with: pnpm exec tsx --test tests/agent-pane-restore.row1642.test.ts
// specs/agent-pane-restart-restore.md (ledger row 1642): the Local Host's restore records (atomic
// 0600 file, refresh of scrollback and session id, exit removes), Claude Code and Codex session
// discovery from their local layouts, resume arguments and prelude, and offers that exclude panes
// whose terminal host session still runs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { agentPaneRestorePrelude, agentResumeArgs } from "../packages/shared/src/agent-pane-restore.ts";
import {
  claudeProjectDirName,
  createAgentPaneRestoreStore,
  findAgentSessionId,
} from "../packages/services/src/terminal/agentPaneRestore.ts";

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pane-restore-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("resume arguments only for agents with an adapter and a plain session id", () => {
  assert.deepEqual(agentResumeArgs("claude-code", "0b5f6c2e-1111-4a2b-9c3d-123456789abc"), ["--resume", "0b5f6c2e-1111-4a2b-9c3d-123456789abc"]);
  assert.deepEqual(agentResumeArgs("codex", "019a0000-aaaa-bbbb"), ["resume", "019a0000-aaaa-bbbb"]);
  assert.equal(agentResumeArgs("gemini", "0b5f6c2e-1111"), undefined);
  assert.equal(agentResumeArgs("claude-code", "--dangerous; rm"), undefined);
  assert.equal(agentResumeArgs("claude-code", undefined), undefined);
  assert.match(agentPaneRestorePrelude({ label: "Claude Code", scrollback: "old output", resumedSessionId: "abcdef12" }), /old output\r\n\r\n\[Restored after the Mac restarted\. Resuming Claude Code session abcdef12\.\]/u);
  assert.match(agentPaneRestorePrelude({ label: "Gemini CLI" }), /Gemini CLI cannot resume a session; it started fresh\./u);
});

test("Claude Code and Codex sessions are found for the folder and after the pane started", async (t) => {
  const home = await temp(t);
  const cwd = "/Users/example/my.project";
  const claudeDir = join(home, ".claude", "projects", claudeProjectDirName(cwd));
  assert.equal(claudeProjectDirName(cwd), "-Users-example-my-project");
  await mkdir(claudeDir, { recursive: true });
  const startedAt = Date.now();
  const old = join(claudeDir, "11111111-aaaa-4aaa-8aaa-111111111111.jsonl");
  await writeFile(old, "{}\n");
  await utimes(old, new Date(startedAt - 60_000), new Date(startedAt - 60_000));
  await writeFile(join(claudeDir, "22222222-bbbb-4bbb-8bbb-222222222222.jsonl"), "{}\n");
  await writeFile(join(claudeDir, "not a session.txt"), "x");
  assert.equal(await findAgentSessionId({ agentId: "claude-code", cwd, startedAt, home }), "22222222-bbbb-4bbb-8bbb-222222222222");
  assert.equal(await findAgentSessionId({ agentId: "claude-code", cwd: "/elsewhere", startedAt, home }), undefined);

  const today = new Date();
  const day = join(home, ".codex", "sessions", String(today.getFullYear()), String(today.getMonth() + 1).padStart(2, "0"), String(today.getDate()).padStart(2, "0"));
  await mkdir(day, { recursive: true });
  await writeFile(join(day, "rollout-a.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "019a7c00-other-folder", cwd: "/elsewhere" } })}\n`);
  await writeFile(join(day, "rollout-b.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "019a7c00-this-folder", cwd } })}\n{"type":"x"}\n`);
  assert.equal(await findAgentSessionId({ agentId: "codex", cwd, startedAt, home }), "019a7c00-this-folder");
  assert.equal(await findAgentSessionId({ agentId: "gemini", cwd, startedAt, home }), undefined);
});

test("records: started, refreshed on save, removed on exit; offers skip live sessions; take consumes", async (t) => {
  const dir = await temp(t);
  const filePath = join(dir, "terminal", "agent-pane-restore.json");
  let live: Set<string> | null = new Set(["host-1", "host-2"]);
  const scrollback = new Map([["host-1", "claude output"], ["host-2", "gemini output"]]);
  const store = createAgentPaneRestoreStore({
    filePath,
    readScrollback: (id) => scrollback.get(id),
    liveHostSessions: async () => live,
    findSessionId: async ({ agentId }) => (agentId === "claude-code" ? "33333333-cccc-4ccc-8ccc-333333333333" : undefined),
    setInterval: () => ({ cancel: () => undefined }),
  });
  store.started({ hostSessionId: "host-1", workspaceKey: "/w", cwd: "/w", agentId: "claude-code", label: "Claude Code", startedAt: 1 });
  store.started({ hostSessionId: "host-2", workspaceKey: "/w", cwd: "/w/sub", agentId: "gemini", label: "Gemini CLI", startedAt: 2 });
  store.started({ hostSessionId: "host-3", workspaceKey: "/other", cwd: "/other", agentId: "codex", label: "Codex", startedAt: 3 });
  store.ended("host-3");
  await store.save("shutdown");
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(filePath, "utf8")) as { records: Array<Record<string, unknown>> };
  assert.deepEqual(saved.records.map((record) => [record.hostSessionId, record.sessionId ?? null, record.scrollback, record.reason]), [
    ["host-1", "33333333-cccc-4ccc-8ccc-333333333333", "claude output", "shutdown"],
    ["host-2", null, "gemini output", "shutdown"],
  ]);
  store.dispose();

  // The next launch: a new Local Host reads the file. While the old host still runs them, nothing is offered.
  const next = createAgentPaneRestoreStore({ filePath, readScrollback: () => undefined, liveHostSessions: async () => live, setInterval: () => ({ cancel: () => undefined }) });
  assert.deepEqual(await next.offers("/w"), []);
  live = null; // The Mac restarted: no terminal host runs.
  const offers = await next.offers("/w");
  assert.deepEqual(offers.map((offer) => [offer.agentId, offer.cwd, offer.resumable]), [
    ["claude-code", "/w", true],
    ["gemini", "/w/sub", false],
  ]);
  assert.deepEqual(await next.offers("/other"), [], "another workspace is not offered");
  const taken = await next.take("/w");
  assert.deepEqual(taken.map((record) => record.hostSessionId), ["host-1", "host-2"]);
  assert.deepEqual(await next.offers("/w"), [], "restore or decline consumes the offer");
  await assert.rejects(stat(filePath), "the empty file is removed");
});
