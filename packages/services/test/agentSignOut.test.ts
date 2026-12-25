import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createExternalAgentService } from "../src/external-agents/externalAgentService.js";

test("Sign out runs only the exact confirmed command of the tool itself, with a stand-in tool on PATH", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-signout-"));
  const log = join(dir, "args.log");
  await writeFile(join(dir, "grok"), `#!/bin/sh\necho "$@" >> ${log}\nexit 0\n`);
  await chmod(join(dir, "grok"), 0o755);
  const service = createExternalAgentService({ env: { PATH: dir, HOME: dir } });
  const list = await service.listAgents();
  const grok = list.agents.find((agent) => agent.id === "grok");
  assert.ok(grok?.signOutCommand?.endsWith("grok logout"), `the card shows the exact command (${grok?.signOutCommand})`);
  await assert.rejects(service.signOutAgent({ id: "grok", confirmedCommand: "grok logout" }), /exact sign-out command/u, "a command the user did not see does not run");
  assert.equal(await readFile(log, "utf8").catch(() => ""), "", "nothing ran before the confirmation matched");
  const outcome = await service.signOutAgent({ id: "grok", confirmedCommand: grok!.signOutCommand! });
  assert.equal(outcome.ok, true);
  assert.equal((await readFile(log, "utf8")).trim(), "logout");
  assert.equal(list.agents.find((agent) => agent.id === "antigravity")?.signOutCommand, undefined, "an agent without a sign-out command shows none");
});

async function namedSignOutFixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-named-signout-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, ".orvlet", "cli", "external-agents.json");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  for (const name of ["claude", "codex"]) {
    await writeFile(join(home, name), [
      "#!/bin/sh",
      'printf "%s\\n" "$HOME|$CLAUDE_CONFIG_DIR|$CODEX_HOME|$*" >> "$HOME/calls"',
    ].join("\n"), { mode: 0o700 });
  }
  const configure = (agent: object) => writeFile(config, JSON.stringify({ version: 1, agents: [{ id: "work", title: "Work", ...agent }] }));
  const service = createExternalAgentService({ env: { PATH: home, HOME: home, CLAUDE_CONFIG_DIR: "/ambient", CODEX_HOME: "/ambient" } });
  t.after(() => service.disposeAll());
  const command = async () => (await service.listAgents()).agents.find((agent) => agent.id === "work")?.signOutCommand;
  const run = (confirmedCommand: string) => service.signOutAgent({ id: "work", confirmedCommand });
  const calls = () => readFile(join(home, "calls"), "utf8").catch(() => "");
  return { home, configure, command, run, calls, service };
}

test("a named Claude logout uses the confirmed home and refuses stale selection", async (t) => {
  const { home, configure, command, run, calls } = await namedSignOutFixture(t);
  const select = async (dir: string) => {
    await mkdir(join(home, dir));
    await writeFile(join(home, dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "fixture-uuid" } }));
    await configure({ instanceOf: "claude-code", environment: { CLAUDE_CONFIG_DIR: "~/" + dir } });
  };
  await select("work config");
  const confirmed = await command();
  assert.ok(confirmed && !confirmed.includes("fixture-uuid"));
  assert.equal((await run(confirmed)).ok, true);
  const expected = home + "|" + join(home, "work config") + "||auth logout\n";
  assert.equal(await calls(), expected);
  await select("other");
  await assert.rejects(run(confirmed), /exact sign-out command/u);
  assert.equal(await calls(), expected);
});

test("Codex logout selects only its local file store and refuses a linked or missing login", async (t) => {
  const { home, configure, command, run, calls } = await namedSignOutFixture(t);
  const shared = join(home, ".codex");
  const shadow = join(home, "shadow");
  await mkdir(shared);
  await mkdir(shadow);
  const login = join(shadow, "auth.json");
  await writeFile(join(shared, "auth.json"), JSON.stringify({ tokens: { account_id: "shared-fixture" } }));
  await writeFile(login, JSON.stringify({ tokens: { account_id: "personal-fixture" } }));
  await configure({ instanceOf: "codex", sharedHome: "~/.codex", environment: { CODEX_HOME: "~/shadow" } });
  const confirmed = await command();
  assert.ok(confirmed && !confirmed.includes("personal-fixture"));
  assert.equal((await run(confirmed)).ok, true);
  const expected = home + "||" + shadow + '|-c cli_auth_credentials_store="file" logout\n';
  assert.equal(await calls(), expected);
  await rm(login);
  assert.equal(await command(), undefined);
  await assert.rejects(run(confirmed));
  await writeFile(login, "{}");
  assert.equal(await command(), undefined);
  await assert.rejects(run(confirmed));
  await rm(login);
  await symlink(join(shared, "auth.json"), login);
  assert.equal(await command(), undefined);
  await assert.rejects(run(confirmed));
  assert.equal(await calls(), expected);
});

test("an ambiguous named account cannot use an unscoped logout command", async (t) => {
  const { home, configure, command, run, calls } = await namedSignOutFixture(t);
  await mkdir(join(home, "isolated"));
  await writeFile(join(home, "isolated", "auth.json"), JSON.stringify({ tokens: { account_id: "isolated-fixture" } }));
  const instance = { instanceOf: "codex", environment: { CODEX_HOME: "~/isolated" } };
  await configure(instance);
  const confirmed = await command();
  assert.ok(confirmed);
  await assert.rejects(run(join(home, "codex") + " logout"));
  assert.equal((await run(confirmed)).ok, true);
  const expected = home + "||" + join(home, "isolated") + '|-c cli_auth_credentials_store="file" logout\n';
  assert.equal(await calls(), expected);
  for (const override of [{ disabled: true }, { envValues: { CODEX_HOME: "~/.codex" } }, { sensitiveEnv: ["CODEX_HOME"] }]) {
    await configure({ ...instance, ...override });
    assert.equal(await command(), undefined);
    await assert.rejects(run(confirmed));
  }
  // A newly discovered adapter cannot inherit approval for the native executable.
  await writeFile(join(home, "codex-acp"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await configure(instance);
  assert.equal(await command(), undefined);
  await assert.rejects(run(confirmed));
  assert.equal(await calls(), expected);
});

test("Settings cannot fall back to the default agent for an unsafe shadow instance", async (t) => {
  const { home, configure, service, calls } = await namedSignOutFixture(t);
  await writeFile(join(home, "codex-acp"), '#!/bin/sh\necho attempted > "$HOME/calls"\nexit 1\n', { mode: 0o700 });
  await mkdir(join(home, "shared"));
  await symlink(join(home, "shared"), join(home, "alias"));
  await configure({ instanceOf: "codex", sharedHome: "~/shared", environment: { CODEX_HOME: "~/alias" } });
  const list = await service.listAgents();
  assert.equal(list.agents.some((entry) => entry.id === "work"), false);
  assert.match(list.configSkipped?.[0]?.message ?? "", /separate/u);
  await assert.rejects(service.startAgentSignIn({ id: "work" }), /no agent named work/u);
  await assert.rejects(service.listAgentSessions({ id: "work", workspacePath: home }), /no agent named work/u);
  assert.equal(await calls(), "");
});

test("name edits retain the original instance, shared history and credential references, including when stale", async (t) => {
  const { home, configure, service, calls } = await namedSignOutFixture(t);
  const original = {
    instanceOf: "codex", sharedHome: "~/shared", environment: { CODEX_HOME: "~/private" },
    envValues: { COLOR: "blue" }, sensitiveEnv: ["PRIVATE_TOKEN"], customSetting: { untouched: true },
  };
  await configure(original);
  const config = join(home, ".orvlet", "cli", "external-agents.json");
  const read = async () => (JSON.parse(await readFile(config, "utf8"))).agents[0];
  const entry = { id: "work", instanceOf: "codex", title: "Research" };
  const previousId = "work";
  await service.saveCustomAgent({ previousId, entry: { ...entry, disabled: true, accent: "#123456" } });
  assert.deepEqual(await read(), { ...original, ...entry, disabled: true, accent: "#123456" });
  await service.saveCustomAgent({ previousId, entry });
  assert.deepEqual(await read(), { ...original, ...entry });
  for (const change of [
    { ...entry, id: "other" }, { ...entry, envValues: { CODEX_HOME: "~/other" } },
    { ...entry, instanceOf: "claude-code" }, { id: "work", title: "Another", command: "claude" },
    { ...entry, sensitiveEnv: ["OTHER_TOKEN"] },
  ]) {
    await assert.rejects(service.saveCustomAgent({ previousId, entry: change }), /account binding|named account/u);
    assert.deepEqual(await read(), { ...original, ...entry });
  }
  await writeFile(config, JSON.stringify({ version: 1, agents: [] }));
  await assert.rejects(service.saveCustomAgent({ previousId, entry }), /account binding/u);
  assert.equal(await read(), undefined);
  assert.equal(await calls(), "");
});
