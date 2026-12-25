// Run with: pnpm exec tsx --test tests/provider-host-control.test.ts
// specs/persistent-provider-hosts.md, "Engine daemon from the command line": control connections to
// the real keeper program with a fake engine (a Node script speaking the engine's control protocol).
// Control connections while a Main is attached, per-connection answers, the method allowlist, no
// engine token on a control connection, wrong tokens and a fifth connection refused, shutdown, and a
// CLI-started keeper that Main detaches from on quit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { attachProviderHost, reattachProviderHost } from "../packages/desktop/src/main/providerHost/providerHostClient.ts";
import {
  connectProviderHostControl,
  findRunningProviderHost,
  type ProviderHostControl,
} from "../packages/shared/src/provider-host/control.ts";
import { MAX_CONTROL_CONNECTIONS } from "../packages/shared/src/provider-host/keeper.ts";
import { processIsAlive, readProviderHostRecord } from "../packages/shared/src/provider-host/record.ts";

const KEEPER_ENTRY = resolve("packages/desktop/src/main/providerHost/providerHostKeeperEntry.ts");
const logger = { info: () => {}, warn: () => {} };
const ENGINE_TOKEN = "e".repeat(64);
const ATTACH_TOKEN = "f".repeat(64);

// Answers every request with its method and parameters, like the keeper test's fake engine.
const FAKE_ENGINE = `
const http = require("node:http");
const readline = require("node:readline");
let token = null;
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "hello") {
    token = message.token;
    const server = http.createServer((request, response) => {
      response.writeHead(request.headers.authorization === "Bearer " + token ? 200 : 401);
      response.end("{}");
    });
    server.listen(0, "127.0.0.1", () => out({ type: "ready", protocol: 1, pid: process.pid, port: server.address().port, version: "fake-2", capabilities: ["openai-chat"] }));
    return;
  }
  if (message.type === "request") out({ type: "response", id: message.id, ok: true, result: { method: message.method, params: message.params ?? null } });
});
lines.on("close", () => process.exit(0));
`;

async function startKeeper(t: TestContext, origin: "app" | "cli") {
  const root = await mkdtemp(join(tmpdir(), "orvlet-control-"));
  const folder = join(root, "run");
  const enginePath = join(root, "fake-engine.cjs");
  await writeFile(enginePath, FAKE_ENGINE);
  const wrapper = join(root, "engine.sh");
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${enginePath}"\n`);
  await chmod(wrapper, 0o700);
  const keeper = spawn(process.execPath, ["--import", "tsx", KEEPER_ENTRY], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const pids = new Set<number>([keeper.pid!]);
  t.after(async () => {
    const record = await readProviderHostRecord(folder).catch(() => ({ kind: "none" as const }));
    if (record.kind === "record") pids.add(record.record.enginePid);
    for (const pid of pids) {
      if (processIsAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Gone.
        }
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const listening = await new Promise<string>((resolveLine, reject) => {
    let buffer = "";
    keeper.stdout.setEncoding("utf8");
    keeper.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.includes("\n")) resolveLine(buffer.slice(0, buffer.indexOf("\n")));
    });
    keeper.once("exit", (code) => reject(new Error(`keeper exited ${code}`)));
    keeper.stdin.end(
      `${JSON.stringify({
        folder,
        executablePath: wrapper,
        engineToken: ENGINE_TOKEN,
        attachToken: ATTACH_TOKEN,
        engineOptions: { idleUnloadSeconds: 900, promptReuse: true },
        idleMinutes: 30,
        origin,
      })}\n`,
    );
  });
  assert.equal(JSON.parse(listening).type, "listening");
  keeper.stdout.destroy();
  keeper.unref();
  const record = await readProviderHostRecord(folder);
  assert.ok(record.kind === "record");
  pids.add(record.record.enginePid);
  return { folder, record: record.record, keeperPid: keeper.pid! };
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((done) => setTimeout(done, 50));
  }
}

test("control connections work beside an attached Main, answer only their own requests and never see the engine token", async (t) => {
  const { folder, record } = await startKeeper(t, "app");
  assert.equal(record.origin, "app");
  const main = await attachProviderHost({ socketPath: record.socketPath, token: record.token, keeperPid: record.keeperPid, logger });
  const control = await connectProviderHostControl({ socketPath: record.socketPath, token: record.token });
  assert.equal(control.info.engine.version, "fake-2");
  assert.equal(control.info.keeper.attached, true);
  assert.equal(control.info.keeper.origin, "app");
  assert.equal(JSON.stringify(control.info).includes(ENGINE_TOKEN), false, "no engine token on a control connection");
  // Both use request id "1"; each gets its own answer.
  const [fromMain, fromControl] = await Promise.all([
    main.request("status"),
    control.request("load", { model: "qwen", contextTokens: 8192 }),
  ]);
  assert.deepEqual(fromMain, { method: "status", params: null });
  assert.deepEqual(fromControl, { method: "load", params: { model: "qwen", contextTokens: 8192 } });
  assert.deepEqual(await control.request("listModels", { refresh: false }), { method: "listModels", params: { refresh: false } });
  // Methods outside the allowlist never reach the engine.
  await assert.rejects(control.request("startDownload", { repository: "x" }), /not available on a control connection/u);
  await assert.rejects(control.request("lanSharingStart", { lan: true }), /not available/u);
  control.close();
  assert.equal((await findRunningProviderHost(folder)).kind, "running");
  await main.stop();
  await waitUntil(() => !processIsAlive(record.keeperPid) && !processIsAlive(record.enginePid));
  assert.equal((await findRunningProviderHost(folder)).kind, "none");
});

test("a wrong token and a fifth control connection are refused; shutdown ends engine and keeper", async (t) => {
  const { folder, record } = await startKeeper(t, "cli");
  await assert.rejects(connectProviderHostControl({ socketPath: record.socketPath, token: "0".repeat(64) }), /unauthorized/u);
  const open: ProviderHostControl[] = [];
  for (let index = 0; index < MAX_CONTROL_CONNECTIONS; index += 1) {
    open.push(await connectProviderHostControl({ socketPath: record.socketPath, token: record.token }));
  }
  await assert.rejects(connectProviderHostControl({ socketPath: record.socketPath, token: record.token }), /busy/u);
  assert.equal(open[0]!.info.keeper.origin, "cli");
  assert.equal(open[0]!.info.keeper.attached, false);
  open[0]!.shutdown();
  await Promise.all(open.map((control) => control.closed));
  await waitUntil(() => !processIsAlive(record.keeperPid) && !processIsAlive(record.enginePid));
  assert.equal((await readProviderHostRecord(folder)).kind, "none");
});

test("Main reattaches a CLI-started daemon and detaches from it on quit instead of ending it", async (t) => {
  const { folder, record } = await startKeeper(t, "cli");
  assert.equal(record.origin, "cli");
  const reattached = await reattachProviderHost({ folder, logger, verify: async () => true });
  assert.ok(reattached);
  assert.equal(reattached.keepOnQuit, true);
  await reattached.detach();
  assert.ok(processIsAlive(record.enginePid), "the daemon's engine keeps running");
  assert.equal((await findRunningProviderHost(folder)).kind, "running");
  const control = await connectProviderHostControl({ socketPath: record.socketPath, token: record.token });
  assert.equal(control.info.keeper.attached, false);
  control.shutdown();
  await control.closed;
  await waitUntil(() => !processIsAlive(record.keeperPid) && !processIsAlive(record.enginePid));
});
