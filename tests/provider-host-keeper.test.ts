// Run with: pnpm exec tsx --test tests/provider-host-keeper.test.ts
// specs/persistent-provider-hosts.md: a fake engine (a Node script speaking the engine's control
// protocol and a token-checked loopback /v1/models) kept by the real keeper program. Start, relay,
// detach and reattach, wrong token and busy refusals, the idle timeout, End all, unsafe records,
// and no process left behind.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  attachProviderHost,
  endAllProviderHosts,
  isProviderHostKeeperProcess,
  reattachProviderHost,
  startProviderHost,
  type KeptEngineProcess,
} from "../packages/desktop/src/main/providerHost/providerHostClient.ts";
import { connectProviderHostControl } from "../packages/shared/src/provider-host/control.ts";
import { processIsAlive, readProviderHostRecord } from "../packages/desktop/src/main/providerHost/providerHostRecord.ts";

const KEEPER_ENTRY = resolve("packages/desktop/src/main/providerHost/providerHostKeeperEntry.ts");
const logger = { info: () => {}, warn: () => {} };

const FAKE_ENGINE = `
const http = require("node:http");
const readline = require("node:readline");
let token = null;
const STATUS = {
  state: "loading", loadingModel: "m",
  memory: { budgetBytes: 1, availableBytes: 1, reservedBytes: 0, mlxActiveBytes: 0, mlxCacheBytes: 0, mlxPeakBytes: 0, physicalBytes: 1 },
  conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
  requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
};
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
    server.listen(0, "127.0.0.1", () => out({ type: "ready", protocol: 1, pid: process.pid, port: server.address().port, version: "fake-1", capabilities: ["openai-chat"] }));
    return;
  }
  if (message.type === "request") {
    if (message.method === "load") out({ type: "event", event: "status", status: STATUS });
    out({ type: "response", id: message.id, ok: true, result: { method: message.method, params: message.params ?? null } });
  }
});
lines.on("close", () => process.exit(0));
`;

async function setUp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-keeper-"));
  const folder = join(root, "run");
  const enginePath = join(root, "fake-engine.cjs");
  await writeFile(enginePath, FAKE_ENGINE);
  const pids = new Set<number>();
  t.after(async () => {
    // Nothing may be left behind, whatever a test did.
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
  return { folder, enginePath, pids };
}

// The keeper runs the engine as an executable without arguments, like the real engine binary, so
// the fake engine is started through a small shell script that execs Node with it.
async function withEngineWrapper(t: TestContext) {
  const context = await setUp(t);
  const wrapper = join(context.folder, "..", "engine.sh");
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${context.enginePath}"\n`);
  await chmod(wrapper, 0o700);
  const start = async (idleMs?: number): Promise<KeptEngineProcess> => {
    const kept = await startProviderHost({
      command: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY], env: { ...process.env } },
      folder: context.folder,
      executablePath: wrapper,
      engineToken: "a".repeat(64),
      engineOptions: { idleUnloadSeconds: 900, promptReuse: true },
      idleMinutes: 30,
      ...(idleMs ? { idleMs } : {}),
      logger,
      startTimeoutMs: 20_000,
    });
    context.pids.add(kept.pid);
    context.pids.add(kept.keeperPid);
    return kept;
  };
  return { ...context, start };
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((done) => setTimeout(done, 50));
  }
}

test("start through the keeper, relay requests and events, private record without the engine token", async (t) => {
  const { start, folder } = await withEngineWrapper(t);
  const kept = await start();
  assert.equal(kept.version, "fake-1");
  assert.equal(kept.accessToken, "a".repeat(64));
  const statuses: unknown[] = [];
  kept.onStatus((status) => statuses.push(status));
  assert.deepEqual(await kept.request("load", { model: "m" }), { method: "load", params: { model: "m" } });
  await waitUntil(() => statuses.length === 1);
  const folderMode = (await stat(folder)).mode & 0o777;
  assert.equal(folderMode, 0o700);
  const record = await readProviderHostRecord(folder);
  assert.equal(record.kind, "record");
  assert.ok(record.kind === "record");
  assert.equal((await stat(join(folder, "engine.json"))).mode & 0o777, 0o600);
  assert.equal(record.record.enginePid, kept.pid);
  assert.equal(record.record.keeperPid, kept.keeperPid);
  const raw = await readFile(join(folder, "engine.json"), "utf8");
  assert.equal(raw.includes("a".repeat(64)), false, "the engine token is never written to disk");
  await kept.stop();
  await waitUntil(() => !processIsAlive(kept.pid) && !processIsAlive(kept.keeperPid));
  assert.equal((await readProviderHostRecord(folder)).kind, "none");
});

test("detach and reattach: the same engine, port and token; wrong tokens and a second Main are refused", async (t) => {
  const { start, folder } = await withEngineWrapper(t);
  const first = await start();
  const record = await readProviderHostRecord(folder);
  assert.ok(record.kind === "record");
  // A second Main while one is attached is refused.
  await assert.rejects(
    attachProviderHost({ socketPath: record.record.socketPath, token: record.record.token, keeperPid: record.record.keeperPid, logger }),
    /busy/u,
  );
  await first.detach();
  assert.ok(processIsAlive(first.pid), "the engine keeps running after detach");
  await assert.rejects(
    attachProviderHost({ socketPath: record.record.socketPath, token: "b".repeat(64), keeperPid: record.record.keeperPid, logger }),
    /unauthorized/u,
  );
  const again = await reattachProviderHost({ folder, logger });
  assert.ok(again, "reattached");
  assert.equal(again.pid, first.pid);
  assert.equal(again.port, first.port);
  assert.equal(again.accessToken, first.accessToken);
  assert.deepEqual(await again.request("status"), { method: "status", params: null });
  await again.stop();
  await waitUntil(() => !processIsAlive(first.pid) && !processIsAlive(first.keeperPid));
});

test("the idle timeout ends engine and keeper and removes the record", async (t) => {
  const { start, folder } = await withEngineWrapper(t);
  const kept = await start(400);
  await kept.detach();
  await waitUntil(() => !processIsAlive(kept.pid) && !processIsAlive(kept.keeperPid));
  assert.equal((await readProviderHostRecord(folder)).kind, "none");
  assert.equal(await reattachProviderHost({ folder, logger }), null);
});

test("End all ends a detached keeper; an unsafe record is ignored and removed", async (t) => {
  const { start, folder } = await withEngineWrapper(t);
  const kept = await start();
  await kept.detach();
  assert.equal(await endAllProviderHosts({ folder, logger }), 1);
  await waitUntil(() => !processIsAlive(kept.pid) && !processIsAlive(kept.keeperPid));
  assert.equal(await endAllProviderHosts({ folder, logger }), 0);

  const second = await start();
  await second.detach();
  await chmod(join(folder, "engine.json"), 0o644);
  const warnings: string[] = [];
  assert.equal(await reattachProviderHost({ folder, logger: { info: () => {}, warn: (message) => warnings.push(message) } }), null);
  assert.match(warnings.join("\n"), /unsafe permissions/u);
  assert.equal((await readProviderHostRecord(folder)).kind, "none");
  // Without a record the keeper can no longer be reached; the test cleanup kills it.
});

test("End all from a second Main ends the engine while another Main is still attached", async (t) => {
  const { start, folder } = await withEngineWrapper(t);
  const kept = await start();
  const ended: unknown[] = [];
  kept.onExit((exit) => ended.push(exit));
  const record = await readProviderHostRecord(folder);
  assert.ok(record.kind === "record");
  assert.equal(await isProviderHostKeeperProcess(record.record.keeperPid), true, "the keeper is recognised by its title");
  assert.equal(await isProviderHostKeeperProcess(process.pid), false, "another process is not");
  await assert.rejects(
    connectProviderHostControl({ socketPath: record.record.socketPath, token: "b".repeat(64) }),
    /unauthorized|refused/iu,
    "a wrong token cannot end it",
  );
  assert.ok(processIsAlive(kept.pid));
  assert.equal(await endAllProviderHosts({ folder, logger }), 1);
  await waitUntil(() => !processIsAlive(kept.pid) && !processIsAlive(kept.keeperPid), 10_000);
  assert.equal((await readProviderHostRecord(folder)).kind, "none");
  await waitUntil(() => ended.length > 0, 5_000);
});

test("a kept engine whose endpoint does not answer is ended instead of reattached", async (t) => {
  const { start, folder } = await withEngineWrapper(t);
  const kept = await start();
  await kept.detach();
  const reattached = await reattachProviderHost({ folder, logger, verify: async () => false });
  assert.equal(reattached, null);
  await waitUntil(() => !processIsAlive(kept.pid) && !processIsAlive(kept.keeperPid));
});
