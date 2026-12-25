// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/client-protocol-commands-row1801.test.ts
// specs/client-protocol-extensions.md "Sandboxed command sessions" (row 1801): `_orvlet/command/*`
// runs one argv command under the workspace's command sandbox and the session's approval rules,
// against the real ACP server, the real macOS/Linux sandbox and a scripted model.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import test, { after, before } from "node:test";
import { createAcpHome, startFakeModel, type AcpHome, type FakeAcpClient, type FakeModel } from "./acp-harness.ts";
import { code, errorData, newSession, startAgent, type TestAgent } from "./client-protocol-helpers.ts";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { projectIdFromDirectory } from "../src/app/paths.ts";

let model: FakeModel;
let sandboxed: AcpHome;
let plain: AcpHome;

before(async () => {
  model = await startFakeModel([]);
  sandboxed = await createAcpHome(model.port, { version: 1, allowClientFullAccess: true });
  await writeFile(
    join(sandboxed.home, ".orvlet", "cli", "command-sandbox.json"),
    JSON.stringify({ version: 1, default: { mode: "workspace-write", network: "off", autoApprove: false } }),
  );
});

after(async () => {
  await model.close();
  await sandboxed.cleanup();
  await plain?.cleanup();
});

function answerPermissions(client: FakeAcpClient, answer: "allow" | "deny") {
  client.onServerRequest = (message) => {
    const options = (message.params as { options: Array<{ optionId: string; kind: string }> }).options;
    const chosen = answer === "allow" ? options.find((option) => option.kind === "allow_once") : options.find((option) => option.kind === "reject_once");
    return { outcome: chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" } };
  };
}

const outputOf = (agent: TestAgent, processId: string, stream?: string) =>
  agent.client.notifications
    .filter((message) => message.method === "_orvlet/command/output")
    .map((message) => message.params as { processId: string; stream: string; seq: number; text: string })
    .filter((params) => params.processId === processId && (stream === undefined || params.stream === stream))
    .map((params) => params.text)
    .join("");

test("a command needs approval in Ask before changes, is refused in Plan, and runs under the workspace sandbox once approved", { timeout: 180_000 }, async () => {
  const agent = await startAgent(sandboxed, { orvlet: { experimentalApi: true } });
  const probe = join(userInfo().homedir, `orvlet-sandbox-probe-${process.pid}`);
  try {
    const sessionId = await newSession(agent, sandboxed.workspace);
    const marker = join(sandboxed.workspace, "marker-denied.txt");
    // Not approved (the client cancels the permission prompt): nothing runs.
    const denied = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "deny1", argv: ["/usr/bin/touch", marker] });
    assert.equal(code(denied), -32003);
    assert.equal(errorData(denied)?.reason, "approval_required");
    assert.equal(existsSync(marker), false, "a command that was not approved never ran");
    const asked = agent.client.serverRequests.filter((message) => message.method === "session/request_permission");
    assert.equal(asked.length, 1);
    const request = asked[0]!.params as { toolCall: { rawInput: { command: string; cwd: string }; kind: string } };
    assert.equal(request.toolCall.kind, "execute");
    assert.equal(request.toolCall.rawInput.command, `/usr/bin/touch ${marker}`);

    // An explicit deny answer is a refusal too.
    answerPermissions(agent.client, "deny");
    assert.equal(errorData(await agent.client.call("_orvlet/command/exec", { sessionId, processId: "deny2", argv: ["/usr/bin/touch", marker] }))?.reason, "approval_required");
    assert.equal(existsSync(marker), false);

    // Plan mode is read-only.
    await agent.client.call("session/set_mode", { sessionId, modeId: "plan" });
    const planned = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "plan1", argv: ["/usr/bin/true"] });
    assert.equal(errorData(planned)?.mode, "plan");
    await agent.client.call("session/set_mode", { sessionId, modeId: "build" });

    // Approved: output streams, the exit status is reported, and the sandbox applies.
    answerPermissions(agent.client, "allow");
    const ran = await agent.client.call("_orvlet/command/exec", {
      sessionId,
      processId: "run1",
      argv: ["/bin/sh", "-c", `echo out-line; echo err-line 1>&2; echo "mode=$ORVLET_COMMAND_SANDBOX"; echo inside > ./inside.txt; echo escape > "${probe}"; echo "escape-exit=$?"; exit 3`],
    });
    assert.equal(ran.error, undefined, JSON.stringify(ran.error));
    assert.deepEqual(ran.result, { exitCode: 3, signal: null, truncated: false });
    assert.equal(outputOf(agent, "run1", "stdout").includes("out-line\n"), true);
    assert.equal(outputOf(agent, "run1", "stderr").includes("err-line\n"), true);
    assert.match(outputOf(agent, "run1", "stdout"), /mode=workspace-write/u, "the workspace sandbox mode is applied to the command");
    assert.equal(await readFile(join(sandboxed.workspace, "inside.txt"), "utf8"), "inside\n", "writes inside the workspace work");
    assert.equal(existsSync(probe), false, "a write outside the workspace was blocked by the sandbox");
    assert.doesNotMatch(outputOf(agent, "run1", "stdout"), /escape-exit=0/u);
    const seqs = agent.client.notifications
      .filter((message) => message.method === "_orvlet/command/output" && (message.params as { processId: string }).processId === "run1")
      .map((message) => (message.params as { seq: number }).seq);
    assert.deepEqual(seqs, [...seqs].sort((left, right) => left - right), "chunks carry increasing sequence numbers");
    // The approval prompt's tool call is closed with the outcome.
    assert.ok(agent.client.updates(sessionId).some((update) => update.sessionUpdate === "tool_call_update" && update.status === "failed"), "the exit status 3 closes the tool call as failed");

    // Network follows the sandbox policy (off): a loopback connect is refused inside the sandbox.
    const connect = await agent.client.call("_orvlet/command/exec", {
      sessionId,
      processId: "net1",
      argv: [process.execPath, "-e", `require("net").connect(${model.port}, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(7))`],
    });
    assert.deepEqual(connect.result, { exitCode: 7, signal: null, truncated: false }, JSON.stringify(connect));
    // Full access mode runs without asking.
    await agent.client.call("session/set_mode", { sessionId, modeId: "yolo" });
    const asksBefore = agent.client.serverRequests.length;
    const yolo = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "yolo1", argv: ["/bin/echo", "no prompt"] });
    assert.deepEqual(yolo.result, { exitCode: 0, signal: null, truncated: false });
    assert.equal(agent.client.serverRequests.length, asksBefore, "Full access does not ask");
    assert.equal(outputOf(agent, "yolo1"), "no prompt\n");
    // The command stays confined in Full access mode of the session, because the workspace policy says so.
    const stillConfined = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "yolo2", argv: ["/bin/sh", "-c", `echo escape > "${probe}"`] });
    assert.notEqual((stillConfined.result as { exitCode: number }).exitCode, 0);
    assert.equal(existsSync(probe), false);
  } finally {
    await rm(probe, { force: true });
    await agent.stop();
  }
});

test("a running command takes input, can be terminated, times out, and ids are checked", { timeout: 180_000 }, async () => {
  const agent = await startAgent(sandboxed, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, sandboxed.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "yolo" });
    const exec = (processId: string, argv: string[], extra: Record<string, unknown> = {}) =>
      agent.client.call("_orvlet/command/exec", { sessionId, processId, argv, ...extra });

    // stdin
    const reading = exec("cat1", ["/bin/sh", "-c", 'echo ready; read line; echo "got:$line"; cat']);
    await agent.client.waitFor(() => outputOf(agent, "cat1").includes("ready"), 20_000);
    const duplicate = await exec("cat1", ["/bin/true"]);
    assert.equal(errorData(duplicate)?.reason, "process_exists");
    const written = await agent.client.call("_orvlet/command/write", { sessionId, processId: "cat1", text: "hello\nrest of input\n", closeStdin: true });
    assert.equal(written.error, undefined, JSON.stringify(written.error));
    assert.deepEqual((await reading).result, { exitCode: 0, signal: null, truncated: false });
    assert.equal(outputOf(agent, "cat1"), "ready\ngot:hello\nrest of input\n");
    assert.equal(errorData(await agent.client.call("_orvlet/command/write", { sessionId, processId: "cat1", text: "late" }))?.reason, "unknown_process");

    // terminate
    const started = Date.now();
    const sleeping = exec("sleep1", ["/bin/sh", "-c", "echo up; sleep 30; echo never"]);
    await agent.client.waitFor(() => outputOf(agent, "sleep1").includes("up"), 20_000);
    const terminated = await agent.client.call("_orvlet/command/terminate", { sessionId, processId: "sleep1" });
    assert.equal(terminated.error, undefined);
    const result = (await sleeping).result as { exitCode: number | null; signal: string | null };
    assert.ok(Date.now() - started < 10_000, "terminate ended the command quickly");
    assert.ok(result.signal === "SIGTERM" || result.exitCode === 143, JSON.stringify(result));
    assert.equal(outputOf(agent, "sleep1").includes("never"), false);

    // timeout
    const timed = await exec("timeout1", ["/bin/sleep", "30"], { timeoutMs: 300 });
    const timedResult = timed.result as { exitCode: number | null; signal: string | null };
    assert.ok(timedResult.signal === "SIGTERM" || timedResult.exitCode === 143 || timedResult.exitCode === 15, JSON.stringify(timed));

    // limits and validation
    const sleepers = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => exec(`many-${id}`, ["/bin/sleep", "20"]));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const ninth = await exec("many-i", ["/bin/sleep", "20"]);
    assert.equal(errorData(ninth)?.reason, "too_many_processes");
    for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) await agent.client.call("_orvlet/command/terminate", { sessionId, processId: `many-${id}` });
    await Promise.all(sleepers);
    assert.equal(code(await exec("bad id", ["/bin/true"])), -32602);
    assert.equal(code(await exec("empty", [])), -32602);
    const outsideCwd = await exec("cwd1", ["/bin/pwd"], { cwd: sandboxed.home });
    assert.equal(errorData(outsideCwd)?.reason, "outside_workspace");
    await mkdir(join(sandboxed.workspace, "sub"), { recursive: true });
    const inSub = await exec("cwd2", ["/bin/pwd"], { cwd: join(sandboxed.workspace, "sub") });
    assert.deepEqual(inSub.result, { exitCode: 0, signal: null, truncated: false });
    assert.match(outputOf(agent, "cwd2"), /\/sub\n$/u);
    assert.equal(errorData(await exec("nope", ["/definitely/not/a/program"]))?.reason, undefined);
  } finally {
    await agent.stop();
  }
});

test("a terminal command gets the requested size, can be resized and takes terminal input", { timeout: 180_000 }, async () => {
  const agent = await startAgent(sandboxed, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, sandboxed.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "yolo" });
    const running = agent.client.call("_orvlet/command/exec", {
      sessionId,
      processId: "tty1",
      argv: ["/bin/sh", "-c", "stty size; echo waiting; read line; stty size; echo \"line=$line\""],
      tty: { rows: 24, cols: 80 },
    });
    await agent.client.waitFor(() => outputOf(agent, "tty1").includes("waiting"), 30_000);
    assert.match(outputOf(agent, "tty1"), /24 80/u, "the terminal has the requested size");
    const resized = await agent.client.call("_orvlet/command/resize", { sessionId, processId: "tty1", rows: 40, cols: 100 });
    assert.equal(resized.error, undefined, JSON.stringify(resized.error));
    await agent.client.call("_orvlet/command/write", { sessionId, processId: "tty1", text: "typed\n" });
    const result = await running;
    assert.deepEqual(result.result, { exitCode: 0, signal: null, truncated: false }, JSON.stringify(result));
    assert.match(outputOf(agent, "tty1"), /40 100/u, "the terminal was resized");
    assert.match(outputOf(agent, "tty1"), /line=typed/u);
    // The command in a terminal is just as confined as one without.
    const probe = join(userInfo().homedir, `orvlet-sandbox-tty-probe-${process.pid}`);
    try {
      const confined = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "tty2", argv: ["/bin/sh", "-c", `echo x > "${probe}"; echo "status=$?"`], tty: { rows: 10, cols: 40 } });
      assert.deepEqual(confined.result, { exitCode: 0, signal: null, truncated: false });
      assert.doesNotMatch(outputOf(agent, "tty2"), /status=0/u);
      assert.equal(existsSync(probe), false, "the terminal command could not write outside the workspace");
    } finally {
      await rm(probe, { force: true });
    }
    // A command without a terminal cannot be resized.
    const plainRun = agent.client.call("_orvlet/command/exec", { sessionId, processId: "notty", argv: ["/bin/sleep", "20"] });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(errorData(await agent.client.call("_orvlet/command/resize", { sessionId, processId: "notty", rows: 10, cols: 10 }))?.reason, "not_a_terminal");
    await agent.client.call("_orvlet/command/terminate", { sessionId, processId: "notty" });
    await plainRun;
  } finally {
    await agent.stop();
  }
});

test("output beyond the cap is dropped and reported", { timeout: 120_000 }, async () => {
  const agent = await startAgent(sandboxed, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, sandboxed.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "yolo" });
    const result = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "big1", argv: ["/usr/bin/yes", "0123456789abcdef"], timeoutMs: 2500 });
    const status = result.result as { truncated: boolean };
    assert.equal(status.truncated, true, "yes produces far more than the 4 MiB cap in 2.5 seconds");
    assert.ok(outputOf(agent, "big1").length <= 4 * 1024 * 1024);
  } finally {
    await agent.stop();
  }
});

test("a Full access workspace policy runs the command unconfined, with the same approval as the Bash tool", { timeout: 120_000 }, async () => {
  plain = await createAcpHome(model.port, { version: 1, allowClientFullAccess: true });
  const agent = await startAgent(plain, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, plain.workspace);
    const ask = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "p1", argv: ["/bin/echo", "x"] });
    assert.equal(errorData(ask)?.reason, "approval_required", "unapproved");
    answerPermissions(agent.client, "allow");
    const ran = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "p2", argv: ["/bin/sh", "-c", "echo mode=${ORVLET_COMMAND_SANDBOX:-none}"] });
    assert.deepEqual(ran.result, { exitCode: 0, signal: null, truncated: false });
    assert.match(outputOf(agent, "p2"), /mode=none/u);
  } finally {
    await agent.stop();
  }
});

test("an unusable sandbox settings file refuses the command instead of running it unconfined", { timeout: 120_000 }, async () => {
  const broken = await createAcpHome(model.port, { version: 1, allowClientFullAccess: true });
  await writeFile(join(broken.home, ".orvlet", "cli", "command-sandbox.json"), "{ not json");
  const agent = await startAgent(broken, { orvlet: { experimentalApi: true } });
  try {
    const sessionId = await newSession(agent, broken.workspace);
    await agent.client.call("session/set_mode", { sessionId, modeId: "yolo" });
    const marker = join(broken.workspace, "must-not-exist.txt");
    const refused = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "b1", argv: ["/usr/bin/touch", marker] });
    assert.equal(code(refused), -32603);
    assert.equal(errorData(refused)?.reason, "sandbox_unavailable");
    assert.match((refused.error as { message: string }).message, /Nothing was run/u);
    assert.equal(existsSync(marker), false);
  } finally {
    await agent.stop();
    await broken.cleanup();
  }
});

test("the project's permission rules for Bash apply: deny refuses, allow skips the prompt, ask always prompts", { timeout: 120_000 }, async () => {
  const ruled = await createAcpHome(model.port, { version: 1, allowClientFullAccess: true });
  try {
    const store = await SqliteSessionStore.openStartup({ dbPath: ruled.env.ORVLET_SESSION_DB_PATH! });
    try {
      await store.saveProjectPermission({
        projectID: projectIdFromDirectory(ruled.workspace),
        permission: {
          version: 1,
          deny: [{ toolName: "Bash", ruleContent: "/bin/rm:*" }],
          allow: [{ toolName: "Bash", ruleContent: "/bin/echo:*" }],
          ask: [{ toolName: "Bash", ruleContent: "/bin/date:*" }],
        },
      });
    } finally {
      store.close();
    }
    const agent = await startAgent(ruled, { orvlet: { experimentalApi: true } });
    try {
      const sessionId = await newSession(agent, ruled.workspace);
      const victim = join(ruled.workspace, "victim.txt");
      await writeFile(victim, "keep me");
      const denied = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "r1", argv: ["/bin/rm", victim] });
      assert.equal(errorData(denied)?.reason, "permission_rule");
      assert.equal(existsSync(victim), true, "a denied command never ran");
      assert.equal(agent.client.serverRequests.length, 0, "a denied command is not even asked about");
      const allowed = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "r2", argv: ["/bin/echo", "no prompt needed"] });
      assert.deepEqual(allowed.result, { exitCode: 0, signal: null, truncated: false });
      assert.equal(agent.client.serverRequests.length, 0, "an allow rule runs without asking, as for the agent");
      // An ask rule prompts even in Full access mode.
      await agent.client.call("session/set_mode", { sessionId, modeId: "yolo" });
      answerPermissions(agent.client, "allow");
      const asked = await agent.client.call("_orvlet/command/exec", { sessionId, processId: "r3", argv: ["/bin/date"] });
      assert.equal(asked.error, undefined, JSON.stringify(asked.error));
      assert.equal(agent.client.serverRequests.length, 1);
    } finally {
      await agent.stop();
    }
  } finally {
    await ruled.cleanup();
  }
});
