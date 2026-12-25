// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/remote-code-mode.row1668.test.ts
// (needs the built CLI bundle apps/orvlet-cli/packages/cli/dist/orvlet.cjs)
// Remote code mode (specs/remote-code-mode.md; ledger row 1668): the built CLI against an
// unprivileged sshd on 127.0.0.1 (tests/support/runnerEnvironment.ts). A RemoteRunCode program runs
// in the runner's session (its HOME is the runner's scratch HOME, not the local one) and reads a
// file in the runner folder through host.readFile; its tools.* calls come back to the local
// session, where a Read is allowed and a Bash call is denied by the local approvals; an unreachable
// runner and a runner stopped mid-program are visible errors and nothing runs locally instead. The
// runner is this Mac reached over SSH, so this is not evidence for a Linux host or a real network.
//
// Second mode (owner-run): ORVLET_TEST_REMOTE_CODE_HOST=<ssh destination> [ORVLET_TEST_REMOTE_CODE_FOLDER=~/dir]
// [ORVLET_TEST_REMOTE_CODE_NODE=/path/to/node] [ORVLET_TEST_REMOTE_CODE_SSH_CONFIG=/abs/ssh_config]
// [ORVLET_TEST_REMOTE_CODE_RECEIPT=/abs/receipt.json] pnpm exec tsx --test tests/remote-code-mode.row1668.test.ts
// runs the same three checks against a destination the owner already set up (a second user account or
// a second Mac) through the owner's own ssh, and writes a receipt JSON (tests/support/remoteCodeHost.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { startFakeModel, type FakeModel } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { sshdAvailable } from "./support/unprivilegedSshd.ts";
import { runnerTestsEnabled, startTestRunner, type TestRunner } from "./support/runnerEnvironment.ts";
import { remoteProgramCommand } from "../apps/orvlet-cli/packages/core/src/tool/handlers/remote-run-code.ts";
import { CLI_BUNDLE } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { externalCodeHostDestination, localAccountHome, startExternalCodeHost, type ExternalCodeHost } from "./support/remoteCodeHost.ts";

const enabled = runnerTestsEnabled && sshdAvailable;
let runner: TestRunner;
const REMOTE_ONLY = "this line exists only in the runner folder\n";

before(async () => {
  if (!enabled) return;
  runner = await startTestRunner();
  const added = await runner.addEnvironment("code", "~/code-runner", ["--description", "Code-mode runner"]);
  assert.equal(added.code, 0, added.stderr);
  const down = await runner.addEnvironment("down", "~/code-runner");
  assert.equal(down.code, 0, down.stderr);
  // Opt in per runner: codeMode and the runner's Node (this Mac's, by absolute path).
  const file = join(runner.local.home, ".orvlet", "cli", "runner-environments.json");
  const config = JSON.parse(await readFile(file, "utf8")) as { environments: Array<Record<string, unknown>> };
  for (const environment of config.environments) {
    environment.codeMode = true;
    environment.nodeCommand = process.execPath;
    if (environment.name === "down") environment.port = 1;
  }
  await writeFile(file, JSON.stringify(config, null, 2));
  await mkdir(join(runner.sshd.home, "code-runner"), { recursive: true });
  await writeFile(join(runner.sshd.home, "code-runner", "remote-only.txt"), REMOTE_ONLY);
  await writeFile(join(runner.local.workspace, "local.txt"), "a local file\n");
  // RemoteRunCode runs without asking; every other tool keeps the default headless approvals.
  await writeFile(join(runner.local.home, ".orvlet", "cli", "config.json"), JSON.stringify({ permission: { allowedTools: ["RemoteRunCode"] } }));
});

after(async () => {
  if (enabled) await runner.stop();
});

async function useModel(port: number) {
  const file = join(runner.local.home, ".orvlet", "v2", "provider_config.json");
  await writeFile(
    file,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "fixture",
              templateId: "local-openai-compatible",
              providerName: "Fixture",
              enabled: true,
              config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: ["fixture-model"] },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [{ providerId: "fixture", modelId: "fixture-model", config: { properties: { promptProfile: "full", contextWindow: 131_072 } } }], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
      },
    }),
  );
}

function toolResultText(model: FakeModel, index: number): string {
  // Tool reflection appends a system-reminder after a failed tool call, so the result is the last
  // `tool` message, not necessarily the last message (specs/tool-reflection.md).
  const messages = (model.turnRequests[index]?.messages ?? []) as Array<{ role?: string }>;
  const toolMessages = messages.filter((message) => message.role === "tool");
  return JSON.stringify(toolMessages.length ? toolMessages : messages.slice(-1));
}

test("the remote command quotes only the bootstrap; the source travels as base64", () => {
  const command = remoteProgramCommand({ command: "ssh", args: ["-T", "--", "runner"], env: {}, remotePrefix: "cd '/x' && exec node", host: "runner" });
  const remote = command.args.at(-1)!;
  assert.match(remote, /^cd '\/x' && exec node --permission --allow-fs-read="\$PWD" --disallow-code-generation-from-strings --max-old-space-size=256 -e '[^']+' [A-Za-z0-9+/=]+ --orvlet-code-host$/u);
});

test("a program runs on the runner, reads a runner-only file, and its tool calls are approved locally", { skip: !enabled, timeout: 180_000 }, async () => {
  const program = [
    "const info = await host.info();",
    "const text = await host.readFile('remote-only.txt');",
    "const names = await host.listFiles();",
    `const local = await tools.Read({ file_path: ${JSON.stringify(join(runner.local.workspace, "local.txt"))} });`,
    "let bash = 'not called';",
    "try { await tools.Bash({ command: 'echo should-not-run > bash-ran.txt' }); bash = 'ran'; } catch (error) { bash = error.name + ': ' + error.message; }",
    "let escape = 'none';",
    "try { await host.readFile('../../etc/hosts'); escape = 'read'; } catch (error) { escape = error.message; }",
    "return JSON.stringify({ home: info.home, folder: info.folder, text, names, local, bash, escape });",
  ].join("\n");
  const model = await startFakeModel([{ toolCall: { name: "RemoteRunCode", arguments: { environment: "code", code: program } } }, { text: "Finished." }]);
  try {
    await useModel(model.port);
    const result = await runner.cli(["exec", "--cwd", runner.local.workspace, "Read the runner file"], { timeoutMs: 150_000 });
    assert.equal(result.code, 0, result.stderr);
    const offered = JSON.stringify(model.turnRequests[0]?.tools ?? []);
    assert.match(offered, /RemoteRunCode/u);
    assert.match(offered, /code \(runner, folder ~\/code-runner\): Code-mode runner/u);
    const text = toolResultText(model, 1);
    // The program ran in the runner's SSH session: its HOME is the runner's scratch HOME.
    assert.ok(text.includes(runner.sshd.home), text);
    assert.ok(!text.includes(`\\"home\\":\\"${runner.local.home}\\"`), "not the local HOME");
    assert.match(text, /this line exists only in the runner folder/u);
    assert.match(text, /remote-only\.txt/u);
    assert.match(text, /a local file/u, "tools.Read ran in the local session");
    assert.match(text, /ToolError/u, "tools.Bash was refused by the local approvals");
    assert.doesNotMatch(text, /\\"bash\\":\\"ran\\"/u);
    assert.match(text, /Only files inside the runner folder can be read|ERR_ACCESS_DENIED|no such file/u);
    assert.doesNotMatch(text, /\\"escape\\":\\"read\\"/u);
    execFileSync("test", ["!", "-e", join(runner.sshd.home, "code-runner", "bash-ran.txt")]);
    execFileSync("test", ["!", "-e", join(runner.local.workspace, "bash-ran.txt")]);
  } finally {
    await model.close();
  }
});

test("an unreachable runner and a runner stopped mid-program are visible errors; nothing runs locally", { skip: !enabled, timeout: 180_000 }, async () => {
  const marker = "local-fallback-ran";
  const unreachable = await startFakeModel([{ toolCall: { name: "RemoteRunCode", arguments: { environment: "down", code: `print(${JSON.stringify(marker)}); return 1;` } } }, { text: "Finished." }]);
  try {
    await useModel(unreachable.port);
    const result = await runner.cli(["exec", "--cwd", runner.local.workspace, "Try the stopped runner"], { timeoutMs: 120_000 });
    assert.equal(result.code, 0, result.stderr);
    const text = toolResultText(unreachable, 1);
    assert.match(text, /The code-mode runner down \(runner\) could not be reached or stopped/u);
    assert.match(text, /Nothing was run on this computer instead/u);
    assert.doesNotMatch(text, new RegExp(marker, "u"));
  } finally {
    await unreachable.close();
  }

  // Stopped while running: the program waits on the runner; the test ends its remote process.
  const slow = "print('started'); while (true) { await host.listFiles(); }";
  const stopped = await startFakeModel([{ toolCall: { name: "RemoteRunCode", arguments: { environment: "code", code: slow, timeout_ms: 120000 } } }, { text: "Finished." }]);
  try {
    await useModel(stopped.port);
    const running = runner.cli(["exec", "--cwd", runner.local.workspace, "Run until stopped"], { timeoutMs: 150_000 });
    let killed = false;
    for (let attempt = 0; attempt < 200 && !killed; attempt += 1) {
      await new Promise((done) => setTimeout(done, 100));
      try {
        // Only the runner-side Node (its command line starts with the Node path); never the local ssh.
        execFileSync("pkill", ["-f", `^${process.execPath.replace(/[.+]/gu, "\\$&")} --permission --allow-fs-read`]);
        killed = true;
      } catch {
        // Not started yet.
      }
    }
    assert.ok(killed, "the remote program process was found and stopped");
    const result = await running;
    assert.equal(result.code, 0, result.stderr);
    const text = toolResultText(stopped, 1);
    assert.match(text, /The code-mode runner code \(runner\) could not be reached or stopped/u);
    assert.match(text, /Nothing was run on this computer instead/u);
  } finally {
    await stopped.close();
  }
});

// ── Second mode: an existing SSH destination (owner-run) ─────────────────────────────────────────

const external = externalCodeHostDestination !== undefined;
let codeHost: ExternalCodeHost;
type CheckOutcome = { passed: boolean; detail: Record<string, unknown> };
const externalReceipt: Record<string, unknown> & { checks: Record<string, CheckOutcome> } = { checks: {} };
const EXTERNAL_CHECKS = ["readsRemoteOnlyFile", "toolCallsApprovedLocally", "stoppedHostVisibleErrorNoLocalFallback"];

before(async () => {
  if (!external) return;
  codeHost = await startExternalCodeHost();
  externalReceipt.row = 1668;
  externalReceipt.mode = "existing SSH destination (ORVLET_TEST_REMOTE_CODE_HOST)";
  externalReceipt.startedAt = new Date().toISOString();
  externalReceipt.destination = codeHost.destination;
  externalReceipt.folder = codeHost.folder;
  externalReceipt.nodeCommand = codeHost.nodeCommand;
  externalReceipt.sshConfig = codeHost.sshConfig ?? "the owner's default ssh configuration";
  externalReceipt.local = { hostname: hostname(), user: userInfo().username, home: localAccountHome };
  externalReceipt.cliBundle = { path: CLI_BUNDLE, sha256: createHash("sha256").update(await readFile(CLI_BUNDLE)).digest("hex") };
  externalReceipt.prepare = await codeHost.prepare();
});

after(async () => {
  if (!external) return;
  externalReceipt.finishedAt = new Date().toISOString();
  externalReceipt.passed = EXTERNAL_CHECKS.every((name) => externalReceipt.checks[name]?.passed === true);
  await writeFile(codeHost.receiptPath, `${JSON.stringify(externalReceipt, null, 2)}\n`);
  console.log(`Remote code mode receipt: ${codeHost.receiptPath} passed: ${String(externalReceipt.passed)}`);
  await codeHost.stop();
});

async function recordCheck(name: string, detail: Record<string, unknown>, body: () => Promise<void> | void): Promise<void> {
  try {
    await body();
    externalReceipt.checks[name] = { passed: true, detail };
  } catch (error) {
    externalReceipt.checks[name] = { passed: false, detail: { ...detail, error: String((error as Error)?.message ?? error) } };
    throw error;
  }
}

/** Every string in the last request message (the tool result the program's JSON is in). */
function lastMessageStrings(model: FakeModel, index: number): string[] {
  const strings: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  // The tool result, not the assistant tool call that carries the program source (and its marker).
  const messages = (model.turnRequests[index]?.messages ?? []) as Array<{ role?: string }>;
  const toolMessages = messages.filter((message) => message.role === "tool");
  visit(toolMessages.length ? toolMessages : messages.slice(-1));
  return strings;
}

/** A string field of the program's returned JSON. */
function programField(model: FakeModel, index: number, field: string): string | undefined {
  for (const text of lastMessageStrings(model, index)) {
    const match = new RegExp(`"${field}":"((?:[^"\\\\]|\\\\.)*)"`, "u").exec(text);
    if (match) return JSON.parse(`"${match[1]}"`) as string;
  }
  return undefined;
}

function shellFolder(folder: string): string {
  return folder.startsWith("~/") ? `"$HOME"/'${folder.slice(2)}'` : `'${folder}'`;
}

test("second mode: a program on the owner's SSH destination reads a file only there; its tool calls are approved locally", { skip: !external, timeout: 240_000 }, async () => {
  const program = [
    "const info = await host.info();",
    `const text = await host.readFile(${JSON.stringify(codeHost.remoteOnlyName)});`,
    `const local = await tools.Read({ file_path: ${JSON.stringify(join(codeHost.local.workspace, "local.txt"))} });`,
    "let bash = 'not called';",
    "try { await tools.Bash({ command: 'echo should-not-run > bash-ran.txt' }); bash = 'ran'; } catch (error) { bash = error.name + ': ' + error.message; }",
    "return JSON.stringify({ hostname: info.hostname, home: info.home, folder: info.folder, platform: info.platform, text, local, bash });",
  ].join("\n");
  const model = await startFakeModel([{ toolCall: { name: "RemoteRunCode", arguments: { environment: "code", code: program } } }, { text: "Finished." }]);
  try {
    await writeProviderConfig(codeHost.local.home, model.port);
    const result = await codeHost.cli(["exec", "--cwd", codeHost.local.workspace, "Read the runner file"], { timeoutMs: 200_000 });
    assert.equal(result.code, 0, result.stderr);
    const offered = JSON.stringify(model.turnRequests[0]?.tools ?? []);
    const text = toolResultText(model, 1);
    const runner = {
      hostname: programField(model, 1, "hostname"),
      home: programField(model, 1, "home"),
      folder: programField(model, 1, "folder"),
      platform: programField(model, 1, "platform"),
    };
    externalReceipt.runner = runner;
    const localCopy = codeHost.folder.startsWith("~/")
      ? join(localAccountHome, codeHost.folder.slice(2), codeHost.remoteOnlyName)
      : join(codeHost.folder, codeHost.remoteOnlyName);
    const localCopyHasToken = existsSync(localCopy) && (await readFile(localCopy, "utf8").catch(() => "")).includes(codeHost.token);
    await recordCheck("readsRemoteOnlyFile", { runner, remoteOnlyFile: codeHost.remoteOnlyName, readText: programField(model, 1, "text"), localPathChecked: localCopy, localCopyHasToken }, () => {
      assert.match(offered, /RemoteRunCode/u);
      assert.ok(offered.includes(`code (${codeHost.destination}, folder ${codeHost.folder}): Owner code-mode runner`), offered.slice(0, 2000));
      assert.equal(programField(model, 1, "text")?.trim(), codeHost.token, `the program read the runner-only file: ${text.slice(0, 2000)}`);
      assert.ok(runner.home, "the program reported its HOME");
      assert.notEqual(runner.home, localAccountHome, "the program ran as another account (its HOME is not this account's)");
      assert.notEqual(runner.home, codeHost.local.home, "not the local test HOME");
      assert.equal(localCopyHasToken, false, "this account has no copy of the runner-only file");
    });
    const bashRemote = await codeHost.ssh(`test ! -e ${shellFolder(codeHost.folder)}/bash-ran.txt`);
    const bash = programField(model, 1, "bash");
    await recordCheck("toolCallsApprovedLocally", { bash, readLocal: /a local file/u.test(text), noBashFileOnRunner: bashRemote.code === 0 }, () => {
      assert.match(text, /a local file/u, "tools.Read ran in the local session");
      assert.match(bash ?? "", /ToolError/u, "tools.Bash was refused by the local approvals");
      assert.equal(bashRemote.code, 0, "nothing was written on the runner");
      assert.equal(existsSync(join(codeHost.local.workspace, "bash-ran.txt")), false, "nothing was written locally");
    });
  } finally {
    await model.close();
  }
});

test("second mode: a closed port and a program stopped on the runner are visible errors with no local fallback", { skip: !external, timeout: 300_000 }, async () => {
  const marker = "local-fallback-ran";
  const detail: Record<string, unknown> = {};
  await recordCheck("stoppedHostVisibleErrorNoLocalFallback", detail, async () => {
    const unreachable = await startFakeModel([{ toolCall: { name: "RemoteRunCode", arguments: { environment: "down", code: `print(${JSON.stringify(marker)}); return 1;` } } }, { text: "Finished." }]);
    try {
      await writeProviderConfig(codeHost.local.home, unreachable.port);
      const result = await codeHost.cli(["exec", "--cwd", codeHost.local.workspace, "Try the closed port"], { timeoutMs: 120_000 });
      assert.equal(result.code, 0, result.stderr);
      const text = lastMessageStrings(unreachable, 1).join("\n");
      detail.closedPort = text.slice(0, 1200);
      assert.match(text, /The code-mode runner down \(.+\) could not be reached or stopped/u);
      assert.match(text, /Nothing was run on this computer instead/u);
      assert.doesNotMatch(text, new RegExp(marker, "u"));
    } finally {
      await unreachable.close();
    }

    const slow = "print('started'); while (true) { await host.listFiles(); }";
    const stopped = await startFakeModel([{ toolCall: { name: "RemoteRunCode", arguments: { environment: "code", code: slow, timeout_ms: 120000 } } }, { text: "Finished." }]);
    try {
      await writeProviderConfig(codeHost.local.home, stopped.port);
      const running = codeHost.cli(["exec", "--cwd", codeHost.local.workspace, "Run until stopped"], { timeoutMs: 200_000 });
      let killed = false;
      for (let attempt = 0; attempt < 120 && !killed; attempt += 1) {
        await new Promise((done) => setTimeout(done, 500));
        // Only the runner account's code-mode Node process, over a second connection ("hos[t]" keeps
        // the pattern from matching the remote shell that runs pkill).
        const kill = await codeHost.ssh("pkill -f 'allow-fs-read=/.*orvlet-code-hos[t]'", { timeoutMs: 30_000 });
        killed = kill.code === 0;
      }
      detail.stoppedOnRunner = killed;
      assert.ok(killed, "the runner's program process was found and stopped");
      const result = await running;
      assert.equal(result.code, 0, result.stderr);
      const text = lastMessageStrings(stopped, 1).join("\n");
      detail.stoppedMidRun = text.slice(0, 1200);
      assert.match(text, /The code-mode runner code \(.+\) could not be reached or stopped/u);
      assert.match(text, /Nothing was run on this computer instead/u);
    } finally {
      await stopped.close();
    }
  });
});

async function writeProviderConfig(home: string, port: number): Promise<void> {
  await writeFile(
    join(home, ".orvlet", "v2", "provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "fixture",
              templateId: "local-openai-compatible",
              providerName: "Fixture",
              enabled: true,
              config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: ["fixture-model"] },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [{ providerId: "fixture", modelId: "fixture-model", config: { properties: { promptProfile: "full", contextWindow: 131_072 } } }], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
      },
    }),
  );
}
