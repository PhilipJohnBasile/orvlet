// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/sdk.test.ts (from the repository root; needs the
// built CLI bundle). The SDK against the real `orvlet acp` and `orvlet serve`, a scripted model on
// 127.0.0.1 and an isolated HOME; the compiled package is loaded from its build output.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  startFakeModel,
  startServe,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import {
  allowOnceIf,
  OrvletAcpClient,
  OrvletAcpError,
  OrvletServeClient,
  OrvletServeError,
} from "../src/index.ts";

const exec = promisify(execFile);
const SDK_DIR = resolve(import.meta.dirname, "..");
const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sdk-");
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

test("OrvletAcpClient streams an answer; approvals are denied unless the handler allows them", { skip, timeout: 180_000 }, async () => {
  const denied = join(home.workspace, "sdk-denied.txt");
  const allowed = join(home.workspace, "sdk-allowed.txt");
  const plain = await OrvletAcpClient.start({ command: [process.execPath, CLI_BUNDLE], env: home.env, cwd: home.workspace });
  try {
    const session = await plain.newSession({ cwd: home.workspace });
    assert.equal(session.modeId, "build");
    model.script.push({ text: ["Hello ", "from the SDK."] });
    const streamed: string[] = [];
    const result = await plain.prompt(session.sessionId, "Say hello", (update) => streamed.push(update.sessionUpdate));
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.text, "Hello from the SDK.");
    assert.ok(streamed.includes("agent_message_chunk"));
    model.script.push({ toolCall: { id: "call_sdk_denied", name: "Write", arguments: { file_path: denied, content: "no\n" } } }, { text: ["Denied."] });
    await plain.prompt(session.sessionId, "Write it");
    assert.ok(!existsSync(denied), "the default handler denies");
    assert.ok((await plain.listSessions(home.workspace)).some((entry) => entry.sessionId === session.sessionId));
  } finally {
    await plain.close();
  }

  const approving = await OrvletAcpClient.start({
    command: [process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
    approvalHandler: allowOnceIf((request) => (request.rawInput as { file_path?: string } | undefined)?.file_path === allowed),
  });
  try {
    const session = await approving.newSession({ cwd: home.workspace, agentProfile: "default" });
    model.script.push({ toolCall: { id: "call_sdk_ok", name: "Write", arguments: { file_path: allowed, content: "yes\n" } } }, { text: ["Wrote it."] });
    const result = await approving.prompt(session.sessionId, "Write it");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(await readFile(allowed, "utf8"), "yes\n");
  } finally {
    await approving.close();
  }
});

test("OrvletServeClient starts a run, follows its events and closes it", { skip, timeout: 180_000 }, async () => {
  const serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  try {
    const client = new OrvletServeClient({ url: serve.url, token: await ownerToken(home.home) });
    assert.equal((await client.health()).ok, true);
    assert.ok((await client.agents()).some((agent) => agent.id === "reviewer"));
    model.script.push({ text: ["Served answer."] });
    const { run, grant } = await client.startRun("default", { prompt: "Hello server", cwd: home.workspace });
    const texts: string[] = [];
    const controller = new AbortController();
    for await (const event of client.events(run.id, { signal: controller.signal })) {
      if (event.type === "agent_message_chunk") texts.push(String(event.data.text));
      if (event.type === "turn_end") break;
    }
    controller.abort();
    assert.equal(texts.join(""), "Served answer.");
    assert.equal((await client.close(run.id, grant)).run.status, "closed");
    await assert.rejects(client.send(run.id, "again", "bad.grant"), (error: unknown) => error instanceof OrvletServeError && error.status === 403);
    const unauthorized = new OrvletServeClient({ url: serve.url, token: "orvs1.AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" });
    await assert.rejects(unauthorized.runs(), (error: unknown) => error instanceof OrvletServeError && error.status === 401);
  } finally {
    await serve.stop();
  }
});

test("OrvletAcpClient aborts the approval handler when the real ACP runtime cancels a turn", { skip, timeout: 180_000 }, async () => {
  const output = join(home.workspace, "sdk-cancelled-write.txt");
  let markHandlerStarted!: () => void;
  const handlerStarted = new Promise<void>((resolve) => (markHandlerStarted = resolve));
  let requestSignal: AbortSignal | undefined;
  const client = await OrvletAcpClient.start({
    command: [process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
    approvalHandler: (request) => {
      requestSignal = request.signal;
      markHandlerStarted();
      return new Promise((resolve) => {
        request.signal.addEventListener(
          "abort",
          () => setTimeout(() => resolve(request.options.find((option) => option.kind === "allow_once")?.optionId ?? null), 50),
          { once: true },
        );
      });
    },
  });

  try {
    const session = await client.newSession({ cwd: home.workspace });
    model.script.push({
      toolCall: { id: "call_sdk_cancelled", name: "Write", arguments: { file_path: output, content: "too late\n" } },
    });
    const prompt = client.prompt(session.sessionId, "Write the file");
    await handlerStarted;
    client.cancel(session.sessionId);
    const result = await prompt;
    assert.equal(result.stopReason, "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(requestSignal?.aborted, true);
    assert.equal(existsSync(output), false, "the cancelled permission cannot write the file");
  } finally {
    await client.close();
  }
});

test("OrvletAcpClient ignores a late approval decision after $/cancel_request", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-cancel-"));
  const agentScript = join(dir, "fake-agent.mjs");
  const receipt = join(dir, "receipt.json");
  await writeFile(
    agentScript,
    [
      'import { createInterface } from "node:readline";',
      'import { writeFile } from "node:fs/promises";',
      'const input = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'const send = (message) => process.stdout.write(`${JSON.stringify(message)}\\n`);',
      'let promptId;',
      'let permissionResponse = false;',
      'for await (const line of input) {',
      '  const message = JSON.parse(line);',
      '  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });',
      '  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "session-1", modes: { currentModeId: "build" } } });',
      '  else if (message.method === "session/prompt") {',
      '    promptId = message.id;',
      '    send({ jsonrpc: "2.0", id: 42, method: "session/request_permission", params: { sessionId: "session-1", toolCall: { toolCallId: "call-1", title: "Write", rawInput: {} }, options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });',
      '  } else if (message.method === "session/cancel") {',
      '    send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 42 } });',
      '    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });',
      '  } else if (message.id === 42) permissionResponse = true;',
      '}',
      'await writeFile(process.argv[2], JSON.stringify({ permissionResponse }));',
    ].join("\n"),
  );

  let markHandlerStarted!: () => void;
  const handlerStarted = new Promise<void>((resolve) => (markHandlerStarted = resolve));
  const client = await OrvletAcpClient.start({
    command: [process.execPath, agentScript, receipt],
    approvalHandler: (request) => {
      assert.equal(request.signal.aborted, false);
      markHandlerStarted();
      return new Promise((resolve) => {
        request.signal.addEventListener("abort", () => setTimeout(() => resolve("once"), 50), { once: true });
      });
    },
  });

  try {
    const session = await client.newSession({ cwd: process.cwd() });
    const prompt = client.prompt(session.sessionId, "Write a file");
    await handlerStarted;
    client.cancel(session.sessionId);
    const result = await prompt;
    assert.equal(result.stopReason, "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    await client.close();
  }

  try {
    assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), { permissionResponse: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OrvletAcpClient aborts pending approval handlers when the agent exits", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-exit-"));
  const agentScript = join(dir, "fake-agent.mjs");
  await writeFile(
    agentScript,
    [
      'import { createInterface } from "node:readline";',
      'const input = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'const send = (message) => process.stdout.write(`${JSON.stringify(message)}\\n`);',
      'for await (const line of input) {',
      '  const message = JSON.parse(line);',
      '  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });',
      '  else if (message.method === "session/new") send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "session-1", modes: { currentModeId: "build" } } });',
      '  else if (message.method === "session/prompt") {',
      '    const permission = { jsonrpc: "2.0", id: 43, method: "session/request_permission", params: { sessionId: "session-1", toolCall: { toolCallId: "call-2", title: "Write", rawInput: {} }, options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } };',
      '    process.stdout.write(`${JSON.stringify(permission)}\\n`, () => setTimeout(() => process.exit(0), 50));',
      '  }',
      '}',
    ].join("\n"),
  );

  let markHandlerStarted!: () => void;
  const handlerStarted = new Promise<void>((resolve) => (markHandlerStarted = resolve));
  let requestSignal: AbortSignal | undefined;
  const client = await OrvletAcpClient.start({
    command: [process.execPath, agentScript],
    approvalHandler: (request) => {
      requestSignal = request.signal;
      markHandlerStarted();
      return new Promise(() => undefined);
    },
  });

  try {
    const session = await client.newSession({ cwd: process.cwd() });
    const prompt = client.prompt(session.sessionId, "Write a file");
    await handlerStarted;
    await assert.rejects(
      prompt,
      (error: unknown) => error instanceof OrvletAcpError && error.code === -32603,
    );
    assert.equal(requestSignal?.aborted, true);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the agent ends when the program that started it is killed", { skip, timeout: 120_000 }, async () => {
  // A program using the SDK is killed with SIGKILL; the parent-death watchdog ends the agent.
  const script = join(home.home, "sdk-parent.mts");
  await writeFile(
    script,
    [
      `import { OrvletAcpClient } from ${JSON.stringify(join(SDK_DIR, "src", "index.ts"))};`,
      `const client = await OrvletAcpClient.start({ command: [process.execPath, ${JSON.stringify(CLI_BUNDLE)}], cwd: ${JSON.stringify(home.workspace)} });`,
      "console.log(`agent ${client.pid}`);",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  // One process (Node with the tsx loader), so SIGKILL ends exactly the program that started the agent.
  const loader = pathToFileURL(join(SDK_DIR, "..", "..", "node_modules", "tsx", "dist", "loader.mjs")).href;
  const parent = spawn(process.execPath, ["--import", loader, script], { env: home.env, stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  parent.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const started = Date.now();
  while (!/agent (\d+)/u.test(output)) {
    if (Date.now() - started > 60_000) throw new Error(`the SDK did not start the agent: ${output}`);
    await new Promise((done) => setTimeout(done, 100));
  }
  const agentPid = Number(/agent (\d+)/u.exec(output)![1]);
  assert.doesNotThrow(() => process.kill(agentPid, 0));
  parent.kill("SIGKILL");
  const deadline = Date.now() + 15_000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 200));
    try {
      process.kill(agentPid, 0);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "the agent process ended with its parent");
});

test("the package compiles and its build output loads", { timeout: 120_000 }, async () => {
  const out = await mkdtemp(join(tmpdir(), "orvlet-sdk-build-"));
  try {
    const tsc = join(SDK_DIR, "..", "..", "node_modules", "typescript", "bin", "tsc");
    await exec(process.execPath, [tsc, "-p", join(SDK_DIR, "tsconfig.json"), "--outDir", out]);
    const built = (await import(join(out, "index.js"))) as Record<string, unknown>;
    assert.equal(typeof built.OrvletAcpClient, "function");
    assert.equal(typeof built.OrvletServeClient, "function");
    assert.ok(existsSync(join(out, "index.d.ts")), "type declarations are emitted");
    const manifest = JSON.parse(await readFile(join(SDK_DIR, "package.json"), "utf8")) as { dependencies?: unknown; license: string };
    assert.equal(manifest.dependencies, undefined, "no runtime dependencies");
    assert.equal(manifest.license, "Apache-2.0");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

for (const [label, line] of [
  ["malformed JSON", "PRIVATE_INPUT_NOT_FOR_ERRORS{"],
  ["null envelope", "null"],
  ["non-object envelope", "[]"],
  ["wrong JSON-RPC version", JSON.stringify({ jsonrpc: "1.0", id: 2, result: {} })],
  ["malformed update", JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: null })],
  ["malformed permission", JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/request_permission", params: { sessionId: "session-1", toolCall: {}, options: [null] } })],
  ["malformed permission title", JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/request_permission", params: { sessionId: "session-1", toolCall: {toolCallId:"call-1", title:{toString:null}}, options: [{optionId:"once",name:"Allow once",kind:"allow_once"}] } })],
  ["malformed permission kind", JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/request_permission", params: { sessionId: "session-1", toolCall: {toolCallId:"call-1", kind:{toString:null}}, options: [{optionId:"once",name:"Allow once",kind:"allow_once"}] } })],
  ["ambiguous response", JSON.stringify({ jsonrpc: "2.0", id: 2, result: {}, error: { code: 1, message: "x" } })],
] as const) {
  test(`SDK consumer survives ${label} and closes its child`, { timeout: 15000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-protocol-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const agentScript = join(dir, "fake-agent.mjs");
    const receipt = join(dir, "closed.txt");
    await writeFile(agentScript, [
      'import { createInterface } from "node:readline";',
      'import { writeFile } from "node:fs/promises";',
      'const input = createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'for await (const line of input) {',
      '  const message = JSON.parse(line);',
      '  if (message.method === "initialize") process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:message.id,result:{protocolVersion:1}}) + "\\n");',
      `  else process.stdout.write(${JSON.stringify(line)} + "\\n");`,
      '}',
      'await writeFile(process.argv[2], "closed");',
    ].join("\n"));
    const client = await OrvletAcpClient.start({ command: [process.execPath, agentScript, receipt] });
    t.after(() => client.close());
    await assert.rejects(client.newSession({ cwd: dir }), (error: unknown) => {
      assert.ok(error instanceof OrvletAcpError);
      assert.equal(error.code, -32600);
      assert.equal(error.message, "The agent sent an invalid ACP message.");
      return true;
    });
    await Promise.all([client.close(), client.close()]);
    assert.equal(await readFile(receipt, "utf8"), "closed");
    await assert.rejects(client.listSessions(dir), (error: unknown) => error instanceof OrvletAcpError && error.code === -32600);
  });
}

test("a rejected initialization closes the existing child before start rejects", { timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-init-rejected-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-agent.mjs");
  const receipt = join(dir, "closed.txt");
  await writeFile(script, [
    'import { createInterface } from "node:readline";',
    'import { writeFile } from "node:fs/promises";',
    'for await (const line of createInterface({input:process.stdin})) {',
    ' const request = JSON.parse(line);',
    ' process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,error:{code:-32000,message:"Initialization refused"}}) + "\\n");',
    '}',
    'await writeFile(process.argv[2], "closed");',
  ].join("\n"));
  await assert.rejects(OrvletAcpClient.start({ command: [process.execPath, script, receipt] }), (error: unknown) => {
    assert.ok(error instanceof OrvletAcpError);
    assert.equal(error.code, -32000);
    return true;
  });
  assert.equal(await readFile(receipt, "utf8"), "closed");
});

for (const [failure, invalidLine] of [
  ["invalid ACP", "PRIVATE_MALFORMED_OUTPUT{"],
  ["duplicate active permission id", JSON.stringify({jsonrpc:"2.0",id:42,method:"session/request_permission",params:{sessionId:"session-1",toolCall:{toolCallId:"call-2",title:"Another write"},options:[{optionId:"once",name:"Allow once",kind:"allow_once"}]}})],
] as const) {
test(`${failure} aborts a pending approval and never sends a late decision`, { timeout: 15000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-sdk-protocol-permission-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "fake-agent.mjs");
  const receipt = join(dir, "receipt.json");
  await writeFile(script, [
    'import { createInterface } from "node:readline";',
    'import { writeFile } from "node:fs/promises";',
    'const input = createInterface({input:process.stdin});',
    'const send = value => process.stdout.write(JSON.stringify(value) + "\\n");',
    'let permissionResponse = false;',
    'for await (const line of input) {',
    ' const request = JSON.parse(line);',
    ' if (request.method === "initialize") send({jsonrpc:"2.0",id:request.id,result:{protocolVersion:1}});',
    ' else if (request.method === "session/prompt") send({jsonrpc:"2.0",id:42,method:"session/request_permission",params:{sessionId:"session-1",toolCall:{toolCallId:"call-1",title:"Write"},options:[{optionId:"once",name:"Allow once",kind:"allow_once"}]}});',
    ` else if (request.method === "session/list") process.stdout.write(${JSON.stringify(invalidLine)} + "\\n");`,
    ' else if (request.id === 42) permissionResponse = true;',
    '}',
    'await writeFile(process.argv[2], JSON.stringify({permissionResponse}));',
  ].join("\n"));
  let started!: () => void;
  const handlerStarted = new Promise<void>(resolve => { started = resolve; });
  let signal: AbortSignal | undefined;
  const client = await OrvletAcpClient.start({
    command: [process.execPath, script, receipt],
    approvalHandler: request => {
      signal = request.signal;
      started();
      return new Promise(resolve => request.signal.addEventListener("abort", () => resolve("once"), {once:true}));
    },
  });
  t.after(() => client.close());
  const prompt = client.prompt("session-1", "Permission pending");
  const rejectedPrompt = assert.rejects(prompt, (error: unknown) => error instanceof OrvletAcpError && error.code === -32600);
  await handlerStarted;
  await assert.rejects(client.listSessions(dir), (error: unknown) => error instanceof OrvletAcpError && error.code === -32600);
  await rejectedPrompt;
  assert.equal(signal?.aborted, true);
  await client.close();
  assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), {permissionResponse:false});
});

}
