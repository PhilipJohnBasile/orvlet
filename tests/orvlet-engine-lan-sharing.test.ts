// LAN model sharing, the engine log formatting and the Engine page's follow mode
// (specs/orvlet-engine-lan-sharing.md; specs/orvlet-engine.md, "Live log stream"): Main's settings
// store (sealed key, fail closed without encryption, address checks), the control parameters Main
// sends, the Host ↔ Main schemas and routing, the supervisor never starting the engine to read the
// status, and the pure helpers the CLI and the Settings page share. No socket is opened.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
} from "../packages/shared/src/orvlet-engine.ts";
import {
  orvletEngineLanBaseUrl,
  orvletEngineLanKeySchema,
  orvletEngineLanStatusSchema,
  type OrvletEngineLanStatus,
} from "../packages/shared/src/orvlet-engine-lan.ts";
import {
  EngineLogStatsSummary,
  engineRequestStatsText,
  formatEngineLogEntry,
  parseEngineLogLine,
} from "../packages/shared/src/orvlet-engine-log-format.ts";
import {
  createOrvletEngineLanSharing,
  generateLanKey,
  describeCertificate,
  lanServiceName,
  listLanSharingInterfaces,
  localHostLabel,
  type LanSharingMethod,
} from "../packages/desktop/src/main/orvletEngineLanSharing.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import {
  engineMonitorPolling,
  isScrolledToEnd,
  lanAdvertiseNote,
  lanClientText,
  lanPortNote,
  logLineText,
  formatEngineLogTime,
} from "../packages/ui/src/settings/model-library/engineMonitorShared.ts";

const interfaces = {
  lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  en0: [
    { address: "192.168.1.20", family: "IPv4", internal: false },
    { address: "fe80::1", family: "IPv6", internal: false },
  ],
  utun4: [{ address: "100.100.1.2", family: "IPv4", internal: false }],
  en5: [{ address: "203.0.113.9", family: "IPv4", internal: false }],
};

/** A reversible stand-in for safeStorage. `available: false` fails like a locked Keychain. */
function fakeEncryption(available = true) {
  return {
    async encrypt(plaintext: string) {
      if (!available) throw new Error("OS credential storage is unavailable.");
      return Buffer.from(`sealed:${plaintext}`).toString("base64");
    },
    async decrypt(ciphertext: string) {
      if (!available) throw new Error("OS credential storage is unavailable.");
      return Buffer.from(ciphertext, "base64").toString("utf8").replace(/^sealed:/u, "");
    },
  };
}

/** The engine's side: records control calls and answers like the Swift engine (optionals omitted). */
function fakeEngine() {
  const calls: Array<{ method: LanSharingMethod; params?: Record<string, unknown> }> = [];
  let sharing: { address: string; port: number; scheme: "http" | "https" } | null = null;
  return {
    calls,
    engine: {
      async lanSharing(method: LanSharingMethod, params?: Record<string, unknown>) {
        calls.push({ method, ...(params ? { params } : {}) });
        if (method === "lanSharingStart") {
          const lan = params?.lan as { address: string; port: number; tls?: unknown };
          sharing = { address: lan.address, port: lan.port + 1, scheme: lan.tls ? "https" : "http" };
        }
        if (method === "lanSharingStop") sharing = null;
        return sharing
          ? { enabled: true, address: sharing.address, port: sharing.port, preferredPort: sharing.port - 1, scheme: sharing.scheme, advertised: ["_orvlet._tcp"],
              startedAt: 1_790_000_000.5, clients: [{ address: "192.168.1.30", firstSeen: 1_790_000_001, lastSeen: 1_790_000_002, requests: 3, refused: 1, active: 0 }] }
          : { enabled: false, advertised: [], clients: [] };
      },
    },
  };
}

async function withStore(body: (context: { file: string; engine: ReturnType<typeof fakeEngine> }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-lan-test-"));
  try {
    await body({ file: join(dir, "v2", "engine-lan-sharing.json"), engine: fakeEngine() });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function store(file: string, engine: ReturnType<typeof fakeEngine>, available = true) {
  return createOrvletEngineLanSharing({
    engine: engine.engine,
    filePath: file,
    encryption: fakeEncryption(available),
    networkInterfaces: () => interfaces,
    hostName: () => "Test-Mac.local",
    logger: { info() {}, warn() {} },
  });
}

test("only this Mac's local network and Tailscale IPv4 addresses are offered", () => {
  assert.deepEqual(listLanSharingInterfaces(interfaces), [
    { address: "192.168.1.20", interfaceName: "en0", kind: "lan" },
    { address: "100.100.1.2", interfaceName: "utun4", kind: "tailscale" },
  ]);
  assert.equal(lanServiceName("Test-Mac.local"), "Orvlet on Test-Mac");
  assert.ok(Buffer.byteLength(lanServiceName("é".repeat(60)), "utf8") <= 63);
  assert.ok(orvletEngineLanKeySchema.safeParse(generateLanKey()).success);
  assert.notEqual(generateLanKey(), generateLanKey());
});

test("sharing is off by default and reading it never starts anything", async () => {
  await withStore(async ({ file, engine }) => {
    const view = await store(file, engine).view();
    assert.equal(view.status.enabled, false);
    assert.equal(view.hasKey, false);
    assert.equal(view.settings.address, null, "nothing is preselected in the stored settings");
    assert.equal(view.settings.port, 47_832);
    assert.deepEqual(engine.calls.map((call) => call.method), ["lanSharingStatus"]);
    await assert.rejects(stat(file), "reading writes no file");
  });
});

test("a settings file that is not JSON gets the same clear message as one with the wrong shape", async () => {
  await withStore(async ({ file, engine }) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "{ not json");
    await assert.rejects(store(file, engine).view(), /Remove engine-lan-sharing\.json to start over/u);
  });
});

test("turning sharing on stores a sealed key and sends the engine the chosen settings", async () => {
  await withStore(async ({ file, engine }) => {
    const sharing = store(file, engine);
    const view = await sharing.start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false });
    assert.equal(view.status.enabled, true);
    assert.equal(view.hasKey, true);
    assert.equal(orvletEngineLanBaseUrl(view.status), "http://192.168.1.20:47833/v1");
    const start = engine.calls.find((call) => call.method === "lanSharingStart");
    const lan = start?.params?.lan as { address: string; port: number; key: string; advertise: boolean; advertiseOpenAI: boolean; serviceName: string };
    assert.equal(lan.address, "192.168.1.20");
    assert.equal(lan.port, 47_832);
    assert.equal(lan.advertise, true);
    assert.equal(lan.advertiseOpenAI, false);
    assert.equal(lan.serviceName, "Orvlet on Test-Mac");
    assert.ok(orvletEngineLanKeySchema.safeParse(lan.key).success);
    const text = await readFile(file, "utf8");
    assert.ok(!text.includes(lan.key), "the key is never stored in plain text");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(text).settings.address, "192.168.1.20");
    assert.equal(await sharing.revealKey(), lan.key, "Copy key gives the key the engine uses");

    // Regenerating while sharing switches the engine to the new key at once.
    engine.calls.length = 0;
    await sharing.regenerateKey();
    const restart = engine.calls.find((call) => call.method === "lanSharingStart");
    const newKey = (restart?.params?.lan as { key: string } | undefined)?.key;
    assert.notEqual(newKey, lan.key);
    assert.equal(await sharing.revealKey(), newKey);

    const stopped = await sharing.stop();
    assert.equal(stopped.status.enabled, false);
    assert.equal(engine.calls.at(-1)?.method, "lanSharingStop");
  });
});

test("sharing refuses addresses that are not this Mac's local network, bad ports, and a missing Keychain", async () => {
  await withStore(async ({ file, engine }) => {
    const sharing = store(file, engine);
    for (const address of ["0.0.0.0", "127.0.0.1", "203.0.113.9", "10.9.9.9", "8.8.8.8"]) {
      await assert.rejects(sharing.start({ address, port: 47_832, advertise: true, advertiseOpenAI: false }), `${address} is refused`);
    }
    await assert.rejects(sharing.start({ address: "192.168.1.20", port: 80, advertise: true, advertiseOpenAI: false }));
    await assert.rejects(sharing.start({ address: "192.168.1.20" }));
    assert.equal(engine.calls.filter((call) => call.method === "lanSharingStart").length, 0);

    const locked = store(join(file, "..", "other.json"), engine, false);
    await assert.rejects(locked.start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false }), /unavailable/u);
    assert.equal(engine.calls.filter((call) => call.method === "lanSharingStart").length, 0, "fails closed before the engine is asked");
  });
});

test("Host ↔ Main: LAN operations route to Main's sharing, and the key only answers Copy key", async () => {
  await withStore(async ({ file, engine }) => {
    const sharing = store(file, engine);
    const supervisor = createOrvletEngineSupervisor({
      executablePath: null,
      env: {},
      logger: { info() {}, warn() {} },
      engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
      startProcess: async () => {
        throw new Error("never started in this test");
      },
    });
    const request = hostOrvletEngineRequestSchema.parse({
      type: "orvlet-engine-request",
      requestId: crypto.randomUUID(),
      operation: "lanSharingStart",
      lanSharing: { address: "192.168.1.20", port: 47_832, advertise: false, advertiseOpenAI: false },
    });
    const started = await answerOrvletEngineRequest(supervisor, request, sharing);
    assert.equal(started.ok, true);
    assert.equal(started.lanSharing?.status.enabled, true);
    assert.equal(started.lanKey, undefined);
    const key = await answerOrvletEngineRequest(
      supervisor,
      { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "lanSharingKey" },
      sharing,
    );
    assert.ok(key.lanKey && orvletEngineLanKeySchema.safeParse(key.lanKey).success);
    assert.ok(hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ...started }).success);
    assert.ok(!hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ok: true, lanKey: "not-a-key" }).success);
    const unavailable = await answerOrvletEngineRequest(supervisor, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "lanSharing" });
    assert.equal(unavailable.ok, false);
    assert.ok(!hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "lanSharingStart", lanSharing: { address: "192.168.1.20", port: 80, advertise: true, advertiseOpenAI: true } }).success);
  });
});

test("the supervisor reads and stops sharing only on a running engine", async () => {
  let starts = 0;
  const supervisor = createOrvletEngineSupervisor({
    executablePath: null,
    env: {},
    logger: { info() {}, warn() {} },
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    startProcess: async () => {
      starts += 1;
      throw new Error("not started");
    },
  });
  assert.equal(await supervisor.lanSharing("lanSharingStatus"), undefined);
  assert.equal(await supervisor.lanSharing("lanSharingStop"), undefined);
  assert.equal(starts, 0);
});

test("the engine's status shape: optionals omitted, unknown fields and advertised types refused", () => {
  const minimal = orvletEngineLanStatusSchema.parse({ enabled: false, advertised: [], clients: [] });
  assert.equal(orvletEngineLanBaseUrl(minimal), null);
  assert.ok(!orvletEngineLanStatusSchema.safeParse({ enabled: true, advertised: ["_http._tcp"], clients: [] }).success);
  assert.ok(!orvletEngineLanStatusSchema.safeParse({ enabled: false, advertised: [], clients: [], key: "x" }).success);
});

test("Bonjour registration results: the status carries them and Settings explains a Local Network denial", () => {
  const base = { enabled: true, address: "192.168.1.20", port: 47_832, preferredPort: 47_832, scheme: "http" as const, clients: [] };
  // Older engines omit the field; it is optional.
  const quiet = orvletEngineLanStatusSchema.parse({ ...base, advertised: ["_orvlet._tcp"] });
  assert.equal(lanAdvertiseNote(quiet), null);
  assert.equal(lanAdvertiseNote(orvletEngineLanStatusSchema.parse({ ...base, advertised: ["_orvlet._tcp"], advertiseErrors: [] })), null);
  const denied = orvletEngineLanStatusSchema.parse({
    ...base,
    advertised: [],
    advertiseErrors: [{ type: "_orvlet._tcp", code: -65_570 }],
  });
  assert.match(lanAdvertiseNote(denied) ?? "", /^macOS has not allowed Orvlet on the local network/u);
  assert.match(lanAdvertiseNote(denied) ?? "", /Privacy & Security → Local Network\. Devices that know the address and port can still connect\.$/u);
  const other = { ...denied, advertiseErrors: [{ type: "_openai._tcp" as const, code: -65_548 }] };
  assert.equal(
    lanAdvertiseNote(other),
    "Bonjour could not advertise this share (DNS-SD error -65548). Devices that know the address and port can still connect.",
  );
  // Nothing is shown while sharing is off.
  assert.equal(lanAdvertiseNote({ ...denied, enabled: false }), null);
  // Unknown service types and extra fields are refused.
  assert.ok(!orvletEngineLanStatusSchema.safeParse({ ...base, advertised: [], advertiseErrors: [{ type: "_http._tcp", code: 1 }] }).success);
  assert.ok(
    !orvletEngineLanStatusSchema.safeParse({ ...base, advertised: [], advertiseErrors: [{ type: "_orvlet._tcp", code: 1, name: "x" }] }).success,
  );
});

// ── Log formatting shared by `orvlet engine logs` and the Engine page ──

const requestLine = JSON.stringify({
  time: "2026-09-26T12:03:04.123Z",
  level: "info",
  event: "request",
  fields: { method: "POST", route: "/v1/chat/completions", model: "qwen", status: 200, outcome: "completed", promptTokens: 1200,
    cachedPromptTokens: 1000, outputTokens: 45, ttftMs: 118.4, tokensPerSecond: 41.23, queueMs: 3, durationMs: 1250 },
});

test("request entries become stats lines; other entries stay key=value", () => {
  const entry = parseEngineLogLine(requestLine);
  assert.ok(entry);
  assert.equal(
    engineRequestStatsText(entry),
    "POST /v1/chat/completions · qwen · 200 completed · prompt 1200 (1000 cached) → 45 out · first token 118 ms · 41.2 tok/s · queued 3 ms · total 1.3 s",
  );
  assert.match(formatEngineLogEntry(entry, { stats: true }), /^12:03:04\.123 info request POST \/v1\/chat\/completions · /u);
  assert.match(formatEngineLogEntry(entry), /^12:03:04\.123 info request cachedPromptTokens=1000 durationMs=1250 /u);
  const lan = parseEngineLogLine(JSON.stringify({ time: "2026-09-26T12:03:05.000Z", level: "warn", event: "lan.refused",
    fields: { client: "192.168.1.30", status: 401, reason: "key" } }));
  assert.ok(lan);
  assert.equal(formatEngineLogEntry(lan, { stats: true }), "12:03:05.000 warn lan.refused client=192.168.1.30 reason=key status=401");
  assert.equal(parseEngineLogLine("not json"), null);
  assert.equal(parseEngineLogLine(JSON.stringify({ time: "t", level: "loud", event: "x", fields: {} })), null);
  const summary = new EngineLogStatsSummary();
  summary.add(entry);
  summary.add(lan);
  assert.equal(summary.count, 1);
  assert.equal(summary.text(), "requests 1 · 45 tokens out · median first token 118 ms · median 41.2 tok/s");
  // The Engine page shows local time (specs/engine-monitor-acceptance.md); the CLI line keeps the UTC clock.
  assert.equal(
    logLineText(entry, true),
    `${formatEngineLogTime(entry.time)} ${formatEngineLogEntry(entry, { stats: true }).replace(/^\S+ /u, "")}`,
  );
});

test("the Engine page follows the log faster and only while pinned to the end", () => {
  assert.deepEqual(engineMonitorPolling(false), { intervalMs: 2_000, logLimit: 300 });
  assert.deepEqual(engineMonitorPolling(true), { intervalMs: 1_000, logLimit: 500 });
  assert.equal(isScrolledToEnd({ scrollTop: 500, scrollHeight: 800, clientHeight: 290 }), true);
  assert.equal(isScrolledToEnd({ scrollTop: 100, scrollHeight: 800, clientHeight: 290 }), false);
  const status: OrvletEngineLanStatus = { enabled: true, address: "192.168.1.20", port: 47_833, preferredPort: 47_832, advertised: [], clients: [] };
  assert.equal(lanPortNote(status), "Using port 47833 (47832 was in use).");
  assert.equal(lanPortNote({ ...status, port: 47_832 }), null);
  assert.equal(
    lanClientText({ address: "192.168.1.30", firstSeen: 0, lastSeen: 10, requests: 1, refused: 2, active: 1, limitedUntil: 700 }, 100),
    "192.168.1.30 · 1 request · 2 refused · 1 open · refused for 10 min (too many wrong keys)",
  );
});

// HTTPS (specs/orvlet-engine-lan-sharing.md, "HTTPS"): the certificate is made with the real
// /usr/bin/openssl in a temporary home. Nothing touches a keychain.
test("HTTPS makes a private certificate with a sealed passphrase and sends it to the engine", async () => {
  await withStore(async ({ file, engine }) => {
    const sharing = store(file, engine);
    const view = await sharing.start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false, https: true });
    assert.equal(orvletEngineLanBaseUrl(view.status), "https://192.168.1.20:47833/v1");
    const p12 = join(dirname(file), "engine-lan-tls.p12");
    assert.equal((await stat(p12)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(file))).mode & 0o777, 0o700);
    const lan = engine.calls.find((call) => call.method === "lanSharingStart")?.params?.lan as { tls?: { p12Path: string; passphrase: string } };
    assert.equal(lan.tls?.p12Path, p12);
    assert.match(lan.tls?.passphrase ?? "", /^[0-9a-f]{64}$/u);
    const stored = await readFile(file, "utf8");
    assert.ok(!stored.includes(lan.tls!.passphrase), "the passphrase is stored sealed");
    const certificate = view.certificate!;
    assert.match(certificate.fingerprint, /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/u);
    for (const name of ["192.168.1.20", "test-mac.local", "localhost"]) assert.ok(certificate.addresses.includes(name), name);
    assert.ok(!certificate.addresses.includes("100.100.1.2"), "Tailscale addresses only for a Tailscale share");
    assert.ok(certificate.expiresAt - certificate.createdAt > 390 * 86_400_000);
    const pem = await sharing.certificatePem();
    assert.match(pem, /^-----BEGIN CERTIFICATE-----/u);
    assert.ok(!pem.includes("PRIVATE KEY"), "the export carries no key");
    // Stable across reads and restarts; a new one on Regenerate (a running HTTPS share restarts with it).
    assert.equal((await sharing.view()).certificate?.fingerprint, certificate.fingerprint);
    await sharing.start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false, https: true });
    assert.equal((await sharing.view()).certificate?.fingerprint, certificate.fingerprint);
    const starts = engine.calls.filter((call) => call.method === "lanSharingStart").length;
    const renewed = await sharing.regenerateCertificate();
    assert.notEqual(renewed.certificate?.fingerprint, certificate.fingerprint);
    assert.equal(engine.calls.filter((call) => call.method === "lanSharingStart").length, starts + 1, "the running share restarted");
    // A world-readable certificate file is not reused: a new one is made.
    await chmod(p12, 0o644);
    await sharing.start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false, https: true });
    assert.notEqual((await sharing.view()).certificate?.fingerprint, renewed.certificate?.fingerprint);
    assert.equal((await stat(p12)).mode & 0o777, 0o600);
  });
});

test("HTTPS off sends no certificate; HTTPS without OS encryption fails closed", async () => {
  await withStore(async ({ file, engine }) => {
    await store(file, engine).start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false });
    const lan = engine.calls.find((call) => call.method === "lanSharingStart")?.params?.lan as { tls?: unknown };
    assert.equal(lan.tls, undefined);
    await assert.rejects(store(file, engine).certificatePem(), /No HTTPS certificate/u);
  });
  await withStore(async ({ file, engine }) => {
    await assert.rejects(store(file, engine, false).start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false, https: true }));
    assert.equal(engine.calls.some((call) => call.method === "lanSharingStart"), false);
  });
});

test("a certificate that does not name the share's address is replaced", async () => {
  await withStore(async ({ file, engine }) => {
    const sharing = store(file, engine);
    const first = await sharing.start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false, https: true });
    const stored = JSON.parse(await readFile(file, "utf8")) as { certificate: { addresses: string[] } };
    stored.certificate.addresses = ["10.0.0.9"];
    await writeFile(file, JSON.stringify(stored), { mode: 0o600 });
    const next = await sharing.start({ address: "192.168.1.20", port: 47_832, advertise: true, advertiseOpenAI: false, https: true });
    assert.notEqual(next.certificate?.fingerprint, first.certificate?.fingerprint);
    assert.equal(localHostLabel("Pat's MacBook Pro.local"), "pat-s-macbook-pro");
    const facts = describeCertificate(await sharing.certificatePem());
    assert.ok(facts.addresses.includes("192.168.1.20"));
  });
});
