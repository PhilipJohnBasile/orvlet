// Run with: pnpm exec tsx --test tests/headless-server-socket.test.ts (needs the built CLI bundle).
// specs/headless-server.md: the Unix-socket JSON-RPC API, `orvlet api`, a supervised sidecar that
// creates a run and posts into it through the API (restarted after it crashes), and a routine.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  runCli,
  runEvents,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

let model: FakeModel;
let home: TestHome;
let serve: RunningServe;
let owner: string;
let socketPath: string;

const SIDECAR = `
const { connect } = require("node:net");
const { readFileSync, writeFileSync, existsSync } = require("node:fs");
const counter = process.argv[2];
const count = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(count));
if (count > 1) { console.log("second start"); setInterval(() => {}, 1000); return; }
const socket = connect(process.env.ORVLET_SERVE_SOCKET);
let buffer = ""; let id = 0; const waiting = new Map(); const events = [];
socket.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const message = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
    if (message.method === "run.event") { events.push(message.params.event); continue; }
    waiting.get(message.id)?.(message); waiting.delete(message.id);
  }
});
const call = (method, params) => new Promise((done) => { id += 1; waiting.set(id, done); socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"); });
const turns = () => events.filter((event) => event.type === "turn_end").length;
const until = async (check) => { while (!check()) await new Promise((done) => setTimeout(done, 50)); };
(async () => {
  const auth = await call("auth", { token: process.env.ORVLET_SERVE_TOKEN });
  const started = await call("runs.start", { agentId: "default", prompt: "From the sidecar", cwd: process.argv[3] });
  const runId = started.result.run.id;
  await call("runs.subscribe", { runId });
  await until(() => turns() >= 1);
  await call("runs.send", { runId, text: "Second from the sidecar", grant: started.result.grant });
  await until(() => turns() >= 2);
  const restart = await call("sidecars.restart", { name: "poster" });
  writeFileSync(process.argv[4], JSON.stringify({ role: auth.result.role, runId, restartError: restart.error }));
  console.log("posted");
  process.exit(3);
})();
`;

before(async () => {
  if (!cliBundleAvailable) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sock-");
  const script = join(home.home, "sidecar.cjs");
  await writeFile(script, SIDECAR);
  const serveDir = join(home.home, ".orvlet", "cli", "serve");
  await import("node:fs/promises").then((fs) => fs.mkdir(serveDir, { recursive: true, mode: 0o700 }));
  await writeFile(
    join(serveDir, "serve.json"),
    JSON.stringify({
      version: 1,
      sidecars: [
        {
          name: "poster",
          command: process.execPath,
          args: [script, join(home.home, "count.txt"), home.workspace, join(home.home, "sidecar-result.json")],
          restart: "on-failure",
          maxRestarts: 3,
          role: "start",
        },
      ],
      routines: [{ name: "tick", schedule: { cron: "* * * * *" }, agent: "default", cwd: home.workspace, prompt: "Routine prompt", mode: "plan" }],
    }),
  );
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  owner = await ownerToken(home.home);
  socketPath = JSON.parse(await readFile(join(serveDir, "server.json"), "utf8")).socket;
});

after(async () => {
  if (!cliBundleAvailable) return;
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

const skip = !cliBundleAvailable;

function rawSocket(lines: string[]): Promise<Array<Record<string, any>>> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const replies: Array<Record<string, any>> = [];
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        replies.push(JSON.parse(buffer.slice(0, index)));
        buffer = buffer.slice(index + 1);
      }
      if (replies.length >= lines.length) {
        socket.end();
        resolve(replies);
      }
    });
    socket.on("connect", () => socket.write(lines.map((line) => `${line}\n`).join("")));
  });
}

test("the socket needs auth first and reports JSON-RPC errors", { skip, timeout: 30_000 }, async () => {
  const replies = await rawSocket([
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "runs.list" }),
    "{not json",
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "auth", params: { token: owner } }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "no.such.method" }),
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "agents.list" }),
  ]);
  const byId = (id: number | null) => replies.find((reply) => reply.id === id);
  assert.equal(byId(1)?.error.code, -32001);
  assert.equal(byId(null)?.error.code, -32700);
  assert.equal(byId(2)?.result.role, "admin");
  assert.equal(byId(3)?.error.code, -32601);
  assert.ok(byId(4)?.result.agents.length >= 4);
});

test("a sidecar creates a run, posts into it, is refused admin actions, and is restarted after it crashes", { skip, timeout: 180_000 }, async () => {
  const result = await waitFor(async () => JSON.parse(await readFile(join(home.home, "sidecar-result.json"), "utf8").catch(() => "null")), 120_000, "sidecar result");
  assert.equal(result.role, "start");
  assert.equal(result.restartError.code, -32003, "a start-role sidecar cannot restart sidecars");
  const events = await runEvents(serve, owner, result.runId);
  const messages = events.filter((event) => event.type === "user_message").map((event) => event.data.text);
  assert.deepEqual(messages, ["From the sidecar", "Second from the sidecar"]);
  const run = (await api(serve, owner, "GET", `/v1/runs/${result.runId}`)).body.run;
  assert.equal(run.owner.name, "sidecar:poster");
  assert.ok(model.turnRequests.some((body) => JSON.stringify(body.messages).includes("Second from the sidecar")), "the model saw the posted message");

  const sidecar = await waitFor(async () => {
    const list = (await api(serve, owner, "GET", "/v1/sidecars")).body.sidecars as Array<{ status: string; restarts: number; pid?: number }>;
    return list[0]!.restarts >= 1 && list[0]!.status === "running" ? list[0] : undefined;
  }, 30_000, "sidecar restart");
  const logs = (await api(serve, owner, "GET", "/v1/sidecars/poster/logs")).body.lines as string[];
  assert.ok(logs.some((line) => line.includes("stdout: posted")), logs.join("\n"));
  assert.ok(logs.some((line) => line.includes("exited (code 3)")), logs.join("\n"));
  await waitFor(async () => ((await api(serve, owner, "GET", "/v1/sidecars/poster/logs")).body.lines as string[]).some((line) => line.includes("second start")) || undefined, 30_000, "second start");
  const restarted = await api(serve, owner, "POST", "/v1/sidecars/poster/restart");
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.ok(sidecar.pid);
});

test("a cron routine starts a run owned by the routine", { skip, timeout: 120_000 }, async () => {
  const routineRun = await waitFor(async () => {
    const runs = (await api(serve, owner, "GET", "/v1/runs")).body.runs as Array<{ id: string; owner: { name: string }; mode: string }>;
    return runs.find((run) => run.owner.name === "routine:tick");
  }, 90_000, "routine run");
  assert.equal(routineRun.mode, "plan");
  const events = await waitFor(async () => {
    const list = await runEvents(serve, owner, routineRun.id);
    return list.some((event) => event.type === "turn_end") ? list : undefined;
  }, 90_000, "routine turn");
  assert.equal(events.find((event) => event.type === "user_message")?.data.text, "Routine prompt");
});

test("`orvlet api` calls the socket with the owner token", { skip, timeout: 60_000 }, async () => {
  const listed = await runCli(["api", "runs.list"], { env: home.env, cwd: home.workspace });
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(JSON.parse(listed.stdout).runs.length >= 2);
  const bad = await runCli(["api", "runs.get", "{\"runId\":\"nope\"}"], { env: home.env, cwd: home.workspace });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /No run nope/u);
});

test("stopping the server stops the sidecar's process group", { skip, timeout: 60_000 }, async () => {
  const list = (await api(serve, owner, "GET", "/v1/sidecars")).body.sidecars as Array<{ pid?: number }>;
  const pid = list[0]!.pid!;
  assert.doesNotThrow(() => process.kill(pid, 0));
  await serve.stop();
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return undefined;
    } catch {
      return true;
    }
  }, 15_000, "sidecar exit");
});
