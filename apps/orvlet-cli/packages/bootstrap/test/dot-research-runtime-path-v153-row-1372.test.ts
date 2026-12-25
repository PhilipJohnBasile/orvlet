// Row 1372 regression: the runtime config must apply the profile resolved from the Dot file.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DotSettings } from "@orvlet/shared/dots";
import { resolveAppRuntimeConfig } from "../src/app/runtime-config.ts";
import {
  establishSessionAgentProfile,
  resolveDotSettingsPath,
} from "../src/orvlet-protocol/session-agent-profile.ts";

test("dot-research reaches the production runtime config as a read-only snapshot", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-dot-runtime-v153-"));
  const cli = join(home, "cli-storage");
  const dotFile = resolveDotSettingsPath({ HOME: home });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const settings: DotSettings = {
    version: 1,
    enabled: true,
    name: "Juniper",
    about: "",
    goals: [{ id: "goal1", text: "Keep the changelog current" }],
    preferences: [],
    paused: false,
    research: { enabled: true, intervalHours: 24, allowWeb: false },
    createdAt: 1,
    updatedAt: 1,
  };

  try {
    await writeFile(dotFile, JSON.stringify(settings));
    const snapshot = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: cli,
      sessionId: "s-dot-research",
      requestedId: "dot-research",
      resume: false,
      workingDirectory: cli,
      profiles: [],
      dotSettingsPath: dotFile,
    });
    assert.ok(snapshot);

    const runtime = resolveAppRuntimeConfig({
      cliStorageRoot: cli,
      configResult: {
        config: {
          permission: { mode: "build" },
          skills: {},
          toolConcurrency: {},
          modelAnomalyGuard: {},
          mcp: { servers: {} },
          features: { mcp: false, subagent: false, memory: false },
          hooks: { enabled: false, events: {}, maxOutputBytes: 1, timeoutMs: 1 },
          memory: { use: false },
        },
        sources: { user: {} },
      } as never,
      options: {
        providerRegistry: {} as never,
        resume: true,
        mainAgentProfile: snapshot,
        runtimeConfig: { workingDirectory: cli },
      } as never,
      subagentOutputRootDir: join(cli, "agents-out"),
      workingDirectory: cli,
    }).runtimeConfig;

    assert.equal(runtime.agentProfile?.id, "dot-research");
    assert.equal(runtime.agentProfile?.readOnly, true);
    assert.deepEqual(runtime.agentProfile?.mcpServers, []);
    assert.deepEqual(runtime.agentProfile?.hiddenBuiltInMcpServers, ["node_repl", "apple_data"]);
    assert.equal(runtime.agentProfile?.extensionTools, false);
    assert.ok(runtime.toolDisallowlist?.includes("Edit"));
    assert.ok(runtime.toolDisallowlist?.includes("SendMessage"));
    assert.ok(runtime.toolDisallowlist?.includes("SearchSessions"));
    // Bounded by the runtime (specs/dots.md, "Bounded runs").
    assert.equal(runtime.agentProfile?.maxToolSteps, 30);

    // After a restart the session resumes from its stored snapshot: a later, looser edit of the
    // bot (web allowed) neither widens the tools nor drops the bound or the read-only gate.
    await writeFile(dotFile, JSON.stringify({ ...settings, research: { ...settings.research, allowWeb: true } }));
    const resumed = await establishSessionAgentProfile({
      cliStorageRoot: cli,
      storageRoot: cli,
      sessionId: "s-dot-research",
      requestedId: undefined,
      resume: true,
      workingDirectory: cli,
      profiles: [],
      dotSettingsPath: dotFile,
    });
    assert.deepEqual(resumed, snapshot);
    assert.equal(resumed?.maxToolSteps, 30);
    assert.equal(resumed?.readOnly, true);
    assert.ok(resumed?.toolDisallowlist.includes("WebSearch"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
