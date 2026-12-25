// Row 470: Launch the REAL installed claude, codex and opencode CLIs against a model loaded in the
// REAL Orvlet Engine, through Orvlet's own chain: Main's engine supervisor and request handler
// (orvletEngineRequests.ts) with its API-key and agent-key stores, the Local Host's engine bridge,
// and the launcher service's prepareLaunch/takeLaunch (specs/agent-launchers.md, "The Orvlet Engine
// (agent keys)" and "Launch"). The taken launch runs in a pseudo-terminal like the terminal service
// does. Each agent answers one prompt from the local model; then the target key is revoked the way
// Settings → Coding agents does, and the agent's next request is refused by the engine.
//
// Safety: every agent runs with a throwaway HOME (its own ~/.claude, ~/.codex and XDG folders) and
// under a sandbox-exec profile that permits only loopback and Unix-socket network connections, denies
// the Keychain services and denies reading the owner's real agent configuration folders (only the
// installed Codex program under ~/.codex/packages stays readable so it can start). The agent
// key store uses a reversible stand-in for Electron safeStorage. Nothing is downloaded.
//
// Opt-in: ORVLET_ENGINE_TEST_MODEL_HOME=<home with mlx-community/Qwen3-0.6B-4bit>
//   [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] [ORVLET_ROW470_RECEIPT_DIR=<dir>]
//   node --import tsx --test tests/agent-launcher-live-launch.row470.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import type { AgentLauncherProtocol, AgentLauncherTargetId } from "@orvlet/shared/agent-launchers";
import { createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { answerOrvletEngineRequest } from "../packages/desktop/src/main/orvletEngineRequests.ts";
import { createOrvletEngineApiKeys } from "../packages/desktop/src/main/orvletEngineApiKeys.ts";
import { createOrvletEngineAgentKeys } from "../packages/desktop/src/main/orvletEngineAgentKeys.ts";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.ts";
import { createAgentLauncherService } from "../packages/services/src/agent-launchers/agentLauncherService.ts";
import { ENGINE_REFUSAL } from "./fixtures/agent-launcher-refusal.row470.mjs";

const pty = createRequire(resolve("packages/desktop/package.json"))("node-pty") as typeof import("node-pty");

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? resolve("packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const receiptDir = process.env.ORVLET_ROW470_RECEIPT_DIR;
const MODEL = "mlx-community/Qwen3-0.6B-4bit";
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

const ALL_AGENTS: { id: AgentLauncherTargetId; command: string; protocol: AgentLauncherProtocol }[] = [
  { id: "opencode", command: "opencode", protocol: "openai-chat" },
  { id: "codex", command: "codex", protocol: "openai-responses" },
  { id: "claude-code", command: "claude", protocol: "anthropic-messages" },
];
// ORVLET_ROW470_AGENTS=opencode,codex limits the run to some agents; every agent runs by default.
const selected = process.env.ORVLET_ROW470_AGENTS?.split(",").map((entry) => entry.trim()).filter(Boolean);
const AGENTS = selected?.length ? ALL_AGENTS.filter((agent) => selected.includes(agent.id)) : ALL_AGENTS;

const ownerHome = homedir();
const SANDBOX = `(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))
(deny file-read* file-write*
  (subpath "${ownerHome}/.claude") (literal "${ownerHome}/.claude.json") (subpath "${ownerHome}/.codex")
  (subpath "${ownerHome}/.config") (subpath "${ownerHome}/.local/share/opencode") (subpath "${ownerHome}/.local/state")
  (subpath "${ownerHome}/Library/Keychains") (subpath "${ownerHome}/.orvlet") (subpath "${ownerHome}/.ssh"))
(allow file-read* (subpath "${ownerHome}/.codex/packages"))
(allow file-read-metadata (literal "${ownerHome}/.codex"))
`;

const ANSI = new RegExp(`${String.fromCharCode(27)}(\\[[0-?]*[ -/]*[@-~]|\\][^${String.fromCharCode(7)}]*(${String.fromCharCode(7)}|${String.fromCharCode(27)}\\\\)|[()][0-9A-B]|[=>78])`, "gu");
const plain = (text: string): string => text.replace(ANSI, " ").replace(/[^\S\n]+/gu, " ");
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function call(port: number, path: string, key: string): Promise<number> {
  return new Promise((done, fail) => {
    const request = http.request({ host: "127.0.0.1", port, path, method: "GET", agent: false, headers: { Authorization: `Bearer ${key}` } }, (response) => {
      response.resume();
      response.on("end", () => done(response.statusCode ?? 0));
    });
    request.on("error", fail);
    request.end();
  });
}

test("row 470: Launch claude, codex and opencode on a local Orvlet Engine model, answer once, then refuse after Revoke", { skip, timeout: 1_400_000 }, async (t) => {
  // The real path (/private/var/...) is the folder the agents key their trust records by.
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row470-")));
  const stateDirectory = join(root, "engine-state");
  const supervisor = createOrvletEngineSupervisor({
    executablePath: binary,
    env: process.env,
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ home: home!, modelsDirectory: join(root, "models"), stateDirectory, idleUnloadSeconds: 0, promptReuse: false }),
  });
  const apiKeys = createOrvletEngineApiKeys({ engine: supervisor, filePath: join(root, "engine-api-keys.json"), logger: { info() {}, warn() {} } });
  // Main's agent-key store; a reversible stand-in replaces Electron safeStorage (no Keychain access).
  const agentKeys = createOrvletEngineAgentKeys({
    filePath: join(root, "engine-agent-keys.json"),
    encryption: {
      encrypt: async (plain) => Buffer.from(plain, "utf8").toString("base64"),
      decrypt: async (sealed) => Buffer.from(sealed, "base64").toString("utf8"),
    },
    onChange: async (params) => {
      await supervisor.apiKeys("agentKeysSet", { agentKeys: params });
    },
  });
  const bridge = createOrvletEngineMainBridge({
    postToMain: (request) => {
      void answerOrvletEngineRequest(supervisor, request, undefined, undefined, apiKeys, agentKeys).then((result) =>
        bridge.handleResult({ type: "orvlet-engine-result", requestId: request.requestId, ...result }),
      );
    },
  });
  const terminals: import("node-pty").IPty[] = [];
  t.after(async () => {
    for (const terminal of terminals) {
      try {
        process.kill(-terminal.pid, "SIGKILL");
      } catch {
        terminal.kill("SIGKILL");
      }
    }
    bridge.dispose();
    await supervisor.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const models = await supervisor.listModels();
  const model = models.find((entry) => entry.id === MODEL || entry.id.startsWith(`${MODEL}/`))?.id;
  assert.ok(model, `${MODEL} must already be in the model home`);
  // Claude Code and Codex send long system prompts and tool lists; use the model's full 40k context.
  const loaded = await supervisor.load(model, 40_960);
  assert.equal(loaded.status?.model?.id, model);
  // A named API key keeps the key gateway running for the whole test, so revoking an agent's key is
  // refused by a running gateway (401) rather than by a stopped one.
  await apiKeys.create({ name: "Row 470 gateway keep-alive", scopes: ["models:read"] });
  const served = async (): Promise<number> => (await supervisor.refreshStatus()).status?.requestsServed ?? 0;

  const profile = join(root, "loopback-only.sb");
  await writeFile(profile, SANDBOX);
  const receipt: Record<string, unknown> = { model, binary, sandbox: "loopback-only, no Keychain, owner agent folders unreadable", agents: {} };

  const failures: string[] = [];
  // The current agent's terminal transcript (key redacted), saved even when the agent fails.
  let currentScreen: () => string = () => "";
  for (const agent of AGENTS) {
    try {
      await runAgent(agent);
    } catch (error) {
      failures.push(`${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
      (receipt.agents as Record<string, unknown>)[agent.id] ??= { failed: error instanceof Error ? error.message.slice(0, 600) : String(error) };
      t.diagnostic(`${agent.id} FAILED: ${failures.at(-1)?.slice(0, 600)}`);
      if (receiptDir) {
        await mkdir(receiptDir, { recursive: true });
        await writeFile(join(receiptDir, `${agent.id}-screen-failed.txt`), currentScreen());
      }
    } finally {
      currentScreen = () => "";
      for (const terminal of terminals) {
        try {
          process.kill(-terminal.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  }
  if (receiptDir) {
    await mkdir(receiptDir, { recursive: true });
    await writeFile(join(receiptDir, "live-launch-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  }
  assert.deepEqual(failures, [], "every selected agent launched, answered and was refused after Revoke");

  async function runAgent(agent: (typeof ALL_AGENTS)[number]): Promise<void> {
    const realPath = (process.env.PATH ?? "").split(delimiter).map((folder) => join(folder, agent.command)).find((path) => existsSync(path));
    if (!realPath) {
      throw new Error("not installed on PATH");
    }
    const agentHome = join(root, `home-${agent.id}`);
    const project = join(agentHome, "project");
    await mkdir(project, { recursive: true });
    // First-run screens of the agents' own isolated configuration (never the owner's).
    if (agent.id === "claude-code") {
      await writeFile(join(agentHome, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
    }
    if (agent.id === "codex") {
      await mkdir(join(agentHome, ".codex"), { recursive: true });
      await writeFile(join(agentHome, ".codex", "config.toml"), `[projects."${project}"]\ntrust_level = "trusted"\n`);
    }
    const env = {
      HOME: agentHome,
      PATH: `${dirname(realPath)}:${dirname(process.execPath)}:/usr/bin:/bin`,
      XDG_CONFIG_HOME: join(agentHome, ".config"),
      XDG_DATA_HOME: join(agentHome, ".local", "share"),
      XDG_STATE_HOME: join(agentHome, ".local", "state"),
      XDG_CACHE_HOME: join(agentHome, ".cache"),
      CODEX_HOME: join(agentHome, ".codex"),
      LANG: "en_US.UTF-8",
    };
    const launcher = createAgentLauncherService({ env: () => env, stateDir: join(agentHome, "agent-launchers"), orvletEngine: bridge });
    const prepared = await launcher.prepareLaunch({
      request: { targetId: agent.id, endpoint: { source: "orvlet-engine", protocol: agent.protocol }, model },
      cwd: project,
    });
    const launch = launcher.takeLaunch(prepared.launchId);
    assert.ok(launch, "the prepared launch is taken once");
    assert.equal(launcher.takeLaunch(prepared.launchId), null, "a launch cannot be taken twice");
    const key = JSON.stringify(launch.env).match(/orvlet-agent-[0-9a-f]{64}/u)?.[0] ?? JSON.stringify(launch.args).match(/orvlet-agent-[0-9a-f]{64}/u)?.[0];
    assert.ok(key, "the launch carries the target's agent key");
    assert.ok(!prepared.commandLine.includes(key), "the previewed command line hides the key");
    const keySummary = (await bridge.agentLauncherKeys()).find((entry) => entry.targetId === agent.id);
    assert.ok(keySummary, "Settings lists the target's agent key");
    const gatewayPort = Number(/127\.0\.0\.1:(\d+)/u.exec(JSON.stringify(launch.env) + JSON.stringify(launch.args))?.[1]);
    assert.ok(gatewayPort > 0, "the launch points at the engine's loopback key gateway");
    assert.equal(launch.env.HOME, agentHome);

    const terminal = pty.spawn("/usr/bin/sandbox-exec", ["-f", profile, launch.file, ...launch.args], {
      name: "xterm-256color",
      cols: 140,
      rows: 45,
      cwd: launch.cwd,
      env: launch.env as Record<string, string>,
    });
    terminals.push(terminal);
    let output = "";
    let exited: number | undefined;
    terminal.onData((data) => {
      output += data;
    });
    currentScreen = () => plain(output).split(key).join("[agent key]");
    terminal.onExit(({ exitCode }) => {
      exited = exitCode;
    });
    const settle = async (quietMs: number, limitMs: number): Promise<void> => {
      const deadline = Date.now() + limitMs;
      let last = output.length;
      let quietSince = Date.now();
      while (Date.now() < deadline && exited === undefined) {
        await sleep(250);
        if (output.length !== last) {
          last = output.length;
          quietSince = Date.now();
        } else if (Date.now() - quietSince >= quietMs) return;
      }
    };
    const type = async (text: string): Promise<void> => {
      for (const character of text) {
        terminal.write(character);
        await sleep(15);
      }
      await sleep(400);
      terminal.write("\r");
    };
    const waitFor = async (pattern: RegExp, from: number, limitMs: number): Promise<boolean> => {
      const deadline = Date.now() + limitMs;
      while (Date.now() < deadline && exited === undefined) {
        if (pattern.test(plain(output.slice(from)))) return true;
        await sleep(250);
      }
      return pattern.test(plain(output.slice(from)));
    };

    // Type only once the agent's own prompt is drawn; keystrokes sent earlier are lost.
    // A folder-trust question about the throwaway project (inside the agent's isolated HOME) is
    // answered "trust"; any other screen is left alone.
    const READY = /ask anything|ask codex|for shortcuts|context left|esc to interrupt|shift\+tab to cycle|try "/iu;
    const TRUST = /do you trust the contents of this directory|yes, i trust this folder/iu;
    let from = 0;
    let trustAnswers = 0;
    const readyDeadline = Date.now() + 120_000;
    let ready = false;
    while (Date.now() < readyDeadline && exited === undefined) {
      await settle(1_500, 10_000);
      const screen = plain(output.slice(from));
      if (TRUST.test(screen) && trustAnswers < 2) {
        trustAnswers += 1;
        from = output.length;
        // Codex preselects "Yes, continue"; Claude Code preselects "No, exit", so move down first.
        if (agent.id === "claude-code") {
          terminal.write("\u001b[B");
          await sleep(300);
        }
        terminal.write("\r");
        continue;
      }
      if (READY.test(screen)) {
        ready = true;
        break;
      }
    }
    await settle(2_500, 30_000);
    const startedText = plain(output);
    assert.ok(ready, `${agent.id} drew its prompt: ${startedText.slice(-400)}`);
    const before = await served();
    const askedAt = output.length;
    await type("What is the capital of France? Answer with one word.");
    const answered = await waitFor(/paris/iu, askedAt, 240_000);
    await settle(3_000, 60_000);
    const after = await served();
    const answerScreen = plain(output.slice(askedAt));

    // Revoke the target key the way Settings does; the next agent request must be refused.
    await bridge.agentLauncherKeyRevoke(keySummary.id);
    assert.equal((await bridge.agentLauncherKeys()).some((entry) => entry.id === keySummary.id), false);
    const directAfterRevoke = await call(gatewayPort, "/v1/models", key).catch((error: NodeJS.ErrnoException) => error.code ?? "error");
    const refusedAt = output.length;
    const servedBeforeRefusal = await served();
    await type("What is the capital of Italy? Answer with one word.");
    // The engine's own 401 message must reach the agent's screen; a generic "error" does not count.
    const refusalShown = await waitFor(ENGINE_REFUSAL, refusedAt, 150_000);
    await settle(3_000, 30_000);
    const servedAfterRefusal = await served();
    const refusalScreen = plain(output.slice(refusedAt));

    try {
      process.kill(-terminal.pid, "SIGKILL");
    } catch {
      terminal.kill("SIGKILL");
    }
    const redact = (text: string): string => text.split(key).join("[agent key]");
    const result = {
      executable: realPath,
      commandLine: redact(prepared.commandLine),
      gatewayPort,
      keyId: keySummary.id,
      startedWithoutExit: exited === undefined || startedText.length > 0,
      trustQuestionsAnswered: trustAnswers,
      requestsServedBefore: before,
      requestsServedAfterAnswer: after,
      answered,
      directRequestAfterRevoke: directAfterRevoke,
      requestsServedBeforeRefusal: servedBeforeRefusal,
      requestsServedAfterRefusal: servedAfterRefusal,
      refusalShown,
    };
    (receipt.agents as Record<string, unknown>)[agent.id] = result;
    if (receiptDir) {
      await mkdir(receiptDir, { recursive: true });
      await writeFile(join(receiptDir, `${agent.id}-screen.txt`), redact(`--- start ---\n${startedText}\n--- answer ---\n${answerScreen}\n--- after revoke ---\n${refusalScreen}\n`));
    }
    t.diagnostic(`${agent.id}: ${JSON.stringify(result)}`);
    assert.ok(after > before, `${agent.id} sent its prompt to the Orvlet Engine`);
    assert.ok(answered, `${agent.id} showed the local model's answer`);
    assert.equal(directAfterRevoke, 401, "the running gateway refuses the revoked key");
    assert.equal(servedAfterRefusal, servedBeforeRefusal, `${agent.id}'s request after Revoke was not served`);
    assert.ok(refusalShown, `${agent.id} showed the refusal`);
  }
});
