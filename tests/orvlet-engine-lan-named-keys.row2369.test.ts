// Further named LAN keys (row 2369, specs/orvlet-engine-lan-sharing.md, "Several named LAN keys"):
// Main's store of up to eight named keys beside the primary one, the `extraKeys` set it sends the
// engine, one-key revocation while a share runs, and the Host ↔ Main operations. No socket is opened.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
} from "../packages/shared/src/orvlet-engine.ts";
import {
  ORVLET_ENGINE_LAN_NAMED_KEY_MAX,
  orvletEngineLanKeySchema,
  orvletEngineLanNamedKeyCreateSchema,
  orvletEngineLanViewSchema,
} from "../packages/shared/src/orvlet-engine-lan.ts";
import {
  createOrvletEngineLanSharing,
  generateLanKey,
  type LanSharingMethod,
  type OrvletEngineLanSharing,
} from "../packages/desktop/src/main/orvletEngineLanSharing.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";

const interfaces = {
  en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
};

function fakeEncryption(available = true) {
  return {
    async encrypt(plaintext: string) {
      if (!available) throw new Error("OS credential storage is unavailable.");
      return Buffer.from(`sealed:${plaintext}`).toString("base64");
    },
    async decrypt(ciphertext: string) {
      if (!available) throw new Error("OS credential storage is unavailable.");
      const text = Buffer.from(ciphertext, "base64").toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("not sealed");
      return text.slice("sealed:".length);
    },
  };
}

function fakeEngine() {
  const calls: Array<{ method: LanSharingMethod; params?: Record<string, unknown> }> = [];
  let sharing: { address: string; port: number } | null = null;
  return {
    calls,
    engine: {
      async lanSharing(method: LanSharingMethod, params?: Record<string, unknown>) {
        calls.push({ method, ...(params ? { params } : {}) });
        if (method === "lanSharingStart") {
          const lan = params?.lan as { address: string; port: number };
          sharing = { address: lan.address, port: lan.port };
        }
        if (method === "lanSharingStop") sharing = null;
        return sharing
          ? { enabled: true, address: sharing.address, port: sharing.port, preferredPort: sharing.port, scheme: "http", advertised: [], clients: [] }
          : { enabled: false, advertised: [], clients: [] };
      },
    },
  };
}

type Engine = ReturnType<typeof fakeEngine>;

async function withStore(body: (context: { file: string; engine: Engine; store: (available?: boolean) => OrvletEngineLanSharing }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-lan-named-"));
  try {
    const file = join(dir, "v2", "engine-lan-sharing.json");
    const engine = fakeEngine();
    const store = (available = true) =>
      createOrvletEngineLanSharing({
        engine: engine.engine,
        filePath: file,
        encryption: fakeEncryption(available),
        networkInterfaces: () => interfaces,
        hostName: () => "Test-Mac.local",
        logger: { info() {}, warn() {} },
      });
    await body({ file, engine, store });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const startRequest = { address: "192.168.1.20", port: 47_832, advertise: false, advertiseOpenAI: false };

test("a key's name is 1 to 40 characters on one line and every name and scope is checked", () => {
  assert.ok(orvletEngineLanNamedKeyCreateSchema.safeParse({ name: "lounge iPad", scopes: ["inference"] }).success);
  assert.ok(orvletEngineLanNamedKeyCreateSchema.safeParse({ name: "a".repeat(40), scopes: ["models:read"] }).success);
  for (const name of ["", "  ", "a".repeat(41), "two\nlines"]) {
    assert.ok(!orvletEngineLanNamedKeyCreateSchema.safeParse({ name, scopes: ["inference"] }).success, `${JSON.stringify(name)} is refused`);
  }
  for (const scopes of [[], ["media"], ["inference", "inference"], ["inference", "media", "models:read"]]) {
    assert.ok(!orvletEngineLanNamedKeyCreateSchema.safeParse({ name: "k", scopes }).success, `${JSON.stringify(scopes)} is refused`);
  }
});

test("adding a named key stores it sealed, lists only its name, prefix and scopes, and hands the text out once", async () => {
  await withStore(async ({ file, store }) => {
    const sharing = store();
    const created = await sharing.addNamedKey({ name: "lounge iPad", scopes: ["inference"] });
    assert.ok(orvletEngineLanKeySchema.safeParse(created.key).success);
    assert.equal(created.key.slice(0, 19), created.view.namedKeys[0]?.prefix);
    assert.deepEqual(created.view.namedKeys, [{ name: "lounge iPad", prefix: created.key.slice(0, 19), scopes: ["inference"] }]);
    assert.ok(orvletEngineLanViewSchema.safeParse(await sharing.view()).success);
    const text = await readFile(file, "utf8");
    assert.ok(!text.includes(created.key), "the named key is never stored in plain text");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const stored = JSON.parse(text).namedKeys[0];
    assert.equal(stored.name, "lounge iPad");
    assert.deepEqual(stored.scopes, ["inference"]);

    await assert.rejects(sharing.addNamedKey({ name: "lounge iPad", scopes: ["inference"] }), /already a LAN key named/u);
    await assert.rejects(sharing.addNamedKey({ name: "primary", scopes: ["inference"] }), /already a LAN key named/u);
    await assert.rejects(sharing.addNamedKey({ name: "other", scopes: [] }), /at least one scope|Name the key/u);
  });
});

test("a share sends the named keys as extraKeys with their scopes, and the engine's names stay unique", async () => {
  await withStore(async ({ file, engine, store }) => {
    const sharing = store();
    const first = await sharing.addNamedKey({ name: "reader", scopes: ["models:read"] });
    const second = await sharing.addNamedKey({ name: "chat", scopes: ["inference", "models:read"] });
    engine.calls.length = 0;
    await sharing.start(startRequest);
    const lan = engine.calls.find((call) => call.method === "lanSharingStart")?.params?.lan as {
      key: string;
      extraKeys: { name: string; key: string; scopes: string[] }[];
    };
    assert.equal(lan.extraKeys.length, 2);
    assert.deepEqual(lan.extraKeys.map((entry) => entry.name), ["reader", "chat"]);
    assert.equal(lan.extraKeys[0]?.key, first.key);
    assert.equal(lan.extraKeys[1]?.key, second.key);
    assert.deepEqual(lan.extraKeys[0]?.scopes, ["models:read"]);
    assert.deepEqual(lan.extraKeys[1]?.scopes, ["inference", "models:read"]);
    assert.ok(!JSON.stringify(lan).includes("sealed:"), "the engine gets the keys, never the sealed values");
    assert.equal(JSON.parse(await readFile(file, "utf8")).namedKeys.length, 2);
  });
});

test("revoking one named key restarts the share without it; the primary and the other named keys stay", async () => {
  await withStore(async ({ engine, store }) => {
    const sharing = store();
    const kept = await sharing.addNamedKey({ name: "kept", scopes: ["inference"] });
    const revoked = await sharing.addNamedKey({ name: "revoked", scopes: ["models:read"] });
    const started = await sharing.start(startRequest);
    assert.equal(started.status.enabled, true);
    engine.calls.length = 0;
    const after = await sharing.revokeNamedKey("revoked");
    assert.deepEqual(after.namedKeys.map((entry) => entry.name), ["kept"]);
    const restart = engine.calls.find((call) => call.method === "lanSharingStart")?.params?.lan as {
      key: string;
      extraKeys: { name: string; key: string; scopes: string[] }[];
    };
    assert.deepEqual(restart.extraKeys.map((entry) => entry.name), ["kept"]);
    assert.equal(restart.extraKeys[0]?.key, kept.key);
    assert.ok(!JSON.stringify(restart).includes(revoked.key), "the revoked key is gone from the share");
    assert.equal(await sharing.revealKey(), restart.key);
    await assert.rejects(sharing.revokeNamedKey("revoked"), /no LAN key named/u);
  });
});

test("revoking while stopped changes only the file, and a ninth key is refused", async () => {
  await withStore(async ({ engine, store }) => {
    const sharing = store();
    for (let index = 0; index < ORVLET_ENGINE_LAN_NAMED_KEY_MAX; index += 1) {
      await sharing.addNamedKey({ name: `key ${index}`, scopes: ["inference"] });
    }
    assert.equal(engine.calls.filter((call) => call.method === "lanSharingStart").length, 0, "nothing starts to add a key");
    await assert.rejects(sharing.addNamedKey({ name: "ninth", scopes: ["inference"] }), /at most 8 named keys/u);
    const view = await sharing.revokeNamedKey("key 0");
    assert.equal(view.namedKeys.length, ORVLET_ENGINE_LAN_NAMED_KEY_MAX - 1);
    assert.equal(view.status.enabled, false);
  });
});

test("a named key that cannot be recovered fails the start closed instead of sharing without it", async () => {
  await withStore(async ({ file, engine, store }) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      `${JSON.stringify({
        version: 1,
        settings: { address: "192.168.1.20", port: 47_832, advertise: false, advertiseOpenAI: false },
        sealedKey: null,
        namedKeys: [{ name: "broken", prefix: `orvlet-lan-${"a".repeat(8)}`, sealedKey: Buffer.from("sealed:not-a-lan-key").toString("base64"), scopes: ["inference"] }],
      })}\n`,
    );
    await assert.rejects(store().start(startRequest), /cannot be read\. Revoke it/u);
    assert.equal(engine.calls.filter((call) => call.method === "lanSharingStart").length, 0);
  });
});

test("an older file without namedKeys still reads and shares with the primary key only", async () => {
  await withStore(async ({ file, engine, store }) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify({ version: 1, settings: { address: null, port: 47_832, advertise: true, advertiseOpenAI: false }, sealedKey: null })}\n`);
    const sharing = store();
    const view = await sharing.start(startRequest);
    assert.deepEqual(view.namedKeys, []);
    const lan = engine.calls.find((call) => call.method === "lanSharingStart")?.params?.lan as Record<string, unknown>;
    assert.equal(lan.extraKeys, undefined, "no empty extraKeys list is sent");
    assert.ok(orvletEngineLanKeySchema.safeParse(lan.key).success);
  });
});

test("Host ↔ Main: adding and revoking route to Main, and the new key's text only answers Add", async () => {
  await withStore(async ({ file, store }) => {
    const sharing = store();
    const supervisor = createOrvletEngineSupervisor({
      executablePath: null,
      env: {},
      logger: { info() {}, warn() {} },
      engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
      startProcess: async () => {
        throw new Error("never started in this test");
      },
    });
    const added = await answerOrvletEngineRequest(
      supervisor,
      hostOrvletEngineRequestSchema.parse({
        type: "orvlet-engine-request",
        requestId: crypto.randomUUID(),
        operation: "lanSharingAddNamedKey",
        lanNamedKeyCreate: { name: "lounge", scopes: ["inference"] },
      }),
      sharing,
    );
    assert.equal(added.ok, true);
    assert.ok(added.createdLanNamedKey && orvletEngineLanKeySchema.safeParse(added.createdLanNamedKey).success);
    assert.deepEqual(added.lanSharing?.namedKeys.map((entry) => entry.name), ["lounge"]);
    assert.ok(
      hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ...added }).success,
    );
    const listed = await answerOrvletEngineRequest(
      supervisor,
      { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "lanSharing" },
      sharing,
    );
    assert.equal(listed.createdLanNamedKey, undefined, "a plain read never carries a key");
    const revoked = await answerOrvletEngineRequest(
      supervisor,
      { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "lanSharingRevokeNamedKey", lanNamedKeyName: "lounge" },
      sharing,
    );
    assert.equal(revoked.ok, true);
    assert.deepEqual(revoked.lanSharing?.namedKeys, []);
    const missing = await answerOrvletEngineRequest(
      supervisor,
      { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "lanSharingRevokeNamedKey" },
      sharing,
    );
    assert.equal(missing.ok, false);
    assert.ok(!JSON.parse(await readFile(file, "utf8")).namedKeys.length);
  });
});

test("generateLanKey keeps producing keys the named-key store accepts", () => {
  for (let index = 0; index < 8; index += 1) {
    const key = generateLanKey();
    assert.ok(orvletEngineLanKeySchema.safeParse(key).success);
    assert.equal(key.slice(0, 19).length, 19);
  }
});
