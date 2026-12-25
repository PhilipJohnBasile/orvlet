// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/remote-run-code.row1668.test.ts
// Remote code mode (specs/remote-code-mode.md; ledger row 1668) without SSH: the exact remote
// command the runner's login shell would run, started here with /bin/sh in a scratch "runner
// folder". host.* reads stay inside that folder (a ../ path and a symbolic link out are refused by
// the check and by Node's permission model), a local program has no host object, tool calls still
// go to the caller, and a process that ends without reporting becomes a runner error.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runProgram } from "../src/tool/run-code/program-runner.ts";
import { compileProgram } from "../src/tool/handlers/run-code-output.ts";
import {
  createRemoteRunCodeToolEntry,
  explainRemoteOutcome,
  remoteProgramCommand,
  resolveRemoteRunCodeRulePolicy,
} from "../src/tool/handlers/remote-run-code.ts";

let root = "";
let outside = "";

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-code-runner-")));
  outside = await realpath(await mkdtemp(join(tmpdir(), "orvlet-code-outside-")));
  await mkdir(join(root, "folder", "sub"), { recursive: true });
  await writeFile(join(root, "folder", "inside.txt"), "inside text\n");
  await writeFile(join(outside, "secret.txt"), "outside secret\n");
  await symlink(join(outside, "secret.txt"), join(root, "folder", "link.txt"));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function runnerCommand() {
  return remoteProgramCommand({
    command: "/bin/sh",
    args: ["-c"],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    remotePrefix: `cd '${join(root, "folder")}' && exec '${process.execPath}'`,
    host: "local-shell",
  });
}

async function runHost(source: string, callTool = async () => ({ ok: true, toolName: "Read", text: "tool text", durationMs: 1 })) {
  const compiled = compileProgram(source);
  assert.ok(compiled.ok, JSON.stringify(compiled));
  return await runProgram({
    code: compiled.code,
    tools: [{ name: "Read", description: "Read", inputSchema: { type: "object" } } as never],
    declarations: { "*": "" },
    timeoutMs: 20_000,
    signal: new AbortController().signal,
    callTool: callTool as never,
    command: runnerCommand(),
    host: true,
  });
}

test("host reads stay inside the runner folder; tool calls still go to the caller", { timeout: 60_000 }, async () => {
  const calls: string[] = [];
  const outcome = await runHost(
    [
      "const info = await host.info();",
      "const text = await host.readFile('inside.txt');",
      "const names = await host.listFiles();",
      "const viaTool = await tools.Read({ file_path: '/x' });",
      "const refused = [];",
      "for (const path of ['../../etc/hosts', 'link.txt', '/etc/hosts']) { try { await host.readFile(path); refused.push(path + ':read'); } catch (error) { refused.push(path + ':refused'); } }",
      "return JSON.stringify({ folder: info.folder, text, names, viaTool, refused });",
    ].join("\n"),
    async (name: string) => {
      calls.push(name);
      return { ok: true, toolName: name, text: "tool text", durationMs: 1 };
    },
  );
  assert.equal(outcome.status, "completed", JSON.stringify(outcome.error));
  const value = JSON.parse(outcome.value!) as { folder: string; text: string; names: string[]; viaTool: string; refused: string[] };
  assert.equal(value.folder, join(root, "folder"));
  assert.equal(value.text, "inside text\n");
  assert.deepEqual(value.names, ["inside.txt", "link.txt", "sub/"]);
  assert.equal(value.viaTool, "tool text");
  assert.deepEqual(calls, ["Read"]);
  assert.deepEqual(value.refused, ["../../etc/hosts:refused", "link.txt:refused", "/etc/hosts:refused"]);
});

test("a local program has no host object", { timeout: 60_000 }, async () => {
  const compiled = compileProgram("return typeof host;");
  assert.ok(compiled.ok);
  const outcome = await runProgram({ code: compiled.code, tools: [], declarations: { "*": "" }, timeoutMs: 10_000, signal: new AbortController().signal, callTool: (async () => ({ ok: false, toolName: "x", text: "", durationMs: 0 })) as never });
  assert.equal(outcome.status, "completed", JSON.stringify(outcome.error));
  assert.equal(outcome.value, "undefined");
  // Started without the host flag, a start message asking for host access does not get it either.
  const flagless = { ...runnerCommand() };
  flagless.args = flagless.args.map((arg) => arg.replace(" --orvlet-code-host", ""));
  const noFlag = await runProgram({ code: compiled.code, tools: [], declarations: { "*": "" }, timeoutMs: 10_000, signal: new AbortController().signal, callTool: (async () => ({ ok: false, toolName: "x", text: "", durationMs: 0 })) as never, command: flagless, host: true });
  assert.equal(noFlag.value, "undefined");
});

test("a process that ends without reporting is a runner error, never a local run", async () => {
  const mapped = explainRemoteOutcome(
    { status: "failed", output: [], droppedChars: 0, calls: [], error: { name: "Error", message: "The program process ended unexpectedly (exit code 255). ssh: connect to host 127.0.0.1 port 1: Connection refused" } },
    "down",
    "runner",
  );
  assert.equal(mapped.error!.name, "RemoteHostError");
  assert.equal(mapped.error!.message, "The code-mode runner down (runner) could not be reached or stopped: ssh: connect to host 127.0.0.1 port 1: Connection refused. Nothing was run on this computer instead.");
  const killed = explainRemoteOutcome({ status: "failed", output: [], droppedChars: 0, calls: [], error: { name: "Error", message: "The program process ended unexpectedly (exit code 143)." } }, "code", "runner");
  assert.match(killed.error!.message, /could not be reached or stopped: exit code 143\. Nothing was run/u);
  const programError = { status: "failed" as const, output: [], droppedChars: 0, calls: [], error: { name: "TypeError", message: "x is not a function" } };
  assert.equal(explainRemoteOutcome(programError, "code", "runner"), programError);
});

test("permission: own rule key per runner; unknown runners are refused before anything starts", async () => {
  const policy = resolveRemoteRunCodeRulePolicy({ environment: "code", code: "1" });
  assert.equal(policy.evaluateRules("allow", [{ toolName: "RemoteRunCode", ruleContent: "code" }]), true);
  assert.equal(policy.evaluateRules("allow", [{ toolName: "RemoteRunCode", ruleContent: "other" }]), false);
  assert.deepEqual(policy.suggestedPermissionUpdates, [{ type: "addRules", behavior: "allow", rules: [{ toolName: "RemoteRunCode", ruleContent: "code" }] }]);
  let launched = 0;
  const entry = createRemoteRunCodeToolEntry({
    environments: () => [],
    run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
    codeModeEnvironments: () => [{ name: "code", host: "runner", directory: "~/code", description: "Code runner" }],
    codeModeLaunch: () => {
      launched += 1;
      return { command: "ssh", args: [], env: {}, remotePrefix: "exec node", host: "runner" };
    },
  });
  assert.equal(entry.metadata.name, "RemoteRunCode");
  assert.equal(entry.permission!.needsApproval, true);
  assert.match(entry.metadata.description, /code \(runner, folder ~\/code\): Code runner/u);
  const refused = entry.validateInput!({ environment: "nope", code: "1" }, {} as never) as { result: boolean; message?: string };
  assert.equal(refused.result, false);
  assert.match(refused.message!, /Unknown code-mode runner "nope"\. Known runners: code\./u);
  assert.equal(launched, 0);
});
