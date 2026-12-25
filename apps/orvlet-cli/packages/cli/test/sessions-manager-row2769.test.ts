// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/sessions-manager-row2769.test.ts
// specs/background-sessions-manager.md: list/peek/logs/stop/respawn/rm by a partial name against a fake
// `orvlet serve` socket (JSON-RPC, one object per line), through the real ServeSocketClient.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { ServeSocketClient } from "../src/serve/api-command.ts";
import { renderLog, runSessionsManager, sessionName } from "../src/sessions-manager-command.ts";

const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
let server: Server;
let dir: string;
let socketPath: string;
let attachListCalls = 0;
let attachMode = false;
const runs = [
  { id: "run_aaaa111111", agentId: "docs", cwd: "/w", mode: "build", status: "running", updatedAt: "t" },
  { id: "run_bbbb222222", agentId: "docs", cwd: "/w", mode: "build", status: "idle", updatedAt: "t" },
  { id: "run_cccc333333", agentId: "tests", cwd: "/w", mode: "edit", status: "closed", updatedAt: "t" },
];
const events: Record<string, unknown[]> = {
  run_aaaa111111: [
    { seq: 1, type: "user_message", at: "t", data: { text: "Build the docs site" } },
    { seq: 2, type: "agent_message_chunk", at: "t", data: { text: "Working " } },
    { seq: 3, type: "agent_message_chunk", at: "t", data: { text: "on it." } },
  ],
  run_bbbb222222: [{ seq: 1, type: "user_message", at: "t", data: { text: "Lint markdown" } }],
  run_cccc333333: [{ seq: 1, type: "user_message", at: "t", data: { text: "Run API tests" } }],
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "sess2769-"));
  socketPath = join(dir, "s.sock");
  server = createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const msg = JSON.parse(buf.slice(0, i)) as { id: number; method: string; params: Record<string, unknown> };
        buf = buf.slice(i + 1);
        calls.push({ method: msg.method, params: msg.params });
        let result: unknown = {};
        if (msg.method === "runs.list") {
          attachListCalls += 1;
          // While attached, the first poll still sees the run live and the second sees it closed.
          result = { runs: attachMode && attachListCalls >= 3 ? runs.map((r) => (r.id === "run_aaaa111111" ? { ...r, status: "closed" } : r)) : runs };
        } else if (msg.method === "runs.events") {
          const all = (events[String(msg.params.runId)] ?? []) as Array<{ seq: number }>;
          const late = attachMode && Number(msg.params.after ?? 0) >= 3 && msg.params.runId === "run_aaaa111111" ? [{ seq: 4, type: "agent_message_chunk", at: "t", data: { text: "Done: docs built." } }] : [];
          result = { events: [...all, ...late].filter((event) => event.seq > Number(msg.params.after ?? 0)) };
        }
        else if (msg.method === "runs.grant") result = { grant: "g1" };
        else if (msg.method === "runs.start") result = { run: { ...runs[0], id: "run_new999999" } };
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});
after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

async function run(op: Parameters<typeof runSessionsManager>[0], args: string[], options?: { pollMs?: number }) {
  calls.length = 0;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let outText = "";
  let errText = "";
  stdout.on("data", (chunk: Buffer) => (outText += chunk.toString()));
  stderr.on("data", (chunk: Buffer) => (errText += chunk.toString()));
  const client = await ServeSocketClient.connect(socketPath);
  let code: number;
  try {
    code = await runSessionsManager(op, args, client, { stdout, stderr }, options);
  } finally {
    client.close();
  }
  await new Promise((resolve) => setImmediate(resolve));
  return { code, out: outText, err: errText, methods: calls.map((c) => c.method) };
}

test("list shows state, hides closed unless --all, and filters by task text", async () => {
  const all = await run("list", []);
  assert.match(all.out, /docs-111111\trunning/);
  assert.doesNotMatch(all.out, /tests-333333/);
  assert.match((await run("list", ["--all"])).out, /tests-333333\tfinished/);
  const filtered = await run("list", ["--filter", "lint"]);
  assert.match(filtered.out, /docs-222222/);
  assert.doesNotMatch(filtered.out, /docs-111111/);
});

test("peek and logs read the latest output without changing anything", async () => {
  const peek = await run("peek", ["111111"]);
  assert.equal(peek.code, 0);
  assert.match(peek.out, /agent: Working on it\./);
  assert.ok(!peek.methods.includes("runs.cancel") && !peek.methods.includes("runs.close"));
  const logs = await run("logs", ["docs-111"]);
  assert.match(logs.out, /user: Build the docs site/);
});

test("an ambiguous partial name is refused and nothing is changed", async () => {
  const r = await run("stop", ["docs"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /ambiguous/);
  assert.deepEqual(r.methods.filter((m) => ["runs.cancel", "runs.close", "runs.start", "runs.grant"].includes(m)), []);
});

test("stop, rm and respawn go through the server's run methods", async () => {
  const stop = await run("stop", ["docs-1111"]);
  assert.equal(stop.code, 0);
  assert.deepEqual(stop.methods.filter((m) => m.startsWith("runs.") && m !== "runs.list" && m !== "runs.events"), ["runs.grant", "runs.cancel"]);
  assert.equal(calls.find((c) => c.method === "runs.cancel")?.params.grant, "g1");
  const rm2 = await run("rm", ["docs-2222"]);
  assert.ok(rm2.methods.includes("runs.close"));
  const respawn = await run("respawn", ["docs-1111"]);
  assert.match(respawn.out, /run_new999999/);
  const start = calls.find((c) => c.method === "runs.start");
  assert.equal(start?.params.prompt, "Build the docs site");
  assert.equal(start?.params.agentId, "docs");
  assert.ok(respawn.methods.indexOf("runs.close") < respawn.methods.indexOf("runs.start"));
});

test("stop on a closed session says so", async () => {
  const r = await run("stop", ["tests-3333"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /already finished/);
});

test("name and log rendering", () => {
  assert.equal(sessionName({ id: "run_ab-12cdef", agentId: "x" }), "x-12cdef");
  assert.deepEqual(renderLog([{ seq: 1, type: "tool_call", at: "t", data: { title: "Read file" } }]), ["tool: Read file"]);
});

test("attach prints the log, follows only new events by partial name, ends when the session ends and changes nothing", async () => {
  attachMode = true;
  attachListCalls = 0;
  try {
    const attached = await run("attach", ["docs-1111"], { pollMs: 5 });
    assert.equal(attached.code, 0);
    assert.match(attached.out, /user: Build the docs site/);
    assert.match(attached.out, /agent: Done: docs built\./);
    assert.equal(attached.out.match(/Build the docs site/g)?.length, 1, "earlier output is not printed again");
    assert.match(attached.out, /docs-111111 finished\./);
    assert.ok(attached.methods.includes("runs.events"));
    assert.deepEqual(attached.methods.filter((m) => ["runs.cancel", "runs.close", "runs.start", "runs.grant"].includes(m)), []);
    const ambiguous = await run("attach", ["docs"], { pollMs: 5 });
    assert.equal(ambiguous.code, 2);
    assert.match(ambiguous.err, /ambiguous/);
  } finally {
    attachMode = false;
  }
});
