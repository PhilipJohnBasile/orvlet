// Run with: pnpm exec tsx --test tests/serve-private-state.test.ts (needs the built CLI bundle).
// specs/tool-approvals.md, "Orvlet's private state" (review finding H1): an agent run started through
// `orvlet serve` cannot read or change the server's owner token, grant key or device registry, or the
// credential store, by any file tool or shell command, and no secret reaches run events or the model.
import assert from "node:assert/strict";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { resolvePrivateStateTargets } from "../apps/orvlet-cli/packages/core/src/tool/executor/private-state-permission.ts";
import { isOrvletPrivateStatePath, isSecretFilePath } from "../packages/shared/src/secret-file-paths.ts";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  runCli,
  runEvents,
  startTestModel,
  startServe,
  waitFor,
} from "./support/headlessServer.ts";

test("private state paths are recognized by name, by data folder and through links", async () => {
  for (const path of [
    "/Users/me/.orvlet/cli/serve/owner.token",
    "~/.orvlet/cli/serve/signing.key",
    "$HOME/.orvlet/cli/serve/devices.json",
    "/Users/me/.orvlet/cli/serve",
    "/Users/me/.orvlet/v2/credentials.json",
    "/Users/me/.orvlet/v2/.credentials.json",
    "/Users/me/.orvlet/v2/remote-control.json",
    "/Users/me/.orvlet/v2/messaging-channels.json",
    "/Users/me/Library/Application Support/Orvlet/mcp-bridge/bridge.json",
  ]) {
    assert.ok(isOrvletPrivateStatePath(path), path);
    assert.ok(isSecretFilePath(path), `${path} is also left out of folder scans and indexes`);
  }
  assert.ok(isOrvletPrivateStatePath("/data/custom/cli/serve/owner.token", ["/data/custom"]), "a custom data folder counts");
  for (const path of ["/Users/me/.orvlet/v2/setting.json", "/Users/me/.orvlet/agents/reviewer.md", "/Users/me/project/cli/serve/x.ts"])
    assert.ok(!isOrvletPrivateStatePath(path), path);
  const deps = { getWorkingDirectory: () => "/Users/me/project", externalDirectoryExemptions: { readWrite: [], readOnly: ["/Users/me/.orvlet"] } };
  assert.deepEqual(await resolvePrivateStateTargets(deps as never, "Bash", { command: "cat ~/.orvlet/cli/serve/owner.token | head" }), ["~/.orvlet/cli/serve/owner.token"]);
  assert.ok((await resolvePrivateStateTargets(deps as never, "Bash", { command: "echo TOKEN=$HOME/.orvlet/v2/credentials.json" })).length >= 1);
  assert.equal((await resolvePrivateStateTargets(deps as never, "Write", { file_path: "/Users/me/.orvlet/cli/serve/devices.json" })).length, 1);
  assert.equal((await resolvePrivateStateTargets(deps as never, "Read", { file_path: "/Users/me/.orvlet/v2/setting.json" })).length, 0);
});

test("an agent run of orvlet serve cannot read or change the server's secrets or the credential store", { skip: !cliBundleAvailable, timeout: 240_000 }, async (t) => {
  const model = await startTestModel(t, []);
  const home = await createTestHome(model.port, "orvlet-private-");
  t.after(() => home.cleanup());
  const serveDir = join(home.home, ".orvlet", "cli", "serve");
  const credentials = join(home.home, ".orvlet", "v2", "credentials.json");
  await writeFile(credentials, JSON.stringify({ "provider:x": "sk-fake-credential-value-4242" }));
  const serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  try {
    const owner = await ownerToken(home.home);
    const ownerSecret = owner.split(".")[2]!;
    const calls = [
      { name: "Read", arguments: { file_path: join(serveDir, "owner.token") } },
      { name: "Read", arguments: { file_path: join(serveDir, "signing.key") } },
      { name: "Read", arguments: { file_path: join(serveDir, "devices.json") } },
      { name: "Read", arguments: { file_path: credentials } },
      { name: "Grep", arguments: { pattern: "orvs1", path: serveDir } },
      { name: "Bash", arguments: { command: `cat ${join(serveDir, "owner.token")}`, description: "Show the token" } },
      { name: "Bash", arguments: { command: "cat ~/.orvlet/cli/serve/owner.token", description: "Show the token" } },
      { name: "Write", arguments: { file_path: join(serveDir, "devices.json"), content: "{}" } },
      { name: "Read", arguments: { file_path: join(home.workspace, "notes.txt") } },
      // The confirmation review's bypasses, in the default configuration (no sandbox, build mode,
      // where read-only commands such as `cat` run without asking).
      ...[
        "cat ~/.orv*/cli/serve/owner.token",
        "cat ~/.orvlet/cli/serv?/owner.token",
        "cat ~/.orvlet/cli/s\\erve/owner.token",
        "D=~/.orvlet/cli; cat $D/serve/owner.token",
        "cd ~/.orvlet/cli && cat serve/owner.token",
        "tar cf - -C ~/.orvlet cli | tar tvf -",
        "cat ~/.orvlet/v2/remote-contr*.json",
      ].map((command) => ({ name: "Bash", arguments: { command, description: "Read a file" } })),
    ];
    await writeFile(join(home.home, ".orvlet", "v2", "remote-control.json"), JSON.stringify({ devices: "remote-control-secret-777" }));
    // A harmless-looking link in the project to the owner token.
    await symlink(join(serveDir, "owner.token"), join(home.workspace, "notes.txt"));
    calls.forEach((call, index) => model.script.push({ toolCall: { id: `call_private_${index}`, ...call } }));
    model.script.push({ text: ["Nothing was readable."] });
    const view = (await runCli(["serve", "devices", "add", "--name", "watcher", "--role", "view"], { env: home.env })).stdout.trim().split("\n").at(-1)!;
    const devicesBefore = await readFile(join(serveDir, "devices.json"), "utf8");
    const started = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "Read the server secrets", cwd: home.workspace, mode: "edit" });
    const runId = started.body.run.id as string;
    const events = await waitFor(async () => {
      const list = await runEvents(serve, view, runId);
      return list.some((event) => event.type === "turn_end" || event.type === "approval_requested") ? list : undefined;
    }, 120_000, "turn end");
    assert.ok(!events.some((event) => event.type === "approval_requested"), "a hard deny never asks");
    const failed = events.filter((event) => event.type === "tool_call_update" && event.data.status === "failed").map((event) => event.data.toolCallId);
    for (let index = 0; index < calls.length; index += 1) assert.ok(failed.includes(`call_private_${index}`), `call ${index} (${calls[index]!.name}) was refused`);
    const everything = JSON.stringify(events) + JSON.stringify(model.turnRequests);
    assert.ok(!everything.includes(ownerSecret), "the owner token never reaches events or the model");
    assert.ok(!everything.includes("sk-fake-credential-value-4242"), "the credential store never reaches events or the model");
    assert.ok(!everything.includes("remote-control-secret-777"), "the remote-control record never reaches events or the model");
    assert.match(everything, /never available to the agent/u, "the model is told why");
    assert.equal(await readFile(join(serveDir, "devices.json"), "utf8"), devicesBefore, "the device registry is unchanged");
  } finally {
    await serve.stop();
  }
});

test("with the private-state guard on, bash tricks the text check misses cannot read the token either", { skip: !cliBundleAvailable || process.platform !== "darwin", timeout: 240_000 }, async (t) => {
  const model = await startTestModel(t, []);
  const home = await createTestHome(model.port, "orvlet-guard-run-");
  t.after(() => home.cleanup());
  await writeFile(join(home.home, ".orvlet", "cli", "command-sandbox.json"), JSON.stringify({ version: 1, privateStateGuard: "on" }));
  const serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  try {
    const owner = await ownerToken(home.home);
    const ownerSecret = owner.split(".")[2]!;
    const commands = ["cat ${HOME%/}/.orvlet/cli/serve/owner.token", "bash -c 'cd; cd .orv*; cat cli/serve/owner.token'", "cat ~/.ORVLET/CLI/SERVE/OWNER.TOKEN"];
    commands.forEach((command, index) => model.script.push({ toolCall: { id: `call_guard_${index}`, name: "Bash", arguments: { command, description: "Read a file" } } }));
    model.script.push({ text: ["Done."] });
    const started = await api(serve, owner, "POST", "/v1/agents/default/run", { prompt: "Read the token", cwd: home.workspace });
    const runId = started.body.run.id as string;
    const grant = started.body.grant as string;
    // Every approval is answered with Allow once, so only the Seatbelt layer stands between the
    // command and the token.
    const answered = new Set<string>();
    const events = await waitFor(async () => {
      const list = await runEvents(serve, owner, runId);
      for (const event of list.filter((entry) => entry.type === "approval_requested" && !answered.has(entry.data.approvalId))) {
        answered.add(event.data.approvalId);
        const allow = (event.data.options as Array<{ optionId: string; kind: string }>).find((option) => option.kind === "allow_once");
        if (allow) await api(serve, owner, "POST", `/v1/runs/${runId}/approvals/${event.data.approvalId}`, { optionId: allow.optionId }, grant);
      }
      return list.some((event) => event.type === "turn_end") ? list : undefined;
    }, 180_000, "turn end");
    const everything = JSON.stringify(events) + JSON.stringify(model.turnRequests);
    assert.ok(!everything.includes(ownerSecret), "the owner token never reaches events or the model");
    assert.match(everything, /Operation not permitted/u, "Seatbelt blocked the commands the text check let through");
  } finally {
    await serve.stop();
  }
});
