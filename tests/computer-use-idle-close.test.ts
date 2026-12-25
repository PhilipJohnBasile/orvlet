import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once, EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";

// CPU-only child: no AppKit, clipboard, app, model, provider or native helper is loaded.
const SCRIPT = `
const readline = require('node:readline');
const lines = readline.createInterface({input:process.stdin});let held;let releaseRequested=false;
const response=(id)=>process.stdout.write(JSON.stringify({type:'response',id,ok:true,result:{pong:true}})+'\\n');
process.stdout.write(JSON.stringify({type:'ready',protocolVersion:6,helperVersion:'test',osVersion:'0'})+'\\n');
lines.on('line',line=>{const r=JSON.parse(line);if(r.method==='hold'){if(releaseRequested)response(r.id);else held=r.id;}else if(r.method==='releaseForTest'){releaseRequested=true;if(held!==undefined)response(held);held=undefined;}else response(r.id);});
lines.on('close',()=>{process.stdout.write('idle-tail\\n');process.stderr.write('idle-stderr-tail\\n');setTimeout(()=>process.exit(Number(process.env.TEST_EXIT_CODE||0)),80);});
`;
function ownedClient(t: TestContext, exitCode = 0, messages: string[] = [], throwingLogger = false) {
  const children: ChildProcessWithoutNullStreams[] = [];
  const observed: { code: number | null; signal: NodeJS.Signals | null; close: boolean }[] = [];
  const client = createComputerUseHelperClient({
    executablePath: process.execPath,
    logger: { info(message) { messages.push(message); if (throwingLogger && message.includes("helper-correlation")) throw new Error("private sink failure"); }, warn() {} },
    spawnProcess: () => {
      const child = spawn(process.execPath, ["-e", SCRIPT], {
        stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TEST_EXIT_CODE: String(exitCode) },
      });
      children.push(child);
      child.once("close", (code, signal) => observed.push({ code, signal, close: true }));
      return child;
    },
  });
  // Always retain/read/join the controlled child. Failure cleanup uses EOF, never a signal.
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close");
        child.stdin.end();
        await closed;
      }
    }
  });
  return { client, children, observed };
}

test("idle close waits for child close and both reader EOFs without a signal", async (t) => {
  const { client, children, observed } = ownedClient(t);
  await client.request("ping", {});
  const child = children[0]!;
  let resolved = false;
  const closing = client.closeIdle().then((result) => { resolved = true; return result; });
  await new Promise<void>((resolve) => setTimeout(resolve, 15));
  assert.equal(resolved, false, "stdin EOF is not an exit receipt");
  await assert.rejects(client.request("ping", {}), { code: "helper_unavailable" });
  assert.equal(await closing, "closed");
  assert.equal(await client.closeIdle(), "closed", "idempotent closure shares the settled witness");
  assert.deepEqual(observed, [{ code: 0, signal: null, close: true }]);
  assert.equal(child.stdout.readableEnded, true);
  assert.equal(child.stderr.readableEnded, true);
  assert.equal(children.length, 1, "closing must never acquire another helper");
});

test("idle close refuses admitted/queued work without closing stdin or killing it", async (t) => {
  const { client, children, observed } = ownedClient(t);
  const held = client.request("hold", {});
  const queued = client.request("ping", {});
  assert.equal(await client.closeIdle(), "busy", "ready-waiting callers already count as admitted");
  const child = children[0]!;
  assert.equal(child.stdin.writableEnded, false);
  assert.equal(child.exitCode, null);
  // This test-only helper command releases its controlled request; no real protocol is bypassed.
  child.stdin.write(JSON.stringify({ id: 99999, method: "releaseForTest", params: {} }) + "\n");
  await held; await queued;
  assert.equal(await client.closeIdle(), "closed");
  assert.deepEqual(observed, [{ code: 0, signal: null, close: true }]);
});

test("nonzero idle EOF exit refuses qualification without a forced fallback", async (t) => {
  const { client, children, observed } = ownedClient(t, 7);
  await client.request("ping", {});
  await assert.rejects(client.closeIdle(), { code: "helper_unavailable" });
  assert.deepEqual(observed, [{ code: 7, signal: null, close: true }]);
  assert.equal(children[0]!.stdout.readableEnded, true);
  assert.equal(children[0]!.stderr.readableEnded, true);
});

test("a never-started client reports absence separately and refuses new admission", async (t) => {
  const { client, children } = ownedClient(t);
  assert.equal(await client.closeIdle(), "absent");
  await assert.rejects(client.request("ping", {}), { code: "helper_unavailable" });
  assert.equal(children.length, 0);
});

test("controller normal disposal awaits idle client EOF and prevents recreation", async (t) => {
  const { client, children, observed } = ownedClient(t);
  await client.request("ping", {});
  let acquired = 0;
  const controller = createComputerUseController({
    platform: "darwin", darwinMajorVersion: 27, helperPath: "/controlled-test-only",
    createHelper: () => { acquired += 1; return client; },
    hostProcessIds: [], hostBundleIds: [], indicator: { show() {}, hide() {} },
    onStatusChanged() {}, logger: { info() {}, warn() {} },
  });
  await controller.getStatus();
  await controller.dispose();
  assert.deepEqual(observed, [{ code: 0, signal: null, close: true }]);
  await controller.getStatus();
  assert.equal(acquired, 1);
  assert.equal(children.length, 1);
});


test("helper correlation joins fragmented phases to an immutable role and unique start ordinal", async (t) => {
  const messages: string[] = [];
  const first = ownedClient(t, 0, messages);
  const second = ownedClient(t, 0, messages);
  first.client.setDiagnosticRole?.("agent");
  second.client.setDiagnosticRole?.("preview");
  await first.client.request("ping", { private: "caller-secret" });
  await second.client.request("ping", {});
  const child = first.children[0]!;
  child.stderr.emit("data", Buffer.from("[computer-use] phase request=1 stage=im"));
  child.stderr.emit("data", Buffer.from("age boundary=begin elapsedMs=4\n"));
  child.stderr.emit("data", Buffer.from("[computer-use] phase request=1 stage=image boundary=end elapsedMs=5 secret=private-title\n"));
  child.stderr.emit("data", Buffer.from("x".repeat(300) + "\n[computer-use] phase request=1 stage=image boundary=end elapsedMs=6\n"));
  first.client.setDiagnosticRole?.("preview");
  await first.client.request("ping", {});
  await first.client.closeIdle();
  await second.client.closeIdle();
  const records = messages.filter((line) => line.includes("helper-correlation"));
  const grammar = /^\[computer-use\] helper-correlation role=(agent|preview|unassigned) instance=(\d+) request=(\d+) (?:event=(dispatch|settled|timeout)|stage=(request|window|content|image|jpeg|tree) boundary=(begin|end) elapsedMs=\d+) monotonicMs=\d+$/u;
  assert.ok(records.length >= 8);
  for (const line of records) assert.match(line, grammar);
  const agent = records.filter((line) => line.includes("role=agent"));
  const preview = records.filter((line) => line.includes("role=preview"));
  assert.equal(new Set(agent.map((line) => grammar.exec(line)![2])).size, 1);
  assert.equal(new Set(preview.map((line) => grammar.exec(line)![2])).size, 1);
  assert.notEqual(grammar.exec(agent[0]!)![2], grammar.exec(preview[0]!)![2]);
  assert.equal(records.filter((line) => line.includes("stage=image")).length, 2);
  assert.ok(agent.some((line) => line.includes("request=2 event=dispatch")), "role stays immutable after first admission");
  assert.ok(records.every((line) => !/private|secret|caller|ping|pid|title/iu.test(line)));
});

test("diagnostic logger failure leaves helper reply and ordinary idle close unchanged", async (t) => {
  const { client, observed } = ownedClient(t, 0, [], true);
  client.setDiagnosticRole?.("agent");
  assert.deepEqual(await client.request("ping", { private: "not logged" }), { pong: true });
  assert.equal(await client.closeIdle(), "closed");
  assert.deepEqual(observed, [{ code: 0, signal: null, close: true }]);
});


test("timeout diagnostics settle the old instance and restart correlation without logging caller data", async () => {
  const messages: string[] = [];
  const children: ChildProcessWithoutNullStreams[] = [];
  const client = createComputerUseHelperClient({
    executablePath: "/not-executed",
    logger: { info(line) { messages.push(line); }, warn() {} },
    spawnProcess() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
        kill(signal: NodeJS.Signals) {
          child.signalCode = signal;
          queueMicrotask(() => { child.emit("exit", null, signal); child.stdout.end(); child.stderr.end(); child.emit("close", null, signal); });
          return true;
        },
      });
      child.stdin.on("data", (chunk: Buffer) => {
        const command = JSON.parse(chunk.toString()) as { id: number; method: string };
        if (command.method !== "hold") child.stdout.write(JSON.stringify({ type: "response", id: command.id, ok: true, result: { pong: true } }) + "\n");
      });
      child.stdin.on("finish", () => {
        child.exitCode = 0;
        child.stdout.end(); child.stderr.end(); child.emit("exit", 0, null);
        setImmediate(() => child.emit("close", 0, null));
      });
      queueMicrotask(() => child.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 6 }) + "\n"));
      children.push(child as unknown as ChildProcessWithoutNullStreams);
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });
  client.setDiagnosticRole?.("preview");
  await assert.rejects(client.request("hold", { private: "secret" }, { timeoutMs: 20 }), { code: "timeout" });
  assert.deepEqual(await client.request("ping", {}), { pong: true });
  await client.closeIdle();
  assert.equal(children.length, 2);
  const records = messages.filter((line) => line.includes("helper-correlation"));
  const first = records.filter((line) => line.includes("request=1 "));
  assert.deepEqual(first.map((line) => /event=(\w+)/u.exec(line)![1]), ["dispatch", "timeout", "settled"]);
  const second = records.filter((line) => line.includes("request=2 "));
  assert.deepEqual(second.map((line) => /event=(\w+)/u.exec(line)![1]), ["dispatch", "settled"]);
  assert.notEqual(/instance=(\d+)/u.exec(first[0]!)![1], /instance=(\d+)/u.exec(second[0]!)![1]);
  assert.ok(records.every((line) => line.includes("role=preview") && !/secret|hold|ping|private/iu.test(line)));
});
