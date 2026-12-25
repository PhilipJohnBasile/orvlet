// Row 3241 (specs/bitwarden-vault-row3241.md): the Bitwarden CLI boundary. A disposable stand-in
// `bw` executable and injected runners only; no real Bitwarden executable, account, session or
// vault is read.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBitwardenCli, runBitwardenCli, type BitwardenRunOutcome } from "../src/bitwarden-cli-node.js";
import {
  emptyBitwardenVaultIndex,
  isBitwardenFieldSelector,
  isBitwardenItemName,
  isBitwardenSession,
  parseBitwardenVaultIndex,
} from "../src/bitwarden-vault.js";

const ITEM = {
  object: "item",
  id: "11111111-2222-3333-4444-555555555555",
  name: "OpenAI",
  type: 1,
  login: { username: "ada@example.test", password: "sk-fixture-3241-value" },
  notes: "fixture note",
  fields: [
    { name: "Account", value: "fixture-account", type: 0 },
    { name: "Duplicate", value: "one", type: 0 },
    { name: "Duplicate", value: "two", type: 0 },
  ],
};

test("item names, fields, sessions, aliases and the reference-only index are validated", () => {
  for (const ok of ["OpenAI", "Work VPN", "a".repeat(200), "café"]) assert.equal(isBitwardenItemName(ok), true, ok);
  for (const bad of ["", " leading", "trailing ", "-option", "line\nbreak", "a".repeat(201), "\u0000"]) {
    assert.equal(isBitwardenItemName(bad), false, bad);
  }
  for (const ok of ["password", "username", "notes", "custom:Token", "custom:a:b"]) assert.equal(isBitwardenFieldSelector(ok), true, ok);
  for (const bad of ["", "password ", "custom:", "custom: token", "item.password", "totp"]) assert.equal(isBitwardenFieldSelector(bad), false, bad);

  const id = "0123456789abcdef";

  for (const ok of ["5PBYGU+5yt3RHcCjoeJKx/wByU34vokGRZjXpSH7Ylo8w==", "short"]) assert.equal(isBitwardenSession(ok), true, ok);
  for (const bad of ["", " with-space", "with space", "line\nbreak", "x".repeat(4_097)]) assert.equal(isBitwardenSession(bad), false, bad);

  const valid = { version: 2, entries: [{ id, name: "OpenAI", field: "password" }] };
  assert.deepEqual(parseBitwardenVaultIndex(JSON.stringify(valid)), { ok: true, index: valid });
  assert.deepEqual(parseBitwardenVaultIndex(null), { ok: true, index: emptyBitwardenVaultIndex() });
  assert.equal(parseBitwardenVaultIndex("not json").ok, false);
  assert.equal(parseBitwardenVaultIndex(JSON.stringify({ ...valid, entries: [{ ...valid.entries[0]!, id: "not-an-alias" }] })).ok, false, "an invalid alias is unreadable");
  assert.equal(parseBitwardenVaultIndex(JSON.stringify({ ...valid, entries: [valid.entries[0], valid.entries[0]] })).ok, false, "duplicate ids are unreadable");
  assert.equal(parseBitwardenVaultIndex(JSON.stringify({ ...valid, value: "secret" })).ok, false, "unknown keys are refused");
});

test("only the requested field is returned; malformed, empty, duplicate and oversized values are unset", async () => {
  const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
  const run = async (args: readonly string[], env: NodeJS.ProcessEnv): Promise<BitwardenRunOutcome> => {
    calls.push({ args, env });
    return { kind: "exit", code: 0, stdout: JSON.stringify(ITEM), stderr: "" };
  };
  const cli = createBitwardenCli({ run, env: { PATH: "/fixture/bin", BW_SESSION: "ambient-should-go", BW_PASSWORD: "ambient-password" } });
  const session = "5PBYGU+5yt3RHcCjoeJKx/wByU34vokGRZjXpSH7Ylo8w==";

  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "password", session }), { ok: true, value: "sk-fixture-3241-value" });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "username", session }), { ok: true, value: "ada@example.test" });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "notes", session }), { ok: true, value: "fixture note" });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "custom:Account", session }), { ok: true, value: "fixture-account" });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "custom:Duplicate", session }), { ok: false, code: "notFound" });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "custom:Missing", session }), { ok: false, code: "notFound" });

  // The session travels only in the environment; ambient Bitwarden credentials are removed.
  for (const call of calls) {
    assert.deepEqual(call.args, ["get", "item", "OpenAI", "--nointeraction"]);
    assert.equal(call.env.BW_SESSION, session);
    assert.equal(call.env.BW_PASSWORD, undefined);
    assert.equal(JSON.stringify(call.args).includes(session), false);
  }
  assert.equal(calls.length, 6, "one process per request, no retries");

  const value = (item: unknown, field: "password" | "username" | "notes" | "custom:x" = "password") =>
    createBitwardenCli({ run: async () => ({ kind: "exit", code: 0, stdout: JSON.stringify(item), stderr: "" }) }).readItem({ name: "X", field, session });
  assert.deepEqual(await value({ name: "X", login: {} }), { ok: false, code: "notFound" });
  assert.deepEqual(await value({ name: "X", login: { password: "" } }), { ok: false, code: "notFound" });
  assert.deepEqual(await value({ name: "X", login: { password: "x".repeat(70_000) } }), { ok: false, code: "overflow" });
  assert.deepEqual(
    await createBitwardenCli({ run: async () => ({ kind: "exit", code: 0, stdout: "not json", stderr: "" }) }).readItem({ name: "X", field: "password", session }),
    { ok: false, code: "malformed" },
  );
  assert.deepEqual(
    await createBitwardenCli({ run: async () => ({ kind: "exit", code: 0, stdout: JSON.stringify({ login: "wrong shape" }), stderr: "" }) }).readItem({ name: "X", field: "password", session }),
    { ok: false, code: "malformed" },
  );
});

test("locked, unauthenticated, not-found and refused outcomes fail closed without retry", async () => {
  const session = "fixture-session-value";
  const failing = (code: number, stderr: string) =>
    createBitwardenCli({ run: async () => ({ kind: "exit", code, stdout: "", stderr }) }).readItem({ name: "X", field: "password", session });
  assert.deepEqual(await failing(1, "Vault is locked."), { ok: false, code: "locked" });
  assert.deepEqual(await failing(1, "Invalid session key."), { ok: false, code: "locked" });
  assert.deepEqual(await failing(1, "You are not logged in."), { ok: false, code: "unauthenticated" });
  assert.deepEqual(await failing(1, "Not found."), { ok: false, code: "notFound" });
  assert.deepEqual(await failing(1, "More than one result was found."), { ok: false, code: "notFound" });
  assert.deepEqual(await failing(2, "Access denied."), { ok: false, code: "unavailable" });
  assert.deepEqual(await createBitwardenCli({ run: async () => ({ kind: "unavailable" }) }).readItem({ name: "X", field: "password", session }), { ok: false, code: "unavailable" });
  assert.deepEqual(await createBitwardenCli({ run: async () => ({ kind: "overflow" }) }).readItem({ name: "X", field: "password", session }), { ok: false, code: "overflow" });

  let calls = 0;
  const refused = createBitwardenCli({
    run: async () => {
      calls += 1;
      return { kind: "exit", code: 1, stdout: "", stderr: "Vault is locked." };
    },
  });
  await refused.readItem({ name: "X", field: "password", session });
  assert.equal(calls, 1, "a refusal is not retried");
});

test("status validates the session and maps the CLI state", async () => {
  const session = "fixture-session-value";
  const status = (outcome: BitwardenRunOutcome) =>
    createBitwardenCli({ run: async () => outcome }).status(session);
  assert.deepEqual(await status({ kind: "exit", code: 0, stdout: '{"status":"unlocked"}', stderr: "" }), { ok: true, status: "unlocked" });
  assert.deepEqual(await status({ kind: "exit", code: 0, stdout: '{"status":"locked"}', stderr: "" }), { ok: true, status: "locked" });
  assert.deepEqual(await status({ kind: "exit", code: 0, stdout: '{"status":"unauthenticated"}', stderr: "" }), { ok: true, status: "unauthenticated" });
  assert.deepEqual(await status({ kind: "exit", code: 0, stdout: "not json", stderr: "" }), { ok: false, code: "malformed" });
  assert.deepEqual(await createBitwardenCli({ run: async () => ({ kind: "exit", code: 0, stdout: "{}", stderr: "" }) }).status("bad session"), { ok: false, code: "malformed" });
  assert.deepEqual(await createBitwardenCli({ run: async () => ({ kind: "unavailable" }) }).status(session), { ok: false, code: "unavailable" });
});

test("a lookup that never answers is bounded and aborts", async () => {
  let aborted = false;
  const cli = createBitwardenCli({
    readTimeoutMs: 50,
    run: (_args, _env, signal) =>
      new Promise<BitwardenRunOutcome>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ kind: "aborted" });
        });
      }),
  });
  const started = Date.now();
  assert.deepEqual(await cli.readItem({ name: "X", field: "password", session: "fixture-session-value" }), { ok: false, code: "timeout" });
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 2_000);
});

test("through a real stand-in process: args and environment, a non-zero exit, and a killed child", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bw-3241-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bw = join(dir, "bw");
  const calls = join(dir, "calls.txt");
  const sessions = join(dir, "sessions.txt");
  const itemFile = join(dir, "item.json");
  await writeFile(itemFile, JSON.stringify(ITEM));
  await writeFile(
    bw,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nprintf '%s\\n' "\${BW_SESSION:-}" >> "${sessions}"\nif [ "$1" = status ]; then printf '{"status":"unlocked"}'; exit 0; fi\nif [ "$1" = get ]; then cat "${itemFile}"; exit 0; fi\nexit 2\n`,
  );
  await chmod(bw, 0o755);
  const session = "5PBYGU+5yt3RHcCjoeJKx/wByU34vokGRZjXpSH7Ylo8w==";
  const env = { PATH: process.env.PATH, SESSION_FILE: sessions };
  const cli = createBitwardenCli({ run: runBitwardenCli(bw), env });

  assert.deepEqual(await cli.status(session), { ok: true, status: "unlocked" });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "password", session }), { ok: true, value: "sk-fixture-3241-value" });
  assert.match(await readFile(calls, "utf8"), /^status --nointeraction\n/mu);
  assert.match(await readFile(calls, "utf8"), /^get item OpenAI --nointeraction\n/mu);
  assert.doesNotMatch(await readFile(calls, "utf8"), /5PBYGU/u, "the session is never an argument");
  assert.deepEqual((await readFile(sessions, "utf8")).trim().split("\n"), [session, session]);

  const missing = createBitwardenCli({ run: runBitwardenCli(join(dir, "no-such-bw")), env });
  assert.deepEqual(await missing.readItem({ name: "OpenAI", field: "password", session }), { ok: false, code: "unavailable" });

  const failing = join(dir, "bw-failing");
  await writeFile(failing, `#!/bin/sh\necho "Vault is locked." >&2\nexit 1\n`);
  await chmod(failing, 0o755);
  const closed = createBitwardenCli({ run: runBitwardenCli(failing), env });
  assert.deepEqual(await closed.readItem({ name: "OpenAI", field: "password", session }), { ok: false, code: "locked" });

  const slow = join(dir, "bw-slow");
  const pidFile = join(dir, "pid.txt");
  await writeFile(slow, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 10\n`);
  await chmod(slow, 0o755);
  const bounded = createBitwardenCli({ run: runBitwardenCli(slow), env, readTimeoutMs: 100 });
  assert.deepEqual(await bounded.readItem({ name: "OpenAI", field: "password", session }), { ok: false, code: "timeout" });
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(pid > 0);
  let alive = true;
  for (let attempt = 0; attempt < 20 && alive; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, "the timed-out child is killed");
});

test("search matches never resolve a different item name and CLI cannot prompt", async () => {
  const cli = createBitwardenCli({ run: async () => {
    return { kind: "exit", code: 0, stdout: JSON.stringify({ ...ITEM, name: "Other OpenAI" }), stderr: "" };
  } });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "password", session: "fixture-session" }), { ok: false, code: "notFound" });
});

test("Bitwarden status and reads explicitly refuse interactive prompts", async () => {
  const calls: readonly string[][] = [];
  const cli = createBitwardenCli({ run: async (args) => {
    (calls as string[][]).push([...args]);
    return { kind: "exit", code: 0, stdout: JSON.stringify(args.includes("status") ? { status: "unlocked" } : ITEM), stderr: "" };
  } });
  await cli.status("fixture-session");
  await cli.readItem({ name: "OpenAI", field: "password", session: "fixture-session" });
  assert.equal(calls.length, 2);
  for (const args of calls) assert.ok(args.includes("--nointeraction"));
});

test("values cannot exceed the existing secret response bound", async () => {
  const cli = createBitwardenCli({ run: async () => ({ kind: "exit", code: 0, stdout: JSON.stringify({ ...ITEM, login: { password: "x".repeat(16_385) } }), stderr: "" }) });
  assert.deepEqual(await cli.readItem({ name: "OpenAI", field: "password", session: "fixture-session" }), { ok: false, code: "overflow" });
});
