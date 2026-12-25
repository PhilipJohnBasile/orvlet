// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-native.test.ts
// Native-protocol adapters (specs/external-agents.md, "Providers and protocols") over real stdio
// against fake Codex app-server and Claude stream-json processes.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExternalAgentPermissionAnswer, ExternalAgentTurnHandlers, ExternalAgentUpdate } from "@orvlet/contracts";
import { claudeStreamDriver } from "../src/external-agent/claude-stream-driver.ts";
import { codexAppServerDriver } from "../src/external-agent/codex-app-server-driver.ts";
import { piRpcDriver } from "../src/external-agent/pi-rpc-driver.ts";
import { NativeExternalAgent, type NativeProtocolDriver } from "../src/external-agent/native-agent.ts";

const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const FAKE_PI = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-claude-stream.mjs", import.meta.url));

async function setup(
  t: test.TestContext,
  kind: "codex" | "claude" | "pi",
  binding: { acpSessionId?: string; selectedOptions?: Record<string, string> } = {},
  idleTimeoutMs?: number,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-native-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "agent.log");
  const driver: NativeProtocolDriver = kind === "codex" ? codexAppServerDriver : kind === "pi" ? piRpcDriver : claudeStreamDriver;
  const agent = new NativeExternalAgent({
    binding: { version: 1, agentId: kind, title: kind === "codex" ? "Codex" : kind === "pi" ? "Pi" : "Claude Code", useWorktree: false, ...binding },
    workspacePath: dir,
    driver,
    resolveLaunch: async () => ({
      command: process.execPath,
      args: [kind === "codex" ? FAKE_CODEX : kind === "pi" ? FAKE_PI : FAKE_CLAUDE],
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", FAKE_CODEX_LOG: log, FAKE_CLAUDE_LOG: log, FAKE_PI_LOG: log },
      installHint: "Install it.",
    }),
    directoryExists: async () => true,
    clientVersion: "test",
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
  });
  t.after(() => agent.close());
  const received = async () =>
    (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  return { agent, dir, received };
}

function recorder(answer: ExternalAgentPermissionAnswer = "allow_once") {
  const updates: ExternalAgentUpdate[] = [];
  const notices: string[] = [];
  const asked: string[] = [];
  const handlers: ExternalAgentTurnHandlers = {
    onUpdate: (u) => updates.push(u),
    onNotice: (m) => notices.push(m),
    requestPermission: async (r) => {
      asked.push(r.toolCall.title);
      return answer;
    },
  };
  return { updates, notices, asked, handlers };
}

const text = (s: string) => [{ type: "text" as const, text: s }];

for (const kind of ["codex", "claude", "pi"] as const) {
  test(`${kind}: streams text, reasoning, tools and usage and saves the native session id first`, async (t) => {
    const { agent, dir } = await setup(t, kind);
    const run = recorder();
    let savedBeforePrompt: string | undefined;
    const result = await agent.runTurn({
      prompt: text("hello"),
      cwd: dir,
      signal: new AbortController().signal,
      handlers: run.handlers,
      onSessionReady: async (binding) => {
        savedBeforePrompt = binding.acpSessionId;
      },
    });
    assert.equal(result.stopReason, "end_turn");
    assert.ok(savedBeforePrompt, "the session id is saved before the prompt");
    assert.equal(agent.binding().acpSessionId, savedBeforePrompt);
    const joined = run.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join("");
    assert.equal(joined, "Hello world.");
    assert.ok(run.updates.some((u) => u.type === "reasoning"));
    assert.ok(run.updates.some((u) => u.type === "tool_call"));
    if (kind !== "pi") assert.ok(result.usage || run.updates.some((u) => u.type === "usage"));
  });

  test(`${kind}: Allow once and Deny reach the agent; a stop answers cancelled`, async (t) => {
    const allow = await setup(t, kind);
    const a = recorder("allow_once");
    await allow.agent.runTurn({ prompt: text("permission"), cwd: allow.dir, signal: new AbortController().signal, handlers: a.handlers });
    assert.equal(a.asked.length, 1);
    assert.match(a.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join(""), /accept|allow|ran/u);
    const deny = await setup(t, kind);
    const d = recorder("reject");
    await deny.agent.runTurn({ prompt: text("permission"), cwd: deny.dir, signal: new AbortController().signal, handlers: d.handlers });
    assert.match(d.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join(""), /decline|deny|blocked/u);
  });

  test(`${kind}: cancel interrupts a running turn and ends it as cancelled`, async (t) => {
    const { agent, dir } = await setup(t, kind);
    const controller = new AbortController();
    const run = recorder();
    const turn = agent.runTurn({ prompt: text("hang"), cwd: dir, signal: controller.signal, handlers: run.handlers });
    await new Promise((resolve) => setTimeout(resolve, 600));
    controller.abort();
    const result = await turn;
    assert.equal(result.stopReason, "cancelled");
  });

  test(`${kind}: a crash ends the turn with a named error and the agent restarts next turn`, async (t) => {
    const { agent, dir } = await setup(t, kind);
    await assert.rejects(
      agent.runTurn({ prompt: text("crash"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers }),
      /stopped unexpectedly/u,
    );
    const result = await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
    assert.equal(result.stopReason, "end_turn");
  });
}

test("codex: a failed turn reports the agent's own reason (usage limit)", async (t) => {
  const { agent, dir } = await setup(t, "codex");
  await assert.rejects(
    agent.runTurn({ prompt: text("fail"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers }),
    /usage limit reached/u,
  );
});

test("claude: a subscription limit shows the agent's reset time", async (t) => {
  const { agent, dir } = await setup(t, "claude");
  await assert.rejects(
    agent.runTurn({ prompt: text("limit"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers }),
    /resets at 5pm/u,
  );
});

test("codex: resume uses thread/resume and says so when the thread is gone", async (t) => {
  const ok = await setup(t, "codex", { acpSessionId: "thr-9" });
  await ok.agent.runTurn({ prompt: text("hello"), cwd: ok.dir, signal: new AbortController().signal, handlers: recorder().handlers });
  assert.ok((await ok.received()).some((m) => m.method === "thread/resume"));
  assert.equal(ok.agent.binding().acpSessionId, "thr-9");
  const gone = await setup(t, "codex", { acpSessionId: "gone" });
  const run = recorder();
  await gone.agent.runTurn({ prompt: text("hello"), cwd: gone.dir, signal: new AbortController().signal, handlers: run.handlers });
  assert.match(run.notices.join(" "), /could not resume/u);
  assert.notEqual(gone.agent.binding().acpSessionId, "gone");
});

test("claude: a stored session resumes with --resume and a new one chooses its id", async (t) => {
  const fresh = await setup(t, "claude");
  await fresh.agent.runTurn({ prompt: text("hello"), cwd: fresh.dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const argv = ((await fresh.received())[0] as { argv: string[] }).argv;
  assert.ok(argv.includes("--session-id"));
  const resumed = await setup(t, "claude", { acpSessionId: "11111111-1111-4111-8111-111111111111" });
  await resumed.agent.runTurn({ prompt: text("hello"), cwd: resumed.dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const resumeArgv = ((await resumed.received())[0] as { argv: string[] }).argv;
  assert.equal(resumeArgv[resumeArgv.indexOf("--resume") + 1], "11111111-1111-4111-8111-111111111111");
});

test("claude: a bounded auto-compact threshold uses the supported CLI flag", async (t) => {
  const configured = await setup(t, "claude", { selectedOptions: { autoCompactAfter: "500000" } });
  let savedPromptAt: number | undefined;
  await configured.agent.runTurn({
    prompt: text("hello"),
    cwd: configured.dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
    onSessionReady: async (binding) => {
      savedPromptAt = binding.lastPromptAt;
    },
  });
  assert.equal(typeof savedPromptAt, "number", "the prompt time is persisted before Claude receives the prompt");
  const completedBinding = configured.agent.binding();
  assert.ok(completedBinding.lastTurnEndedAt! >= savedPromptAt!, "idle timing begins when the turn ends");
  assert.equal(completedBinding.compactionHandledForPromptAt, undefined);
  assert.equal(configured.agent.markCompactionHandledForPrompt?.(savedPromptAt!), true);
  assert.equal(configured.agent.binding().compactionHandledForPromptAt, savedPromptAt);
  assert.equal(configured.agent.markCompactionHandledForPrompt?.(savedPromptAt! - 1), false);
  const argv = ((await configured.received())[0] as { argv: string[] }).argv;
  assert.equal(argv[argv.indexOf("--autocompact") + 1], "500000");
  await configured.agent.runTurn({
    prompt: text("next prompt"),
    cwd: configured.dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  assert.ok(configured.agent.binding().lastPromptAt! > savedPromptAt!);
  assert.equal(configured.agent.binding().compactionHandledForPromptAt, undefined);

  for (const threshold of [100_000, 1_000_000]) {
    const boundary = await setup(t, "claude", { selectedOptions: { autoCompactAfter: String(threshold) } });
    await boundary.agent.runTurn({
      prompt: text("hello"),
      cwd: boundary.dir,
      signal: new AbortController().signal,
      handlers: recorder().handlers,
    });
    const boundaryArgv = ((await boundary.received())[0] as { argv: string[] }).argv;
    assert.equal(boundaryArgv[boundaryArgv.indexOf("--autocompact") + 1], String(threshold));
  }

  for (const threshold of [99_999, 1_000_001]) {
    const invalid = await setup(t, "claude", { selectedOptions: { autoCompactAfter: String(threshold) } });
    await assert.rejects(
      invalid.agent.runTurn({
        prompt: text("hello"),
        cwd: invalid.dir,
        signal: new AbortController().signal,
        handlers: recorder().handlers,
      }),
      /integer from 100,000 to 1,000,000/u,
    );
  }
});

test("claude: advertised /compact command compacts through the live stream-json session", async (t) => {
  const { agent, dir, received } = await setup(t, "claude");
  await agent.runTurn({
    prompt: text("hello"),
    cwd: dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  const result = await agent.compactContext();
  assert.deepEqual(result, { supported: true, message: "Claude Code compacted its context." });
  const messages = await received();
  const compact = messages.find(
    (message) =>
      message.type === "user" &&
      ((message.message as { content?: Array<{ text?: string }> })?.content?.[0]?.text === "/compact"),
  );
  assert.ok(compact, "the native command receives /compact");
});

test("claude: an explicit compact request resumes its stored session after the idle process stops", async (t) => {
  const { agent, dir, received } = await setup(t, "claude", {}, 1);
  await agent.runTurn({
    prompt: text("hello"),
    cwd: dir,
    signal: new AbortController().signal,
    handlers: recorder().handlers,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const result = await agent.compactContext();
  assert.equal(result.supported, true);
  const starts = (await received()).filter((message) => Array.isArray((message as { argv?: unknown }).argv));
  assert.equal(starts.length, 2, "the compact action resumes Claude's stored session after idle stop");
});

// The real Muse Code binary with its built-in `echo` provider: a full turn, no account and no model.
import { execFileSync } from "node:child_process";
import { museMspDriver } from "../src/external-agent/muse-msp-driver.ts";

function onPath(command: string): string | undefined {
  try {
    return execFileSync("which", [command], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

test("muse: a real `muse serve --provider echo` turn streams text and resumes its session", { skip: onPath("muse") ? false : "muse is not installed" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-muse-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const make = (acpSessionId?: string) =>
    new NativeExternalAgent({
      binding: { version: 1, agentId: "muse", title: "Muse Code", useWorktree: false, ...(acpSessionId ? { acpSessionId } : {}) },
      workspacePath: dir,
      driver: museMspDriver,
      resolveLaunch: async () => ({ command: onPath("muse")!, args: ["serve", "--provider", "echo"], env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" }, installHint: "Install Muse." }),
      directoryExists: async () => true,
      clientVersion: "test",
    });
  const agent = make();
  t.after(() => agent.close());
  const run = recorder();
  const result = await agent.runTurn({ prompt: text("hello echo"), cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  assert.equal(result.stopReason, "end_turn");
  assert.equal(run.updates.filter((u) => u.type === "text").map((u) => (u.type === "text" ? u.text : "")).join(""), "echo: hello echo");
  assert.ok(agent.binding().acpSessionId);
});

test("pi: reads run without asking; other tools ask the host through the permission extension", async (t) => {
  const reads = await setup(t, "pi");
  const r = recorder();
  await reads.agent.runTurn({ prompt: text("read it"), cwd: reads.dir, signal: new AbortController().signal, handlers: r.handlers });
  assert.deepEqual(r.asked, [], "a read never asks");
  assert.match(r.updates.map((u) => (u.type === "text" ? u.text : "")).join(""), /read ran without asking/u);
  const deny = await setup(t, "pi");
  const d = recorder("reject");
  await deny.agent.runTurn({ prompt: text("permission"), cwd: deny.dir, signal: new AbortController().signal, handlers: d.handlers });
  assert.equal(d.asked.length, 1);
  assert.match(d.updates.map((u) => (u.type === "text" ? u.text : "")).join(""), /blocked/u);
});

test("pi: a provider rate limit is reported with the agent's own words", async (t) => {
  const { agent, dir } = await setup(t, "pi");
  await assert.rejects(agent.runTurn({ prompt: text("fail"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers }), /rate limit exceeded/u);
});

test("pi: the session id is chosen by Orvlet and reused with --session-id on resume", async (t) => {
  const { agent, dir, received } = await setup(t, "pi", { acpSessionId: "22222222-2222-4222-8222-222222222222" });
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const argv = ((await received())[0] as { argv: string[] }).argv;
  assert.equal(argv[argv.indexOf("--session-id") + 1], "22222222-2222-4222-8222-222222222222");
});

// ---- Model and effort from the tool's own catalog (rows 3095, 3191) ----

test("codex: models and efforts come from model/list; effort shows only for models that support it; the choice reaches the turn and persists", async (t) => {
  const { agent, dir, received } = await setup(t, "codex");
  assert.equal(agent.sessionOptions(), undefined, "no options before the session is open");
  const seen: string[] = [];
  agent.subscribeSessionOptions((o) => seen.push(o.options.map((x) => `${x.id}=${x.currentValue}`).join(",")));
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const first = agent.sessionOptions()!;
  assert.deepEqual(first.options.map((o) => [o.id, o.currentValue]), [["model", "gpt-a"], ["effort", "medium"], ["speed", "standard"]]);
  assert.deepEqual(first.options[0]!.values.map((v) => v.id), ["gpt-a", "gpt-b"], "hidden models are not offered");
  assert.deepEqual(first.options[1]!.values.map((v) => v.id), ["low", "medium", "high"]);
  const noEffort = await agent.setSessionOption("model", "gpt-b");
  assert.deepEqual(noEffort.options.map((o) => o.id), ["model"], "a model without effort support shows no effort control");
  await agent.setSessionOption("model", "gpt-a");
  await agent.setSessionOption("effort", "high");
  assert.deepEqual(first.options[2]!.values.map((v) => [v.id, v.name]), [["standard", "Standard"], ["priority", "Fast"]], "fast mode comes from the model's own service tiers");
  await agent.setSessionOption("speed", "priority");
  assert.ok(seen.length >= 3, "changes are announced");
  await assert.rejects(agent.setSessionOption("effort", "extreme"), /does not offer the value extreme/u);
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const turns = (await received()).filter((m) => m.method === "turn/start") as Array<{ params: { model?: string; effort?: string; serviceTier?: string } }>;
  assert.deepEqual([turns.at(-1)!.params.model, turns.at(-1)!.params.effort, turns.at(-1)!.params.serviceTier], ["gpt-a", "high", "priority"], "the choice is sent with the turn");
  assert.deepEqual(agent.binding().selectedOptions, { model: "gpt-a", effort: "high", speed: "priority" });
});

test("claude: models, effort levels and commands come from the control channel; a change restarts and resumes with the new flags", async (t) => {
  const { agent, dir, received } = await setup(t, "claude");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const first = agent.sessionOptions()!;
  assert.deepEqual(first.options.map((o) => o.id), ["model", "effort", "fast", "thinking"]);
  assert.deepEqual(first.options.find((o) => o.id === "thinking")!.values.map((v) => v.id), ["adaptive"], "Off only for models that support it");
  assert.deepEqual(first.options[1]!.values.map((v) => v.id), ["low", "medium", "high"], "only the levels the model supports");
  assert.deepEqual(first.commands.map((c) => [c.name, c.inputHint ?? null]), [["compact", null], ["review", "<pr>"]]);
  const sessionBefore = agent.binding().acpSessionId;
  const changed = await agent.setSessionOption("model", "haiku");
  assert.deepEqual(changed.options.map((o) => o.id), ["model", "effort", "fast", "thinking"], "the snapshot is the one before the restart");
  assert.equal(agent.sessionOptions(), undefined, "the tool restarts to read the new model");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const starts = (await received()).filter((m) => (m as { argv?: string[] }).argv) as Array<{ argv: string[] }>;
  const restarted = starts.at(-1)!.argv;
  assert.equal(restarted[restarted.indexOf("--model") + 1], "haiku");
  assert.equal(restarted[restarted.indexOf("--resume") + 1], sessionBefore, "the same native session continues");
  assert.deepEqual(agent.sessionOptions()!.options.map((o) => o.id), ["model"], "haiku supports no effort, so no effort control");
});

test("claude: fast mode, thinking and context variants appear only when the selected model reports them, and reach the restart flags", async (t) => {
  const { agent, dir, received } = await setup(t, "claude");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  assert.equal(agent.sessionOptions()!.options.find((o) => o.id === "fast")!.currentValue, "off");
  await assert.rejects(agent.setSessionOption("fast", "maybe"), /does not offer the value maybe/u);
  await agent.setSessionOption("fast", "on");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  let argv = ((await received()).filter((m) => (m as { argv?: string[] }).argv).at(-1) as { argv: string[] }).argv;
  assert.equal(argv[argv.indexOf("--settings") + 1], '{"fastMode":true}');
  assert.equal(agent.sessionOptions()!.options.find((o) => o.id === "fast")!.currentValue, "on", "the tool's own fast_mode_state agrees");
  await agent.setSessionOption("model", "sonnet");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const sonnet = agent.sessionOptions()!;
  assert.deepEqual(sonnet.options.map((o) => o.id), ["model", "thinking", "context"], "fast mode is absent for a model that does not support it");
  assert.deepEqual(sonnet.options[0]!.values.map((v) => v.id), ["default", "haiku", "sonnet"], "context variants are not separate models");
  assert.deepEqual(sonnet.options[1]!.values.map((v) => v.id), ["adaptive", "off"]);
  assert.deepEqual(sonnet.options[2]!.values.map((v) => v.id), ["sonnet", "sonnet[1m]"]);
  await agent.setSessionOption("context", "sonnet[1m]");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  await agent.setSessionOption("thinking", "off");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  argv = ((await received()).filter((m) => (m as { argv?: string[] }).argv).at(-1) as { argv: string[] }).argv;
  assert.equal(argv[argv.indexOf("--model") + 1], "sonnet[1m]");
  assert.match(argv[argv.indexOf("--settings") + 1]!, /"alwaysThinkingEnabled":false/u);
  assert.equal(agent.sessionOptions()!.options.find((o) => o.id === "context")!.currentValue, "sonnet[1m]");
});

// ---- Pi: models, thinking levels, skills, folder trust and extension dialogs (row 3115) ----

test("pi: models and thinking levels come from Pi's own answers; a change reaches Pi at once and is saved with the binding", async (t) => {
  const { agent, dir, received } = await setup(t, "pi");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  const first = agent.sessionOptions()!;
  assert.deepEqual(first.options.map((o) => [o.id, o.currentValue]), [["model", "acme/deep-2"], ["thinking", "medium"]]);
  assert.deepEqual(first.options[1]!.values.map((v) => v.id), ["low", "medium", "high"]);
  const fast = await agent.setSessionOption("model", "acme/fast-1");
  assert.deepEqual(fast.options.map((o) => o.id), ["model"], "a model without reasoning shows no thinking control");
  await agent.setSessionOption("model", "acme/deep-2");
  await agent.setSessionOption("thinking", "high");
  await assert.rejects(agent.setSessionOption("model", "nothing"), /provider\/model/u);
  await assert.rejects(agent.setSessionOption("model", "acme/missing"), /Unknown model/u);
  const sent = (await received()).filter((m) => m.type === "set_model" || m.type === "set_thinking_level") as Array<{ type: string; modelId?: string; level?: string }>;
  assert.deepEqual(sent.map((m) => m.modelId ?? m.level), ["fast-1", "deep-2", "high", "missing"]);
  assert.equal(agent.sessionOptions()!.options.find((o) => o.id === "thinking")!.currentValue, "high");
  assert.deepEqual(agent.binding().selectedOptions, { model: "acme/deep-2", thinking: "high" });
});

test("pi: skills are listed as $skills and a leading $skill is sent as /skill:", async (t) => {
  const { agent, dir, received } = await setup(t, "pi");
  const run = recorder();
  await agent.runTurn({ prompt: text("$review the diff"), cwd: dir, signal: new AbortController().signal, handlers: run.handlers });
  assert.deepEqual(agent.sessionOptions()!.commands.map((c) => c.name), ["mcp", "$review"]);
  const prompt = (await received()).find((m) => m.type === "prompt") as { message: string };
  assert.equal(prompt.message, "/skill:review the diff");
  assert.ok(run.updates.some((u) => u.type === "text" && u.text.includes("skill ran: /skill:review")));
});

test("pi: a folder with its own .pi files is reported as untrusted until the user trusts it; trusting restarts Pi with --approve", async (t) => {
  const { agent, dir, received } = await setup(t, "pi");
  await mkdir(join(dir, ".pi"));
  const first = recorder();
  const trusted: boolean[] = [];
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: { ...first.handlers, onFolderTrust: (state) => trusted.push(state.trusted) } });
  assert.ok(first.notices.some((n) => /not trusted/u.test(n)), "the notice names the untrusted folder");
  assert.deepEqual(trusted, [false], "and the turn-level folder-trust notice is raised once, untrusted");
  const trust = agent.sessionOptions()!.options.find((o) => o.id === "trust")!;
  assert.equal(trust.currentValue, "ignore");
  assert.equal((await received()).filter((m) => (m as { argv?: string[] }).argv).every((m) => !(m as { argv: string[] }).argv.includes("--approve")), true);
  await agent.setSessionOption("trust", "approve");
  const second = recorder();
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: { ...second.handlers, onFolderTrust: (state) => trusted.push(state.trusted) } });
  assert.deepEqual(trusted, [false, true], "trusting raises the trusted notice");
  const starts = (await received()).filter((m) => (m as { argv?: string[] }).argv) as Array<{ argv: string[] }>;
  assert.ok(starts.at(-1)!.argv.includes("--approve"));
  assert.ok(agent.sessionOptions()!.commands.some((c) => c.name === "$local"), "the project skill loads once trusted");
  assert.equal(second.notices.some((n) => /not trusted/u.test(n)), false);
});

test("pi: a folder without .pi files has no trust control", async (t) => {
  const { agent, dir } = await setup(t, "pi");
  await agent.runTurn({ prompt: text("hello"), cwd: dir, signal: new AbortController().signal, handlers: recorder().handlers });
  assert.equal(agent.sessionOptions()!.options.some((o) => o.id === "trust"), false);
});

test("pi: select and input dialogs from an extension are asked in the composer and answered", async (t) => {
  const { agent, dir } = await setup(t, "pi");
  const asked: Array<{ message: string; schema: unknown }> = [];
  const run = recorder();
  const handlers: ExternalAgentTurnHandlers = {
    ...run.handlers,
    requestElicitation: async (request) => {
      asked.push({ message: request.message, schema: (request as { requestedSchema: unknown }).requestedSchema });
      return { action: "accept", content: asked.length === 1 ? { value: "blue" } : { value: "Ada" } };
    },
  };
  await agent.runTurn({ prompt: text("dialogs"), cwd: dir, signal: new AbortController().signal, handlers });
  assert.equal(asked.length, 2);
  assert.match(asked[0]!.message, /Pick one/u);
  assert.deepEqual((asked[0]!.schema as { properties: { value: { enum: string[] } } }).properties.value.enum, ["red", "blue"]);
  assert.ok(run.updates.some((u) => u.type === "text" && u.text.includes("picked blue, typed Ada")));
  const declined = recorder();
  await agent.runTurn({ prompt: text("dialogs"), cwd: dir, signal: new AbortController().signal, handlers: { ...declined.handlers, requestElicitation: async () => ({ action: "decline" }) } });
  assert.ok(declined.updates.some((u) => u.type === "text" && u.text.includes("picked none, typed cancelled")));
});

test("pi: a reasoning model without its own level map offers Pi's standard levels", async () => {
  const { piCatalogFrom, piOptionsFrom } = await import("../src/external-agent/pi-catalog.ts");
  const catalog = piCatalogFrom({ model: { id: "m", provider: "p", reasoning: true }, thinkingLevel: "medium" }, { models: [{ id: "m", provider: "p", reasoning: true }, { id: "n", provider: "p", reasoning: false }] }, { commands: [] });
  const options = piOptionsFrom(catalog, {}, false);
  assert.deepEqual(options.find((o) => o.id === "thinking")!.values.map((v) => v.id), ["off", "minimal", "low", "medium", "high"]);
  assert.equal(piOptionsFrom(catalog, { model: "p/n" }, false).some((o) => o.id === "thinking"), false);
});

test("claude: a selected model the catalog does not list is a custom model: it keeps its value and has no effort, fast, thinking or context", async () => {
  const { claudeOptionsFrom } = await import("../src/external-agent/claude-options.ts");
  const response = { models: [{ value: "opus", supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsFastMode: true, supportsAdaptiveThinking: true }, { value: "haiku" }] };
  const custom = claudeOptionsFrom(response, { model: "my-custom-model", effort: "high", fast: "on" });
  assert.deepEqual(custom.options.map((o) => o.id), ["model"]);
  assert.equal(custom.options[0]!.currentValue, "my-custom-model", "its own value, not the first catalog model");
  assert.equal(custom.options[0]!.allowCustom, true);
  assert.deepEqual(claudeOptionsFrom(response, {}).options.map((o) => o.id), ["model", "effort", "fast", "thinking"], "a listed (default) model keeps its controls");
});
