// Resolve only. No agent, provider, network or account is needed for binding validation.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveExternalAgentForApp } from "../src/app/external-agent-binding.ts";

test("an active stored binding cannot silently resume after its instance is redirected", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-stored-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const policy = join(home, "managed-requirements.json");
  await writeFile(join(home, "codex-acp"), '#!/bin/sh\necho started > "$HOME/started"\nexit 1\n', { mode: 0o700 });
  const configure = (account: string) => writeFile(join(home, ".orvlet", "cli", "external-agents.json"), JSON.stringify({
    version: 1, agents: [{ id: "work", title: "Work", instanceOf: "codex", environment: { CODEX_HOME: account } }],
  }));
  const restore = (accountHome?: string) => resolveExternalAgentForApp({
    resume: true,
    sessionId: "saved" as never,
    sessionStore: {
      sessionEntries: async () => [{
        time: { updated: 1 },
        data: { version: 1, agentId: "work", title: "Work", integration: "codex", accountHome, useWorktree: false },
      }],
    } as never,
    workspacePath: home,
    env: { HOME: home, PATH: home, ORVLET_MANAGED_REQUIREMENTS_FILE: policy },
    clientVersion: "test",
  });
  const recorded = join(home, "work");
  await configure("~/personal");
  await assert.rejects(restore(recorded), /configuration folder/u);
  await configure("~/work/");
  const active = await restore(recorded);
  assert.ok(active?.discoverSessionOptions);
  t.after(() => active.close());
  await configure("~/personal");
  await assert.rejects(active.discoverSessionOptions(), /configuration folder/u);
  await configure("~/work/");
  await writeFile(policy, JSON.stringify({ version: 1, agentPins: { work: { env: { CODEX_HOME: join(home, "personal") } } } }));
  await assert.rejects(active.discoverSessionOptions(), /launch environment conflicts/u);
  await assert.rejects(lstat(join(home, "started")), { code: "ENOENT" });
  await rm(policy);
  for (const saved of [recorded, undefined]) {
    const port = await restore(saved);
    assert.equal(port?.agentId, "work");
    await port?.close();
  }
});
