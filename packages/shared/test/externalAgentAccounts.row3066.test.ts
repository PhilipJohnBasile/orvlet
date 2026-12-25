// Rows 3066 and 3067: instance accounts, thread homes, shadow homes (specs/multi-ai-chat.md).
import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accountConflicts, canSwitchAgent, compatibleSwitchTargets } from "../src/external-agent-accounts.ts";
import { agentAccountIdentity, prepareShadowHome } from "../src/external-agent-accounts-node.ts";
import { buildExternalAgentCatalog, buildExternalAgentEnv, parseExternalAgentsConfig } from "../src/external-agents.ts";
import { listExternalAgents } from "../src/external-agents-node.ts";

const claude = (id: string, environment: Record<string, string>) => ({ id, title: id, instanceOf: "claude-code", environment });
const codex = (id: string, environment: Record<string, string>, sharedHome?: string) => ({
  id, title: id, instanceOf: "codex", environment, ...(sharedHome ? { sharedHome } : {}),
});

test("an empty CLAUDE_CONFIG_DIR is the default account and sets no variable or HOME", () => {
  const { agents, skipped } = parseExternalAgentsConfig({ version: 1, agents: [claude("claude-x", { CLAUDE_CONFIG_DIR: "" })] });
  assert.equal(agents.length, 0);
  assert.match(skipped[0]!.message, /same account as the default instance/);
  const env = buildExternalAgentEnv({ HOME: "/home/u", PATH: "/bin", CLAUDE_CONFIG_DIR: "/ambient" }, [], { CLAUDE_CONFIG_DIR: "" });
  assert.equal("CLAUDE_CONFIG_DIR" in env, false);
  const custom = buildExternalAgentEnv({ HOME: "/home/u", PATH: "/bin" }, [], { CLAUDE_CONFIG_DIR: "~/.claude-work" });
  assert.equal(custom.HOME, "/home/u");
  assert.equal(custom.CLAUDE_CONFIG_DIR, "/home/u/.claude-work");
});

test("a task moves only between Claude instances with the same config folder", () => {
  const { agents } = parseExternalAgentsConfig({
    version: 1,
    agents: [claude("claude-work", { CLAUDE_CONFIG_DIR: "~/.cw" }), claude("claude-home", { CLAUDE_CONFIG_DIR: "~/.ch" })],
  });
  const catalog = buildExternalAgentCatalog(agents);
  const by = (id: string) => catalog.find((entry) => entry.id === id)!;
  // The same folder written two ways is two instances that would share an account, so one is refused.
  assert.equal(canSwitchAgent(by("claude-work"), by("claude-home"), "/h").ok, false);
  assert.equal(canSwitchAgent(by("claude-work"), { ...by("claude-home"), id: "claude-work" }, "/h").ok, false);
  assert.equal(canSwitchAgent(by("claude-work"), by("codex"), "/h").ok, true);
  assert.equal(canSwitchAgent(by("claude-code"), by("claude-work"), "/h").ok, false);
  assert.deepEqual(compatibleSwitchTargets(catalog, "claude-work", "/h").map((entry) => entry.id).filter((id) => id.startsWith("claude")), ["claude-work"]);
});

test("a config folder written with a trailing slash is the same account", () => {
  const { agents, skipped } = parseExternalAgentsConfig({ version: 1, agents: [claude("a", { CLAUDE_CONFIG_DIR: "~/.x" }), claude("b", { CLAUDE_CONFIG_DIR: "~/.x/" })] });
  assert.equal(agents.length, 1);
  assert.match(skipped[0]!.message, /same account as another instance/);
});

test("codex instances sharing one home are compatible; a separate home is not", () => {
  const { agents, skipped } = parseExternalAgentsConfig({
    version: 1,
    agents: [
      codex("codex-personal", { CODEX_HOME: "~/.codex-shadow" }, "~/.codex"),
      codex("codex-isolated", { CODEX_HOME: "~/.codex-iso" }),
      codex("codex-bad", { CODEX_HOME: "~/.codex" }, "~/.codex"),
    ],
  });
  assert.equal(skipped.length, 1);
  assert.match(skipped[0]!.message, /shadow home other than the shared home/);
  const catalog = buildExternalAgentCatalog(agents);
  const by = (id: string) => catalog.find((entry) => entry.id === id)!;
  assert.equal(canSwitchAgent(by("codex"), by("codex-personal"), "/h").ok, true);
  assert.equal(canSwitchAgent(by("codex"), by("codex-isolated"), "/h").ok, false);
});

test("a shadow home links the shared home, never copies it, and keeps its own auth.json", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-shadow-"));
  const shared = join(root, "shared");
  const shadow = join(root, "shadow");
  await mkdir(shared);
  await writeFile(join(shared, "config.toml"), "model = \"x\"\n");
  await writeFile(join(shared, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-work" }));
  const result = await prepareShadowHome(shared, shadow, root);
  assert.deepEqual(result.linked.sort(), ["archived_sessions", "config.toml", "sessions"]);
  assert.equal(result.hasLogin, false);
  assert.equal(await readlink(join(shadow, "config.toml")), join(shared, "config.toml"));
  assert.equal((await lstat(join(shadow, "sessions"))).isSymbolicLink(), true);
  await assert.rejects(lstat(join(shadow, "auth.json")));
  await writeFile(join(shadow, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-personal" }));
  const again = await prepareShadowHome(shared, shadow, root);
  assert.equal(again.hasLogin, true);
  assert.equal(await readFile(join(shared, "auth.json"), "utf8"), JSON.stringify({ OPENAI_API_KEY: "sk-work" }));
  await assert.rejects(prepareShadowHome(shared, shared, root), /different folder/);
});

test("two instances signed in to one account are reported as a conflict", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-ident-"));
  for (const name of ["a", "b", "c"]) await mkdir(join(root, name));
  await writeFile(join(root, "a", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-1" } }));
  await writeFile(join(root, "b", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-1" } }));
  await writeFile(join(root, "c", "auth.json"), JSON.stringify({ tokens: { account_id: "acct-2" } }));
  const entry = (id: string, dir: string) => ({ id, integration: "codex", accountEnv: ["CODEX_HOME"], environment: { CODEX_HOME: join(root, dir) } });
  const identities = await Promise.all(["a", "b", "c"].map(async (n) => ({ id: `i-${n}`, integration: "codex", identity: await agentAccountIdentity(entry(`i-${n}`, n), root) })));
  const conflicts = accountConflicts(identities);
  assert.deepEqual([...conflicts.keys()].sort(), ["i-a", "i-b"]);
  assert.match(conflicts.get("i-b")!, /same account as i-a/);
});

test("unsafe shared homes are skipped without touching the login or starting setup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-shadow-alias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = join(root, "shared");
  const alias = join(root, "alias");
  const shadow = join(root, "shadow");
  const config = join(root, ".orvlet", "cli", "external-agents.json");
  await mkdir(join(root, ".orvlet", "cli"), { recursive: true });
  await mkdir(shared);
  await symlink(shared, alias);
  await writeFile(join(shared, "auth.json"), '{"tokens":{"account_id":"synthetic"}}');
  await writeFile(config, JSON.stringify({ version: 1, agents: [
    { id: "broken" },
    codex("alias", { CODEX_HOME: "~/alias" }, "~/shared"),
    codex("nested", { CODEX_HOME: "~/alias/child" }, "~/shared"),
    codex("valid", { CODEX_HOME: "~/shadow" }, "~/shared"),
    claude("relative", { CLAUDE_CONFIG_DIR: "relative" }),
    codex("parent", { CODEX_HOME: "~/shared/../shadow" }),
  ] }));
  const list = await listExternalAgents({ HOME: root, PATH: root });
  assert.deepEqual(list.agents.filter((entry) => entry.integration === "codex").map((entry) => entry.id), ["valid"]);
  assert.deepEqual(list.configSkipped?.map((entry) => entry.index), [0, 1, 2, 4, 5]);
  await assert.rejects(prepareShadowHome(shared, alias, root), /different folder/u);
  await assert.rejects(prepareShadowHome(shared, join(alias, "child"), root));
  await assert.rejects(prepareShadowHome("relative", shadow, root), /absolute/u);
  for (const path of [join(shared, "sessions"), join(shared, "child"), shadow]) {
    await assert.rejects(lstat(path), { code: "ENOENT" });
  }
  await mkdir(shadow);
  const login = join(shadow, "auth.json");
  await symlink(join(shared, "auth.json"), login);
  await assert.rejects(prepareShadowHome(shared, shadow, root));
  assert.equal(await readlink(login), join(shared, "auth.json"));
  await rm(login);
  await link(join(shared, "auth.json"), login);
  await assert.rejects(prepareShadowHome(shared, shadow, root));
  assert.equal(await readFile(login, "utf8"), '{"tokens":{"account_id":"synthetic"}}');
  await assert.rejects(lstat(join(shared, "sessions")), { code: "ENOENT" });
});

test("an instance has only one home selector, while unrelated environment settings remain available", () => {
  const { agents, skipped } = parseExternalAgentsConfig({
    version: 1,
    agents: [
      { ...codex("override", { CODEX_HOME: "~/one" }), envValues: { CODEX_HOME: "~/other" } },
      { ...claude("secret", { CLAUDE_CONFIG_DIR: "~/two" }), sensitiveEnv: ["CLAUDE_CONFIG_DIR"] },
      claude("moved", { CLAUDE_CONFIG_DIR: "~/three", HOME: "/other" }),
      { ...codex("valid", { CODEX_HOME: "~/one" }), envValues: { LANG: "en_US.UTF-8" } },
    ],
  });
  assert.deepEqual(agents.map((agent) => agent.id), ["valid"]);
  assert.equal(agents[0]?.envValues?.LANG, "en_US.UTF-8");
  assert.deepEqual(skipped.map((item) => item.index), [0, 1, 2]);
});
