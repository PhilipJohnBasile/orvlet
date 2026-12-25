// Named API keys against the real debug engine (specs/orvlet-engine-api-keys.md): a refused fixed
// port is never saved and never brings a revoked key back. Main's key store drives the engine's own
// control channel (startOrvletEngineProcess); a squatting listener holds the refused port. A temporary
// home is used; no model or network is involved. Skipped without a built engine
// (packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine or ORVLET_ENGINE_TEST_BINARY).
// Run: pnpm exec tsx --test tests/orvlet-engine-api-keys-process.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { createOrvletEngineApiKeys } from "../packages/desktop/src/main/orvletEngineApiKeys.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";

const binary =
  process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/out/Products/Debug/orvlet-engine");
const available = (await freshEngineBinary(binary)) !== null;

function get(port: number, key: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/v1/models", headers: { Authorization: `Bearer ${key}` }, agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });
}

async function listening(): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

test("a refused port is not saved and a revoked key stays revoked (real engine)", { skip: !available && "no engine binary" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-keys-process-"));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: "ef".repeat(32),
    engineOptions: { idleUnloadSeconds: 0, promptReuse: false, home, modelsDirectory: join(home, "models"), stateDirectory: join(home, "state") },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 20_000,
  });
  const squatter = await listening();
  try {
    const free = await listening();
    const portA = free.port;
    await free.close();
    const filePath = join(home, "engine-api-keys.json");
    const keys = createOrvletEngineApiKeys({
      engine: { apiKeys: (method, params) => engine.request(method, params, { timeoutMs: 10_000 }) },
      filePath,
      logger: { info() {}, warn() {} },
    });
    const first = await keys.create({ name: "K1", scopes: ["models:read"] });
    const second = await keys.create({ name: "K2", scopes: ["models:read"] });
    const onA = await keys.setPort({ fixed: true, port: portA });
    assert.equal(onA.gateway?.port, portA);
    assert.equal(await get(portA, first.key), 200);

    // The user picks a port another program holds: refused, not saved, the listener stays on A.
    await assert.rejects(keys.setPort({ fixed: true, port: squatter.port }), /in use by another program/u);
    const saved = JSON.parse(await readFile(filePath, "utf8")) as { port: { port: number } };
    assert.equal(saved.port.port, portA, "the refused port was not saved");
    const view = await keys.view();
    assert.equal(view.port.port, portA);
    assert.match(view.gatewayError ?? "", /in use by another program/u, "Settings can show the refusal");
    assert.equal(view.gateway?.port, portA);

    // Revoking K1 now goes out with port A and applies at once.
    const k1 = view.keys.find((key) => key.name === "K1")!;
    await keys.revoke(k1.id);
    assert.equal(await get(portA, first.key), 401, "the revoked key stays revoked");
    assert.equal(await get(portA, second.key), 200);

    // The review's engine-level sequence: K1 and K2 on A, a refused port, then K1 removed with the
    // refused port still asked for. The removal applies; only the port is refused.
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const x1 = `orvlet-key-${"a".repeat(16)}-${"1".repeat(64)}`;
    const x2 = `orvlet-key-${"b".repeat(16)}-${"2".repeat(64)}`;
    const entry = (id: string, key: string) => ({ id, sha256: sha(key), scopes: ["models:read"] });
    const request = (keysList: unknown[], port: number) => engine.request("apiKeysSet", { apiKeys: { keys: keysList, port } }, { timeoutMs: 10_000 });
    await request([entry(`uk_${"a".repeat(16)}`, x1), entry(`uk_${"b".repeat(16)}`, x2)], portA);
    assert.equal(await get(portA, x1), 200);
    await assert.rejects(request([entry(`uk_${"a".repeat(16)}`, x1), entry(`uk_${"b".repeat(16)}`, x2)], squatter.port));
    await assert.rejects(request([entry(`uk_${"b".repeat(16)}`, x2)], squatter.port));
    assert.equal(await get(portA, x1), 401, "K1 is not brought back by the refused change");
    assert.equal(await get(portA, x2), 200);
  } finally {
    await squatter.close();
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  }
});
