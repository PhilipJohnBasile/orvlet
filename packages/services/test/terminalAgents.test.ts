// Run with: pnpm exec tsx --test packages/services/test/terminalAgents.test.ts
// Terminal agents (specs/agent-launchers.md, "Terminal agents"): the catalog, detection of fake
// agents on PATH, refusals, and a prepared launch taken once by the real terminal service, which
// runs the fake agent in a PTY in the project folder without Orvlet's variables or keys.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TERMINAL_AGENT_TARGETS, getTerminalAgentTarget } from "@orvlet/shared/agent-launcher-extras";
import type { ISettingService } from "../src/setting/setting.js";
import { createAgentLauncherService } from "../src/agent-launchers/agentLauncherService.js";
import { createTerminalService } from "../src/terminal/terminalService.js";

async function fixture(t: test.TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-terminal-agents-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const cwd = join(home, "project");
  await mkdir(bin, { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { home, bin, cwd, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ZDOTDIR: home, HISTFILE: join(home, "history") } };
}

async function fakeAgent(bin: string, name: string, body: string): Promise<void> {
  const path = join(bin, name);
  await writeFile(path, `#!${process.execPath}\n${body}\n`);
  await chmod(path, 0o755);
}

test("catalog: unique ids and commands, at least 25 agents", () => {
  const ids = TERMINAL_AGENT_TARGETS.map((target) => target.id);
  const commands = TERMINAL_AGENT_TARGETS.map((target) => target.command);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(commands).size, commands.length);
  assert.ok(TERMINAL_AGENT_TARGETS.length >= 25);
  for (const target of TERMINAL_AGENT_TARGETS) {
    assert.match(target.command, /^[a-z][a-z0-9-]*$/, target.id);
    assert.ok(target.installHint.length > 0);
  }
  assert.equal(getTerminalAgentTarget("continue")?.command, "cn");
  assert.equal(getTerminalAgentTarget("../../bin/sh"), undefined);
  assert.equal(getTerminalAgentTarget(42), undefined);
});

test("detection and refusals", async (t) => {
  const f = await fixture(t);
  await fakeAgent(f.bin, "cursor-agent", "throw new Error('must not run during detection');");
  const service = createAgentLauncherService({ env: () => f.env, stateDir: join(f.home, "state") });
  const items = await service.listTerminalAgents!();
  assert.equal(items.find((item) => item.id === "cursor-agent")?.installed, true);
  assert.equal(items.find((item) => item.id === "cursor-agent")?.path, join(f.bin, "cursor-agent"));
  assert.equal(items.find((item) => item.id === "copilot")?.installed, false);

  await assert.rejects(service.prepareTerminalAgentLaunch!({ agentId: "sh", cwd: f.cwd }), /Unknown agent/);
  await assert.rejects(service.prepareTerminalAgentLaunch!({ agentId: "copilot", cwd: f.cwd }), /GitHub Copilot CLI is not installed/);
  await assert.rejects(
    service.prepareTerminalAgentLaunch!({ agentId: "cursor-agent", cwd: join(f.cwd, "missing") }),
    /does not exist/,
  );
  await assert.rejects(
    service.prepareTerminalAgentLaunch!({ agentId: "cursor-agent", cwd: f.cwd, workspaceIdentity: "remote:ssh:host:/x" }),
    /needs a local project/,
  );
  await assert.rejects(service.prepareTerminalAgentLaunch!({ agentId: "cursor-agent", cwd: "relative" }), /needs a local project/);
});

test("every catalog entry prepares a sanitized no-argument Host launch", async (t) => {
  const f = await fixture(t);
  for (const target of TERMINAL_AGENT_TARGETS) {
    await fakeAgent(f.bin, target.command, "process.exit(0);");
  }

  let id = 0;
  const launcher = createAgentLauncherService({
    env: () => ({
      ...f.env,
      ORVLET_DATA_KEY: "test-only",
      OPENAI_API_KEY: "test-only",
      ANTHROPIC_API_KEY: "test-only",
      GEMINI_API_KEY: "test-only",
    }),
    stateDir: join(f.home, "state"),
    createId: () => `catalog-launch-${++id}`,
  });
  const detected = await launcher.listTerminalAgents!();
  assert.equal(detected.length, TERMINAL_AGENT_TARGETS.length);
  assert.ok(detected.every((item) => item.installed));

  for (const target of TERMINAL_AGENT_TARGETS) {
    const prepared = await launcher.prepareTerminalAgentLaunch!({ agentId: target.id, cwd: f.cwd });
    const launch = launcher.takeLaunch(prepared.launchId);
    assert.ok(launch, `${target.id} launch is registered for the terminal handoff`);
    assert.equal(launch.file, join(f.bin, target.command), target.id);
    assert.deepEqual(launch.args, [], target.id);
    assert.equal(launch.cwd, f.cwd, target.id);
    assert.equal(launch.label, target.title, target.id);
    assert.equal(prepared.title, target.title, target.id);
    assert.equal(prepared.commandLine, join(f.bin, target.command), target.id);
    assert.equal(launch.env.TERM, "xterm-256color", target.id);
    assert.equal(
      Object.keys(launch.env).some((name) => name.startsWith("ORVLET_")),
      false,
      `${target.id} does not receive Orvlet environment variables`,
    );
    assert.equal(launch.env.OPENAI_API_KEY, undefined, `${target.id} does not receive provider keys`);
    assert.equal(launch.env.ANTHROPIC_API_KEY, undefined, `${target.id} does not receive provider keys`);
    assert.equal(launch.env.GEMINI_API_KEY, undefined, `${target.id} does not receive provider keys`);
  }
});

test("a prepared launch runs the agent as it is in a real PTY, taken once", async (t) => {
  const f = await fixture(t);
  await fakeAgent(
    f.bin,
    "amp",
    `const orvlet = Object.keys(process.env).filter((key) => key.startsWith("ORVLET_") || key === "OPENAI_API_KEY");
console.log("AMP_READY cwd=" + process.cwd() + " args=" + process.argv.slice(2).length + " leaked=" + orvlet.length + " term=" + process.env.TERM + " tty=" + Boolean(process.stdout.isTTY));`,
  );
  let id = 0;
  const launcher = createAgentLauncherService({
    env: () => ({ ...f.env, ORVLET_DATA_KEY: "x", OPENAI_API_KEY: "sk-not-for-agents" }),
    stateDir: join(f.home, "state"),
    createId: () => `launch-${++id}`,
  });
  const prepared = await launcher.prepareTerminalAgentLaunch!({ agentId: "amp", cwd: f.cwd });
  assert.equal(prepared.title, "Amp");
  assert.equal(prepared.commandLine, join(f.bin, "amp"));

  const settingService = {
    get: async () => ({ terminalKeepRunningAfterQuit: false, terminalInheritSystemProfile: false }),
  } as unknown as ISettingService;
  const terminals = createTerminalService({ settingService, takeHandoffLaunch: (launchId) => launcher.takeLaunch(launchId) });
  t.after(() => terminals.disposeAll());
  const created = await terminals.create({ cols: 100, rows: 24, handoffId: prepared.launchId, workspaceKey: f.cwd });
  assert.equal(created.shell, "Amp", "the tab is titled with the agent");
  let output = "";
  terminals.onDynamicData(created.id)((data) => (output += data));
  const started = Date.now();
  while (!output.includes("AMP_READY") && Date.now() - started < 10_000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(output, /AMP_READY/);
  assert.match(output, new RegExp(`cwd=${f.cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(output, /args=0/, "no arguments are added");
  assert.match(output, /leaked=0/, "no ORVLET_ variable and no provider key");
  assert.match(output, /term=xterm-256color/);
  assert.match(output, /tty=true/, "runs in a PTY");
  await assert.rejects(
    terminals.create({ cols: 80, rows: 24, handoffId: prepared.launchId }),
    /no longer available/,
    "taken once",
  );
});
