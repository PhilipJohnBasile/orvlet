// Row 3241 (specs/bitwarden-vault-row3241.md): the single Host vault owner over a disposable
// OS-encrypted credential store and an injected Bitwarden CLI. No real `bw`, user vault, session or
// secret is read; every value here is a fixture.
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCredentialService } from "../src/credential/credentialService.ts";
import type { CredentialEncryptionPort } from "../src/credential/credentialEncryption.ts";
import {
  createApprovedSecretResolver,
  createBitwardenVaultOwner,
  createRendererBitwardenVaultService,
  type BitwardenVaultLogger,
} from "../src/credential/bitwardenVault.ts";
import { BITWARDEN_VAULT_IDLE_MS, BITWARDEN_VAULT_INDEX_KEY } from "@orvlet/shared/bitwarden-vault";
import { createBitwardenCli, type BitwardenCli, type BitwardenReadResult } from "@orvlet/shared/bitwarden-cli-node";

const SESSION = "5PBYGU+5yt3RHcCjoeJKx/wByU34vokGRZjXpSH7Ylo8w==";
const VALUE = "fixture-3241-secret-value-not-real";

function aesPort(): CredentialEncryptionPort {
  const key = randomBytes(32);
  return {
    async encrypt(plaintext) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const bytes = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
    },
    async decrypt(ciphertext) {
      const value = Buffer.from(ciphertext, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString();
    },
  } as CredentialEncryptionPort;
}

interface FakeCliState {
  status: "unlocked" | "locked" | "unauthenticated";
  value?: string;
  read?: BitwardenReadResult;
  statusError?: "malformed" | "unavailable" | "timeout";
}

function fakeCli(state: FakeCliState) {
  const calls: Array<{ kind: "status" | "read"; name?: string; field?: string; session: string }> = [];
  const cli: BitwardenCli = {
    async status(session) {
      calls.push({ kind: "status", session });
      if (state.statusError) return { ok: false, code: state.statusError };
      return { ok: true, status: state.status };
    },
    async readItem(request) {
      calls.push({ kind: "read", name: request.name, field: request.field, session: request.session });
      if (state.read) return state.read;
      return { ok: true, value: state.value ?? VALUE };
    },
  };
  return { calls, cli };
}

async function setup(
  t: test.TestContext,
  state: FakeCliState = { status: "unlocked" },
  cliOverride?: BitwardenCli,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bw-vault-3241-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credentials = createCredentialService({ filePath: join(dir, "credentials.json"), encryption: aesPort() });
  const sessions: string[] = [];
  const logger: BitwardenVaultLogger = { warn: (message, details) => sessions.push(`${message} ${JSON.stringify(details ?? {})}`) };
  const fake = cliOverride ? { calls: [] as Array<{ kind: "status" | "read"; name?: string; field?: string; session: string }>, cli: cliOverride } : fakeCli(state);
  let clock = 1_000_000;
  const owner = createBitwardenVaultOwner({
    credentials,
    cli: fake.cli,
    now: () => clock,
    logger,
    idleMs: BITWARDEN_VAULT_IDLE_MS,
  });
  return {
    dir,
    credentials,
    owner,
    fake,
    logs: sessions,
    advance: (ms: number) => {
      clock += ms;
    },
    credentialsFile: join(dir, "credentials.json"),
  };
}

test("references are saved encrypted, list as opaque placeholders, and never contain a value or session", async (t) => {
  const fixture = await setup(t);
  const { owner, credentials } = fixture;
  const added = await owner.addEntry({ name: "OpenAI", field: "password" });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const id = added.entry.id;
  assert.match(id, /^[a-f0-9]{16}$/u);
  assert.equal(added.entry.id, id);
  assert.equal(added.entry.placeholder, `{{secret:${id}}}`);
  assert.equal(JSON.stringify(added).includes(VALUE), false);

  const again = await owner.addEntry({ name: "OpenAI", field: "password" });
  assert.equal(again.ok, true, "the same reference is idempotent");
  assert.deepEqual(await owner.listEntries(), [added.entry]);
  const otherField = await owner.addEntry({ name: "OpenAI", field: "notes" });
  assert.equal(otherField.ok && otherField.entry.id !== id, true, "the field is part of the reference");

  const rawIndex = await credentials.load(BITWARDEN_VAULT_INDEX_KEY);
  assert.ok(rawIndex);
  assert.equal(rawIndex!.includes(VALUE), false);
  assert.equal(rawIndex!.includes(SESSION), false, "no session is in the index");
  const stored = JSON.parse(rawIndex!) as { version: number; entries: Array<Record<string, unknown>> };
  assert.equal(stored.version, 2);
  assert.deepEqual(Object.keys(stored.entries[0]!).sort(), ["field", "id", "name"]);
  assert.equal(JSON.stringify(stored).includes(VALUE), false);

  const file = await readFile(fixture.credentialsFile, "utf8");
  assert.doesNotMatch(file, /OpenAI|5PBYGU/u);

  assert.deepEqual(await owner.removeEntry(id), { ok: true });
  assert.deepEqual(await owner.listEntries(), [otherField.ok ? otherField.entry : added.entry]);
  assert.deepEqual(await owner.removeEntry("0000000000000000"), { ok: true }, "an absent id is a no-op");
});

test("invalid names, fields and an unreadable index fail closed without overwriting", async (t) => {
  const fixture = await setup(t);
  const { owner, credentials } = fixture;
  assert.equal((await owner.addEntry({ name: " leading", field: "password" })).ok, false);
  assert.equal((await owner.addEntry({ name: "OpenAI", field: "custom:" })).ok, false);
  assert.equal((await owner.addEntry({ name: "OpenAI", field: "totp" })).ok, false);
  assert.equal((await owner.addEntry({ name: "OpenAI", field: "custom:Token" })).ok, true);

  await credentials.save(BITWARDEN_VAULT_INDEX_KEY, "{not json");
  const fresh = createBitwardenVaultOwner({ credentials, cli: fixture.fake.cli });
  const status = await fresh.getStatus();
  assert.equal(status.indexReadable, false);
  assert.equal(status.entries, 0);
  assert.deepEqual(await fresh.listEntries(), []);
  assert.equal((await fresh.addEntry({ name: "Another", field: "password" })).ok, false);
  assert.equal((await fresh.removeEntry("0000000000000000")).ok, false);
  assert.equal(await credentials.load(BITWARDEN_VAULT_INDEX_KEY), "{not json", "the unreadable index is not replaced");
});

test("the session is memory-only, slides while used, and Lock/Refresh control the value cache", async (t) => {
  const fixture = await setup(t);
  const { owner } = fixture;
  const added = await owner.addEntry({ name: "OpenAI", field: "password" });
  assert.equal(added.ok, true);
  if (!added.ok) return;

  assert.deepEqual(await owner.getStatus(), { available: true, unlocked: false, expiresAt: null, entries: 1, cliPath: "bw", indexReadable: true });
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), undefined, "locked: nothing is resolved");
  assert.equal(fixture.fake.calls.length, 0, "no CLI process starts while locked");

  assert.deepEqual(await owner.unlock(SESSION), { ok: true });
  assert.equal(fixture.fake.calls.at(-1)?.session, SESSION);
  const status = await owner.getStatus();
  assert.equal(status.unlocked, true);
  assert.ok(status.expiresAt && status.expiresAt > 1_000_000);

  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), VALUE);
  assert.equal(fixture.fake.calls.filter((call) => call.kind === "read").length, 1);
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), VALUE);
  assert.equal(fixture.fake.calls.filter((call) => call.kind === "read").length, 1, "cached until Refresh");

  await owner.refresh();
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), VALUE);
  assert.equal(fixture.fake.calls.filter((call) => call.kind === "read").length, 2, "Refresh asks again");
  assert.equal((await owner.getStatus()).unlocked, true, "Refresh keeps the session");

  fixture.advance(BITWARDEN_VAULT_IDLE_MS + 1);
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), undefined, "expired session is unset");
  assert.equal((await owner.getStatus()).unlocked, false, "expiry drops the session");
  const reads = fixture.fake.calls.filter((call) => call.kind === "read").length;
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), undefined);
  assert.equal(fixture.fake.calls.filter((call) => call.kind === "read").length, reads, "no hidden retry");

  await owner.unlock(SESSION);
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), VALUE);
  await owner.lock();
  assert.equal((await owner.getStatus()).unlocked, false);
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), undefined);
});

test("a locked, revoked or refused read drops the session; unknown and removed ids never start the CLI", async (t) => {
  const state: FakeCliState = { status: "unlocked", read: { ok: false, code: "locked" } };
  const fixture = await setup(t, state);
  const { owner } = fixture;
  const added = await owner.addEntry({ name: "OpenAI", field: "password" });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  await owner.unlock(SESSION);
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), undefined);
  assert.equal((await owner.getStatus()).unlocked, false, "a locked read drops the session");
  assert.match(fixture.logs.join("\n"), /locked/u);
  assert.equal(fixture.logs.join("\n").includes(VALUE) || fixture.logs.join("\n").includes("OpenAI"), false);

  assert.equal(await owner.resolveApprovedPlaceholder("not-an-id"), undefined);
  assert.equal(await owner.resolveApprovedPlaceholder("0000000000000000"), undefined);
  assert.equal(fixture.fake.calls.filter((call) => call.kind === "read").length, 1, "unknown ids do not start the CLI");

  await owner.unlock(SESSION);
  await owner.removeEntry(added.entry.id);
  assert.equal(await owner.resolveApprovedPlaceholder(added.entry.id), undefined, "a removed reference is unset");
  assert.equal(fixture.fake.calls.filter((call) => call.kind === "read").length, 1);
});

test("unlock reports invalid, locked, unauthenticated and unavailable sessions without persistence or logs of the session", async (t) => {
  const fixture = await setup(t, { status: "locked" });
  const { owner } = fixture;
  assert.deepEqual(await owner.unlock(SESSION), { ok: false, code: "locked" });
  assert.equal((await owner.getStatus()).unlocked, false);
  fixture.fake.cli.status = async () => ({ ok: true, status: "unauthenticated" });
  assert.deepEqual(await owner.unlock(SESSION), { ok: false, code: "unauthenticated" });
  fixture.fake.cli.status = async () => ({ ok: false, code: "malformed" });
  assert.deepEqual(await owner.unlock(SESSION), { ok: false, code: "invalid-session" });
  fixture.fake.cli.status = async () => ({ ok: false, code: "unavailable" });
  assert.deepEqual(await owner.unlock(SESSION), { ok: false, code: "unavailable" });
  assert.equal(fixture.logs.join("\n").includes(SESSION), false);

  const real = createBitwardenCli({
    run: async (_args, env) => ({ kind: "exit", code: 0, stdout: JSON.stringify({ status: "unlocked", BW_SESSION: env.BW_SESSION }), stderr: "" }),
  });
  const status = await real.status(SESSION);
  assert.deepEqual(status, { ok: true, status: "unlocked" });
});

test("a late answer from an old session is fenced out and cannot repopulate the cache", async (t) => {
  let releaseOld: ((result: BitwardenReadResult) => void) | undefined;
  const oldRead = new Promise<BitwardenReadResult>((resolve) => {
    releaseOld = resolve;
  });
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let reads = 0;
  const cli: BitwardenCli = {
    async status() {
      return { ok: true, status: "unlocked" };
    },
    async readItem(request) {
      reads += 1;
      if (reads === 1) {
        markStarted?.();
        return oldRead;
      }
      return { ok: true, value: `value-for-${request.session}` };
    },
  };
  const fixture = await setup(t, { status: "unlocked" }, cli);
  const added = await fixture.owner.addEntry({ name: "OpenAI", field: "password" });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  await fixture.owner.unlock("old-session");
  const first = fixture.owner.resolveApprovedPlaceholder(added.entry.id);
  await started;
  await fixture.owner.lock();
  await fixture.owner.unlock("new-session");
  releaseOld?.({ ok: true, value: "late-old-value" });
  assert.equal(await first, undefined, "the late old-session value is not returned");
  assert.equal((await fixture.owner.getStatus()).unlocked, true, "the new session was not dropped");
  assert.equal(await fixture.owner.resolveApprovedPlaceholder(added.entry.id), "value-for-new-session");
});

test("the approved-call resolver answers the pasted store first, then the vault, and refuses other ids", async (t) => {
  const fixture = await setup(t);
  const added = await fixture.owner.addEntry({ name: "OpenAI", field: "password" });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  await fixture.owner.unlock(SESSION);
  const asked: string[] = [];
  const resolve = createApprovedSecretResolver({
    pasted: async (id) => {
      asked.push(id);
      return id === "1111111111111111" ? "pasted-value" : null;
    },
    vault: fixture.owner,
  });
  assert.equal(await resolve(added.entry.id), VALUE, "the vault answers when no pasted value exists");
  assert.equal(await resolve("1111111111111111"), "pasted-value", "the pasted store wins");
  const reads = fixture.fake.calls.filter((call) => call.kind === "read").length;
  assert.equal(await resolve("not-an-id"), undefined);
  assert.equal(await resolve("2222222222222222"), undefined, "an unknown well-formed id is unset");
  assert.equal(fixture.fake.calls.filter((call) => call.kind === "read").length, reads, "the vault is not asked for a pasted or unknown id");
  assert.deepEqual(asked, [added.entry.id, "1111111111111111", "2222222222222222"], "a well-formed id checks the pasted store; an invalid id does not");
});

test("the CLI path is a saved setting and the renderer projection cannot resolve values", async (t) => {
  const fixture = await setup(t);
  const { owner, credentials } = fixture;
  assert.deepEqual(await owner.setCliPath("/opt/homebrew/bin/bw"), { ok: true });
  assert.deepEqual(await owner.getStatus(), { available: true, unlocked: false, expiresAt: null, entries: 0, cliPath: "/opt/homebrew/bin/bw", indexReadable: true });
  const stored = JSON.parse((await credentials.load(BITWARDEN_VAULT_INDEX_KEY))!) as { cliPath?: string };
  assert.equal(stored.cliPath, "/opt/homebrew/bin/bw");
  assert.deepEqual(await owner.setCliPath(""), { ok: true });
  assert.equal((await owner.getStatus()).cliPath, "bw");

  const renderer = createRendererBitwardenVaultService(owner);
  assert.equal("resolveApprovedPlaceholder" in renderer, false);
  assert.equal(typeof renderer.getStatus, "function");
  assert.equal(typeof renderer.unlock, "function");
});

 test("new independent indexes allocate unpredictable aliases for the same reference", async (t) => {
  const first = await setup(t); const second = await setup(t);
  const a = await first.owner.addEntry({ name: "OpenAI", field: "password" });
  const b = await second.owner.addEntry({ name: "OpenAI", field: "password" });
  assert.ok(a.ok && b.ok);
  if (a.ok && b.ok) assert.notEqual(a.entry.id, b.entry.id);
});

for (const action of ["refresh", "same-session-unlock"] as const) test(`late reads cannot cross ${action}`, async (t) => {
  let release!: (result: BitwardenReadResult) => void;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => { started = resolve; });
  const blocked = new Promise<BitwardenReadResult>((resolve) => { release = resolve; });
  let reads = 0;
  const cli: BitwardenCli = { status: async () => ({ ok: true, status: "unlocked" }),
    readItem: async () => { if (++reads === 1) { started(); return blocked; } return { ok: true, value: "new-generation" }; } };
  const fixture = await setup(t, { status: "unlocked" }, cli);
  const added = await fixture.owner.addEntry({ name: "OpenAI", field: "password" });
  assert.ok(added.ok); if (!added.ok) return;
  await fixture.owner.unlock(SESSION);
  const previous = fixture.owner.resolveApprovedPlaceholder(added.entry.id);
  await firstStarted;
  if (action === "refresh") await fixture.owner.refresh();
  else await fixture.owner.unlock(SESSION);
  release({ ok: true, value: "stale-generation" });
  assert.equal(await previous, undefined);
  assert.equal(await fixture.owner.resolveApprovedPlaceholder(added.entry.id), "new-generation");
  assert.equal(reads, 2);
});

test("only explicit desktop Local Host authority can own the Mac vault", async () => {
  const { canUseLocalBitwardenVault, createUnavailableBitwardenVaultService } = await import("../src/credential/bitwardenVaultContract.ts");
  assert.equal(canUseLocalBitwardenVault({ runtimeSurface: "desktop_local_host" }), true);
  for (const input of [{}, { runtimeSurface: "remote_workspace_host" }, { runtimeSurface: "desktop_local_host", serviceAuthorityMode: "desktop-attached-remote" }]) assert.equal(canUseLocalBitwardenVault(input), false);
  const unavailable = createUnavailableBitwardenVaultService();
  assert.equal((await unavailable.getStatus()).available, false);
  assert.deepEqual(await unavailable.listEntries(), []);
  assert.deepEqual(await unavailable.unlock(SESSION), { ok: false, code: "unavailable" });
  assert.equal((await unavailable.addEntry({ name: "OpenAI", field: "password" })).ok, false);
  const resolver = createApprovedSecretResolver({ pasted: async () => null });
  assert.equal(await resolver("0123456789abcdef"), undefined);
});

test("a stale index read cannot restore a removed reference", async () => {
  const id = "0123456789abcdef";
  let raw = JSON.stringify({ version: 2, entries: [{ id, name: "OpenAI", field: "password" }] });
  let release!: () => void; let started!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const loading = new Promise<void>((resolve) => { started = resolve; });
  let first = true;
  const owner = createBitwardenVaultOwner({ credentials: {
    load: async () => { const snapshot = raw; if (first) { first = false; started(); await gate; } return snapshot; },
    save: async (_key, value) => { raw = value; }, delete: async () => {},
  }, cli: { status: async () => ({ ok: true, status: "unlocked" }), readItem: async () => ({ ok: true, value: VALUE }) } });
  const earlier = owner.resolveApprovedPlaceholder(id);
  await loading;
  const removal = owner.removeEntry(id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  await earlier;
  assert.equal((await removal).ok, true);
  await owner.unlock(SESSION);
  assert.equal(await owner.resolveApprovedPlaceholder(id), undefined);
  assert.deepEqual(await owner.listEntries(), []);
});
