// AG-UI endpoint agents (specs/ag-ui-agents.md): resolving a task against an `aguiUrl` entry
// returns the AG-UI port with the worktree option forced off, an ACP entry still resolves to the
// ACP port, and a stored AG-UI binding resumes with its thread id.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-agui-binding.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionEntryInfo } from "@orvlet/contracts";
import { resolveExternalAgentForApp } from "../src/app/external-agent-binding.ts";

const FAKE_AGENT = fileURLToPath(new URL("../../adapters/test/fixtures/fake-acp-agent.mjs", import.meta.url));

/**
 * Which port class was chosen. Compared by name rather than `instanceof`: the binding resolves
 * `@orvlet/adapters/external-agent` (built `dist`) while this test loads the TypeScript source, so
 * the two module copies hold different class objects for the same class.
 */
function portKind(port: unknown): string {
  return (port as { constructor?: { name?: string } } | undefined)?.constructor?.name ?? "none";
}

async function home(t: test.TestContext): Promise<{ HOME: string; PATH: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-agui-binding-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".orvlet", "cli"), { recursive: true });
  await writeFile(
    join(dir, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        { id: "graph", title: "Graph Agent", aguiUrl: "http://127.0.0.1:8123/agui" },
        { id: "fake", title: "Fake ACP", command: process.execPath, args: [FAKE_AGENT], env: [] },
      ],
    }),
  );
  return { HOME: dir, PATH: "/usr/bin" };
}

function resolve(env: { HOME: string; PATH: string }, agentId: string, useWorktree: boolean) {
  return resolveExternalAgentForApp({
    request: { agentId, useWorktree },
    resume: false,
    sessionId: "task-1" as never,
    sessionStore: {} as never,
    workspacePath: "/tmp/fictional-agui-workspace",
    env,
    clientVersion: "test",
  });
}

test("an aguiUrl entry resolves to the AG-UI port with the worktree option forced off", async (t) => {
  const env = await home(t);
  const port = await resolve(env, "graph", true);
  assert.ok(port);
  t.after(() => port.close());
  assert.equal(portKind(port), "AguiExternalAgent", "the endpoint entry gets the AG-UI port");
  assert.equal(port.agentId, "graph");
  assert.equal(port.binding().useWorktree, false, "an endpoint agent never records a worktree (specs/ag-ui-agents.md)");

  // Even a stored binding asking for one is refused with a clear message, not silently honoured.
  const stored = await resolveExternalAgentForApp({
    resume: true,
    sessionId: "task-1" as never,
    sessionStore: {
      sessionEntries: async () => [
        {
          id: "task-1:external_agent",
          sessionID: "task-1",
          type: "external_agent",
          time: { created: 0, updated: 0 },
          data: { version: 1, agentId: "graph", title: "Graph Agent", useWorktree: true, aguiThreadId: "thr_stored" },
        } as SessionEntryInfo,
      ],
    } as never,
    workspacePath: "/tmp/fictional-agui-workspace",
    env,
    clientVersion: "test",
  });
  assert.ok(stored);
  t.after(() => stored.close());
  assert.equal(portKind(stored), "AguiExternalAgent");
  assert.equal(stored.binding().aguiThreadId, "thr_stored", "the stored thread id resumes");
  await assert.rejects(stored.prepareWorkingDirectory(new AbortController().signal), /runs in its own directory/u);
});

test("a command entry still resolves to the ACP port", async (t) => {
  const env = await home(t);
  const port = await resolve(env, "fake", true);
  assert.ok(port);
  t.after(() => port.close());
  assert.equal(portKind(port), "AcpExternalAgent", "ACP entries are unaffected");
  assert.equal(port.binding().useWorktree, true, "the ACP worktree option is untouched");
});

test("an unknown agent id and a removed endpoint entry are refused by name", async (t) => {
  const env = await home(t);
  await assert.rejects(resolve(env, "ghost", false), /no agent named ghost/u);

  // A binding whose endpoint entry vanished from the file falls back to the ACP path, which
  // reports the missing configuration instead of making a request.
  const removed = await resolveExternalAgentForApp({
    resume: true,
    sessionId: "task-2" as never,
    sessionStore: {
      sessionEntries: async () => [
        {
          id: "task-2:external_agent",
          sessionID: "task-2",
          type: "external_agent",
          time: { created: 0, updated: 0 },
          data: { version: 1, agentId: "gone", title: "Gone", useWorktree: false },
        } as SessionEntryInfo,
      ],
    } as never,
    workspacePath: "/tmp/fictional-agui-workspace",
    env,
    clientVersion: "test",
  });
  assert.ok(removed);
  t.after(() => removed.close());
  assert.equal(portKind(removed), "AcpExternalAgent", "the removed entry falls back to the ACP path");
});

test("a non-loopback endpoint in the file is never resolved into a port", async (t) => {
  const env = await home(t);
  await writeFile(
    join(env.HOME, ".orvlet", "cli", "external-agents.json"),
    JSON.stringify({ version: 1, agents: [{ id: "remote", title: "Remote", aguiUrl: "https://agent.example.com/agui" }] }),
  );
  // The entry is skipped by the schema at load, so it is an unknown agent at resolution time.
  await assert.rejects(resolve(env, "remote", false), /no agent named remote/u);
});
