// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-dot-profile.test.ts
// specs/dots.md: the runtime reads ~/.orvlet/cli/dot.json (under the runtime's HOME) when it creates
// a session with a dot profile, keeps the snapshot for resume, and refuses a missing, invalid, off
// or paused dot without keeping a session profile.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { DotSettings } from "@orvlet/shared/dots";
import {
  establishSessionAgentProfile,
  readSessionAgentProfile,
  resolveDotSettingsPath,
} from "../src/orvlet-protocol/session-agent-profile.ts";
import { resolveAppRuntimeConfig } from "../src/app/runtime-config.ts";

function dot(overrides: Partial<DotSettings> = {}): DotSettings {
  return {
    version: 1,
    enabled: true,
    name: "Juniper",
    about: "",
    goals: [{ id: "g1", text: "Keep the changelog current" }],
    preferences: [],
    paused: false,
    research: { enabled: true, intervalHours: 24, allowWeb: false },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

async function withHome(run: (paths: { home: string; cli: string; dotFile: string }) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-dot-home-"));
  const paths = { home, cli: join(home, "cli-storage"), dotFile: resolveDotSettingsPath({ HOME: home }) };
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  try {
    await run(paths);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const create = (paths: { cli: string; dotFile: string }, sessionId: string, requestedId: string, resume = false) =>
  establishSessionAgentProfile({
    cliStorageRoot: paths.cli,
    storageRoot: paths.cli,
    sessionId,
    requestedId,
    resume,
    workingDirectory: paths.cli,
    profiles: [],
    dotSettingsPath: paths.dotFile,
  });

test("the dot file is found under the runtime's HOME", async () => {
  await withHome(async ({ home, dotFile }) => {
    assert.equal(dotFile, join(home, ".orvlet", "cli", "dot.json"));
  });
});

test("a research session reads the file, keeps a read-only snapshot and resumes from it", async () => {
  await withHome(async (paths) => {
    await writeFile(paths.dotFile, JSON.stringify(dot()));
    const created = await create(paths, "s-research", "dot-research");
    assert.ok(created);
    assert.equal(created.readOnly, true);
    assert.deepEqual(created.mcpServers, []);
    // The real runtime configuration the session starts with (not a parallel helper).
    const runtime = resolveAppRuntimeConfig({
      cliStorageRoot: paths.cli,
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
        mainAgentProfile: created,
        runtimeConfig: { workingDirectory: paths.cli },
      } as never,
      subagentOutputRootDir: join(paths.cli, "agents-out"),
      workingDirectory: paths.cli,
    }).runtimeConfig;
    assert.equal(runtime.agentProfile?.readOnly, true);
    assert.deepEqual(runtime.agentProfile?.mcpServers, []);
    assert.deepEqual(runtime.agentProfile?.hiddenBuiltInMcpServers, ["node_repl", "apple_data"]);
    assert.equal(runtime.agentProfile?.extensionTools, false);
    assert.ok(runtime.toolDisallowlist?.includes("Edit"));
    assert.ok(runtime.toolDisallowlist?.includes("SendMessage"));
    assert.ok(runtime.toolDisallowlist?.includes("SearchSessions"));
    // Turning the dot off later never loosens the running task: resume applies the snapshot.
    await writeFile(paths.dotFile, JSON.stringify(dot({ enabled: false })));
    const resumed = await create(paths, "s-research", "dot-research", true);
    assert.deepEqual(resumed, created);
    assert.deepEqual(await readSessionAgentProfile(paths.cli, "s-research"), created);
  });
});

test("the dot profile carries the goals from the file", async () => {
  await withHome(async (paths) => {
    await writeFile(paths.dotFile, JSON.stringify(dot()));
    const created = await create(paths, "s-dot", "dot");
    assert.equal(created?.name, "Juniper");
    assert.match(created?.instructions ?? "", /Keep the changelog current/);
    assert.equal(created?.readOnly, false);
  });
});

test("a missing, invalid, switched-off or paused dot refuses creation and keeps no snapshot", async () => {
  await withHome(async (paths) => {
    await assert.rejects(create(paths, "s1", "dot"), /Your bot is not set up/);
    await writeFile(paths.dotFile, "{ not json");
    await assert.rejects(create(paths, "s2", "dot-research"), /could not be read/);
    await writeFile(paths.dotFile, JSON.stringify({ ...dot(), research: { enabled: true } }));
    await assert.rejects(create(paths, "s3", "dot-research"), /could not be read/);
    await writeFile(paths.dotFile, JSON.stringify(dot({ enabled: false })));
    await assert.rejects(create(paths, "s4", "dot"), /turned off/);
    await writeFile(paths.dotFile, JSON.stringify(dot({ paused: true })));
    await assert.rejects(create(paths, "s5", "dot-research"), /paused/);
    for (const id of ["s1", "s2", "s3", "s4", "s5"]) {
      assert.equal(await readSessionAgentProfile(paths.cli, id), null, id);
    }
  });
});
