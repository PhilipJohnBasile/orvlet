// Run with: pnpm exec tsx --test packages/services/test/externalAgents.test.ts
// External agents (specs/external-agents.md): catalog, PATH detection without running anything,
// the custom-entry file, the agent environment, and the Host service.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import test from "node:test";
import {
  BUILT_IN_EXTERNAL_AGENTS,
  EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS,
  EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS,
  buildExternalAgentEnv,
  displayCommandLine,
  parseExternalAgentsConfig,
  parseHarnessBundle,
} from "@orvlet/shared/external-agents";
import {
  findExecutableOnPath,
  listExternalAgents,
  resolveExternalAgentsConfigPath,
} from "@orvlet/shared/external-agents-node";
import { createExternalAgentService } from "../src/external-agents/externalAgentService.js";

async function tempHome(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-external-agents-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  return { home, bin, env: { HOME: home, PATH: bin } };
}

async function executable(path: string, body = "#!/bin/sh\nexit 0\n") {
  await writeFile(path, body);
  await chmod(path, 0o755);
}

test("the built-in catalog names each agent's ACP command and an install hint", () => {
  const byId = new Map(BUILT_IN_EXTERNAL_AGENTS.map((agent) => [agent.id, agent]));
  assert.deepEqual(
    [...byId.keys()],
    ["claude-code", "codex", "gemini", "goose", "opencode", "antigravity", "cursor", "grok", "kiro", "fx", "muse", "pi", "orvlet-acp"],
  );
  assert.deepEqual(byId.get("gemini")?.candidates, [{ command: "gemini", args: ["--experimental-acp"] }]);
  assert.deepEqual(byId.get("goose")?.candidates, [{ command: "goose", args: ["acp"] }]);
  assert.deepEqual(byId.get("claude-code")?.candidates.map((candidate) => candidate.command), [
    "claude-agent-acp",
    "claude-code-acp",
    "claude",
  ]);
  for (const agent of BUILT_IN_EXTERNAL_AGENTS) assert.ok(agent.installHint.length > 0);
});

test("detection is a PATH lookup of executable files only", async (t) => {
  const { bin, env } = await tempHome(t);
  await executable(join(bin, "codex-acp"));
  await writeFile(join(bin, "opencode"), "not executable");
  assert.equal(await findExecutableOnPath("codex-acp", env), join(bin, "codex-acp"));
  assert.equal(await findExecutableOnPath("opencode", env), null, "a file without the execute bit is not an agent");
  assert.equal(await findExecutableOnPath("../codex-acp", env), null);
  // Relative PATH entries resolve against the current directory (possibly an untrusted project).
  const cwd = process.cwd();
  const relativeBin = relative(cwd, bin);
  assert.ok(!relativeBin.startsWith("/"));
  assert.equal(
    await findExecutableOnPath("codex-acp", { ...env, PATH: [".", relativeBin, ""].join(delimiter) }),
    null,
    "relative and empty PATH entries are ignored",
  );
  assert.equal(
    await findExecutableOnPath("codex-acp", { ...env, PATH: [relativeBin, bin].join(delimiter) }),
    join(bin, "codex-acp"),
    "absolute entries still resolve",
  );
  const listed = await listExternalAgents(env);
  const codex = listed.agents.find((agent) => agent.id === "codex");
  assert.equal(codex?.installed, true);
  assert.equal(codex?.commandLine, join(bin, "codex-acp"));
  const claude = listed.agents.find((agent) => agent.id === "claude-code");
  assert.equal(claude?.installed, false);
  assert.match(claude?.installHint ?? "", /npm install -g/u);
});

test("custom entries: reserved and duplicate ids are skipped with a reason", () => {
  const parsed = parseExternalAgentsConfig({
    version: 1,
    agents: [
      { id: "mine", title: "Mine", command: "/bin/true" },
      { id: "mine", title: "Again", command: "/bin/true" },
      { id: "codex", title: "Shadow", command: "/bin/true" },
      { id: "Bad Id", title: "Bad", command: "/bin/true" },
      { id: "env", title: "Env", command: "x", env: ["NOT-A-NAME"] },
    ],
  });
  assert.deepEqual(parsed.agents.map((agent) => agent.id), ["mine"]);
  assert.equal(parsed.skipped.length, 4);
  assert.throws(() => parseExternalAgentsConfig({ version: 2, agents: [] }));
});

test("an invalid custom file is reported, contributes nothing and is never rewritten", async (t) => {
  const { home, env } = await tempHome(t);
  const path = resolveExternalAgentsConfigPath(env);
  assert.equal(path, join(home, ".orvlet", "cli", "external-agents.json"));
  await writeFile(path, "{ not json");
  const listed = await listExternalAgents(env);
  assert.match(listed.configError ?? "", /not a valid external agents file/u);
  assert.equal(listed.agents.filter((agent) => agent.source === "custom").length, 0);
  const service = createExternalAgentService({ env });
  await assert.rejects(
    service.saveCustomAgent({ entry: { id: "mine", title: "Mine", command: "/bin/true" } }),
    /not valid JSON/u,
  );
  assert.equal(await readFile(path, "utf8"), "{ not json");
});

test("the Host service adds, edits and removes custom entries, keeping unknown fields, mode 0600", async (t) => {
  const { bin, env } = await tempHome(t);
  await executable(join(bin, "my-agent"));
  const path = resolveExternalAgentsConfigPath(env);
  await writeFile(
    path,
    JSON.stringify({ version: 1, note: "keep me", agents: [{ id: "old", title: "Old", command: "x", color: "blue" }] }),
  );
  const service = createExternalAgentService({ env });
  let listed = await service.saveCustomAgent({
    entry: { id: "mine", title: "Mine", command: "my-agent", args: ["--acp"], env: ["MY_TOKEN"] },
  });
  assert.equal(listed.agents.find((agent) => agent.id === "mine")?.installed, true);
  assert.equal(listed.agents.find((agent) => agent.id === "mine")?.commandLine, `${join(bin, "my-agent")} --acp`);
  listed = await service.saveCustomAgent({ entry: { id: "old2", title: "Old renamed", command: "x" }, previousId: "old" });
  const raw = JSON.parse(await readFile(path, "utf8"));
  assert.equal(raw.note, "keep me");
  assert.equal(raw.agents[0].id, "old2");
  assert.equal(raw.agents[0].color, "blue", "unknown fields of an entry are kept");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await assert.rejects(
    service.saveCustomAgent({ entry: { id: "mine", title: "Clash", command: "x" }, previousId: "old2" }),
    /already exists/u,
  );
  await assert.rejects(service.saveCustomAgent({ entry: { id: "codex", title: "Shadow", command: "x" } }), /built-in agent/u);
  listed = await service.removeCustomAgent({ id: "mine" });
  assert.equal(listed.agents.some((agent) => agent.id === "mine"), false);
});

test("row 3108: turning a built-in agent off persists, lists it turned off, and keeps everything else", async (t) => {
  const { bin, env } = await tempHome(t);
  await executable(join(bin, "agy"));
  const path = resolveExternalAgentsConfigPath(env);
  await writeFile(path, JSON.stringify({ version: 1, note: "keep me", agents: [{ id: "mine", title: "Mine", command: "x" }] }));
  const service = createExternalAgentService({ env });
  let listed = await service.saveBuiltInDisabled({ id: "antigravity", disabled: true });
  const off = listed.agents.find((agent) => agent.id === "antigravity");
  assert.equal(off?.disabled, true);
  assert.equal(off?.installed, false);
  assert.equal(off?.blockedReason, "Turned off in Settings.");
  const raw = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(raw.disabledBuiltIns, ["antigravity"]);
  assert.equal(raw.note, "keep me", "unknown top-level fields stay");
  assert.equal(raw.agents[0].id, "mine", "custom entries stay");
  await assert.rejects(service.saveBuiltInDisabled({ id: "mine", disabled: true }), /no built-in agent/u);
  await assert.rejects(service.saveBuiltInDisabled({ id: "no-such", disabled: true }), /no built-in agent/u);
  listed = await service.saveBuiltInDisabled({ id: "antigravity", disabled: false });
  assert.equal(listed.agents.find((agent) => agent.id === "antigravity")?.disabled, undefined);
  assert.equal(listed.agents.find((agent) => agent.id === "antigravity")?.installed, true, "turning it back on detects agy again");
});

test("Claude compaction preferences enforce threshold bounds and persist per agent", async (t) => {
  const { bin, env } = await tempHome(t);
  await executable(join(bin, "claude"));
  const path = resolveExternalAgentsConfigPath(env);
  await writeFile(path, JSON.stringify({ version: 1, note: "preserve", agents: [] }));
  const service = createExternalAgentService({ env });

  await assert.rejects(
    service.saveCompactionSettings({
      id: "claude-code",
      settings: { autoCompactAfter: EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS - 1 },
    }),
  );
  await assert.rejects(
    service.saveCompactionSettings({
      id: "claude-code",
      settings: { autoCompactAfter: EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS + 1 },
    }),
  );
  await assert.rejects(
    service.saveCompactionSettings({
      id: "claude-code",
      settings: { autoCompactAfter: 500_000.5 },
    }),
  );
  await assert.rejects(
    service.saveCompactionSettings({
      id: "codex",
      settings: { idleCompactionMode: "never" },
    }),
    /Claude's supported streaming protocol/u,
  );

  const settings = {
    autoCompactAfter: EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS,
    idleCompactionMode: "before-cache-expires" as const,
  };
  const listed = await service.saveCompactionSettings({ id: "claude-code", settings });
  assert.deepEqual(listed.agents.find((agent) => agent.id === "claude-code")?.compactionSettings, settings);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.note, "preserve");
  assert.deepEqual(saved.compactionSettings["claude-code"], settings);
  const maximumSettings = {
    autoCompactAfter: EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS,
    idleCompactionMode: "never" as const,
  };
  const maximum = await service.saveCompactionSettings({ id: "claude-code", settings: maximumSettings });
  assert.deepEqual(maximum.agents.find((agent) => agent.id === "claude-code")?.compactionSettings, maximumSettings);
});

test("the agent environment keeps login, locale and proxy variables and the named ones only", () => {
  const env = buildExternalAgentEnv(
    {
      PATH: "/usr/bin",
      HOME: "/home/me",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      HTTPS_PROXY: "http://proxy:3128",
      OPENAI_API_KEY: "secret",
      ORVLET_STORAGE_DIR: "/x",
      MY_TOKEN: "value",
      ORVLET_PROVIDER_KEY: "never",
    },
    ["MY_TOKEN", "ORVLET_PROVIDER_KEY"],
  );
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "HTTPS_PROXY", "LANG", "LC_ALL", "MY_TOKEN", "PATH"]);
});

test("command lines are displayed, never run through a shell", () => {
  assert.equal(displayCommandLine("/usr/bin/gemini", ["--experimental-acp"]), "/usr/bin/gemini --experimental-acp");
  assert.equal(displayCommandLine("agent", ["a b", "$(x)"]), 'agent "a b" "$(x)"');
});

test("an AG-UI endpoint entry saves, lists and edits through the loopback rule", async (t) => {
  const { env } = await tempHome(t);
  const service = createExternalAgentService({ env });
  let listed = await service.saveCustomAgent({
    entry: { id: "graph", title: "Graph Agent", aguiUrl: "http://127.0.0.1:8123/agui" },
  });
  const saved = listed.agents.find((agent) => agent.id === "graph");
  assert.equal(saved?.installed, true, "an endpoint entry is always choosable; listing never probes it");
  assert.equal(saved?.endpoint, "http://127.0.0.1:8123/agui");
  assert.equal(saved?.command, undefined, "an endpoint entry has no command");
  assert.equal(saved?.commandLine, "http://127.0.0.1:8123/agui");

  // Both fields at once is refused, and so is anything off this computer.
  await assert.rejects(
    service.saveCustomAgent({ entry: { id: "both", title: "Both", command: "x", aguiUrl: "http://127.0.0.1:1" } }),
    /not both/u,
  );
  await assert.rejects(
    service.saveCustomAgent({ entry: { id: "far", title: "Far", aguiUrl: "http://192.168.1.5:8123" } }),
    /not a loopback address/u,
  );
  await assert.rejects(
    service.saveCustomAgent({ entry: { id: "name", title: "Name", aguiUrl: "http://agent.example.com/agui" } }),
    /not a loopback address/u,
  );
  await assert.rejects(
    service.saveCustomAgent({ entry: { id: "scheme", title: "Scheme", aguiUrl: "file:///tmp/x" } }),
    /scheme/u,
  );

  // Editing to a command replaces the endpoint, and back.
  listed = await service.saveCustomAgent({
    entry: { id: "graph", title: "Graph Agent", command: "/bin/true" },
    previousId: "graph",
  });
  const asCommand = listed.agents.find((agent) => agent.id === "graph");
  assert.equal(asCommand?.command, "/bin/true");
  assert.equal(asCommand?.endpoint, undefined, "the endpoint field is cleared when it becomes a command");

  // A hand-edited file with a remote endpoint is skipped and reported, never rewritten.
  const path = resolveExternalAgentsConfigPath(env);
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      agents: [
        { id: "remote", title: "Remote", aguiUrl: "https://agent.example.com/agui" },
        { id: "local", title: "Local", aguiUrl: "http://localhost:9000/run" },
      ],
    }),
  );
  const read = await listExternalAgents(env);
  assert.equal(read.agents.some((agent) => agent.id === "remote"), false, "the remote entry never loads");
  assert.match(read.agents.find((agent) => agent.id === "local")?.commandLine ?? "", /localhost:9000/u);
  assert.ok(
    (read.configSkipped ?? []).some((entry) => /loopback/u.test(entry.message)),
    `expected a loopback skip message, got ${JSON.stringify(read.configSkipped)}`,
  );
  assert.equal(await readFile(path, "utf8").then(JSON.parse).then((raw) => raw.agents.length), 2, "the file is never rewritten");
});

test("harness bundle: valid entries import, invalid entries are skipped with a reason", () => {
  const parsed = parseHarnessBundle({
    format: "orvlet-harness-bundle",
    version: 1,
    description: "Review harnesses",
    agents: [
      { id: "review-harness", title: "Review harness", command: "/usr/local/bin/review-harness", args: ["--acp"], env: [] },
      { id: "claude-code", title: "Cannot replace a built-in", command: "/bin/true" },
      { id: "bad id", title: "Bad id", command: "/bin/true" },
      { id: "review-harness", title: "Duplicate", command: "/bin/true" },
    ],
  });
  assert.equal(parsed.description, "Review harnesses");
  assert.deepEqual(parsed.agents.map((agent) => agent.id), ["review-harness"]);
  assert.equal(parsed.skipped.length, 3);
  assert.match(parsed.skipped[0]?.message ?? "", /built-in/u);
  assert.throws(
    () => parseHarnessBundle({ format: "something-else", version: 1, agents: [] }),
    /harness-bundle|Invalid|expected/u,
  );
});

test("version and update run only on the user's request, and update only the exact confirmed command", async (t) => {
  const { bin, env } = await tempHome(t);
  const marker = join(bin, "ran.log");
  await executable(join(bin, "grok"), `#!/bin/sh\necho "$@" >> "${marker}"\nif [ "$1" = "--version" ]; then echo "grok 9.9.9 (test)"; exit 0; fi\nif [ "$1" = "update" ]; then echo "updating"; exit 0; fi\nexit 1\n`);
  const service = createExternalAgentService({ env });
  const list = await service.listAgents();
  const grok = list.agents.find((agent) => agent.id === "grok");
  assert.equal(grok?.installed, true);
  assert.equal(grok?.updateCommand, `${join(bin, "grok")} update`, "the exact command is shown before it runs");
  await assert.rejects(readFile(marker, "utf8"), "listing agents runs nothing: no automatic version check");
  assert.deepEqual(await service.getAgentVersion({ id: "grok" }), { version: "grok 9.9.9 (test)" });
  await assert.rejects(service.updateAgent({ id: "grok", confirmedCommand: "grok update" }), /Confirm the exact update command/u);
  assert.equal((await readFile(marker, "utf8")).trim(), "--version", "an unconfirmed update did not run");
  const done = await service.updateAgent({ id: "grok", confirmedCommand: grok!.updateCommand! });
  assert.deepEqual(done, { ok: true, output: "updating" });
  // A failing update shows the command's own output.
  await executable(join(bin, "grok"), `#!/bin/sh\necho "disk full" >&2\nexit 2\n`);
  const failed = await service.updateAgent({ id: "grok", confirmedCommand: grok!.updateCommand! });
  assert.equal(failed.ok, false);
  assert.match(failed.output, /disk full/u);
  await assert.rejects(service.updateAgent({ id: "orvlet-acp", confirmedCommand: "x" }), /not installed/u);
});

test("the per-agent MCP tool selection is saved beside the agent entries and off by default", async (t) => {
  const { env, home } = await tempHome(t);
  const service = createExternalAgentService({ env });
  assert.deepEqual(await service.getMcpTools(), { tools: {} });

  const saved = await service.saveMcpTools({ id: "claude-code", tools: ["list_workspaces", "get_task"] });
  assert.deepEqual(saved.tools, { "claude-code": ["list_workspaces", "get_task"] });
  const raw = JSON.parse(await readFile(join(home, ".orvlet", "cli", "external-agents.json"), "utf8"));
  assert.deepEqual(raw.mcpTools, { "claude-code": ["list_workspaces", "get_task"] });
  assert.deepEqual(raw.agents, []);

  await assert.rejects(
    service.saveMcpTools({ id: "claude-code", tools: ["not-a-tool"] }),
    /Unknown Orvlet MCP tool/u,
  );
  await assert.rejects(service.saveMcpTools({ id: "Bad Id!", tools: ["get_task"] }), /There is no agent named/u);

  const off = await service.saveMcpTools({ id: "claude-code", tools: [] });
  assert.deepEqual(off.tools, {});
  const cleared = JSON.parse(await readFile(join(home, ".orvlet", "cli", "external-agents.json"), "utf8"));
  assert.deepEqual(cleared.mcpTools, {});
});

test("an unreadable MCP selection file never yields tools and is never overwritten silently", async (t) => {
  const { env, home } = await tempHome(t);
  await writeFile(join(home, ".orvlet", "cli", "external-agents.json"), "{not json", "utf8");
  const service = createExternalAgentService({ env });
  assert.deepEqual(await service.getMcpTools(), { tools: {} });
  await assert.rejects(
    service.saveMcpTools({ id: "claude-code", tools: ["get_task"] }),
    /not valid JSON|fix or remove/u,
  );
  assert.equal(await readFile(join(home, ".orvlet", "cli", "external-agents.json"), "utf8"), "{not json");
});

test("mode-aware approvals are an opt-in per-agent switch saved beside the agent entries (row 3098)", async (t) => {
  const { env, home } = await tempHome(t);
  const service = createExternalAgentService({ env });
  assert.deepEqual(await service.getModeApprovals(), { agents: {} });
  assert.deepEqual((await service.saveModeApproval({ id: "claude-code", enabled: true })).agents, { "claude-code": true });
  const raw = JSON.parse(await readFile(join(home, ".orvlet", "cli", "external-agents.json"), "utf8"));
  assert.deepEqual(raw.modeApprovals, { "claude-code": true });
  await assert.rejects(service.saveModeApproval({ id: "Bad Id!", enabled: true }), /There is no agent named/u);
  assert.deepEqual((await service.saveModeApproval({ id: "claude-code", enabled: false })).agents, {});
});
