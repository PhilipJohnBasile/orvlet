// Row 1025: Main's client for the app lock helper (specs/desktop-app-lock-v153-row-1025.md,
// "Authentication"). Stand-in helpers are small shell scripts that answer the helper protocol; they
// never touch LocalAuthentication. The last test runs the real built helper's `status` command,
// which never shows a sheet, and is skipped when the helper is not built on this machine.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";
import {
  AppLockAuthenticationError,
  createDesktopAppLockAuthenticator,
} from "../packages/desktop/src/main/desktopAppLockAuthenticator.ts";

const scratch = await mkdtemp(join(tmpdir(), "orvlet-app-lock-helper-"));
after(() => rm(scratch, { recursive: true, force: true }));

async function standIn(name: string, statusAnswer: string, authenticateBody: string): Promise<string> {
  const path = join(scratch, name);
  await writeFile(
    path,
    `#!/bin/sh\ncase "$1" in\n  status) echo '${statusAnswer}' ;;\n  authenticate) ${authenticateBody} ;;\n  *) exit 2 ;;\nesac\n`,
  );
  await chmod(path, 0o755);
  return path;
}

const AVAILABLE = '{"ok":true,"available":true,"method":"password"}';

function authenticator(helperPath: string | null, extra: { touchID?: boolean; electronPrompts?: string[]; platform?: NodeJS.Platform; timeoutMs?: number } = {}) {
  return createDesktopAppLockAuthenticator({
    platform: extra.platform ?? "darwin",
    helperPath,
    canPromptTouchID: () => extra.touchID === true,
    promptTouchID: async (reason) => {
      extra.electronPrompts?.push(reason);
    },
    statusTimeoutMs: 5_000,
    authenticateTimeoutMs: extra.timeoutMs ?? 5_000,
  });
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => error instanceof AppLockAuthenticationError && error.code === code);
}

test("status from the helper decides availability and the helper path; success needs ok:true", async () => {
  const helper = await standIn("ok", AVAILABLE, `echo '{"ok":true}'`);
  const electronPrompts: string[] = [];
  const subject = authenticator(helper, { touchID: true, electronPrompts });
  assert.deepEqual(await subject.availability(), { available: true, method: "password", via: "helper" });
  assert.equal(await subject.canAuthenticate(), true);
  await subject.authenticate("unlock Orvlet");
  assert.deepEqual(electronPrompts, [], "the helper path does not also use Electron's Touch ID");
});

test("every helper answer other than ok:true is a failure", async () => {
  const cases: Array<[string, string, string]> = [
    ["cancel", `echo '{"ok":false,"error":"cancelled"}'`, "cancelled"],
    ["failed", `echo '{"ok":false,"error":"failed"}'`, "failed"],
    ["string-ok", `echo '{"ok":"true"}'`, "failed"],
    ["garbage", "echo hello", "unreadable"],
    ["silent", "exit 0", "unreadable"],
    ["array", "echo '[true]'", "unreadable"],
  ];
  for (const [name, body, code] of cases) {
    const subject = authenticator(await standIn(name, AVAILABLE, body), { touchID: true });
    await rejectsWith(subject.authenticate("unlock Orvlet"), code);
  }
});

test("a helper that never answers is killed and reported as a timeout", async () => {
  const subject = authenticator(await standIn("hang", AVAILABLE, "exec sleep 30"), { timeoutMs: 300 });
  const started = Date.now();
  await rejectsWith(subject.authenticate("unlock Orvlet"), "timeout");
  assert.ok(Date.now() - started < 5_000);
});

test("cancel closes the helper's standard input and the prompt ends as cancelled", async () => {
  // The stand-in waits for end of input exactly like the real helper and then answers cancelled.
  const subject = authenticator(
    await standIn("wait-stdin", AVAILABLE, `cat >/dev/null; echo '{"ok":false,"error":"cancelled"}'`),
  );
  let settled = false;
  const pending = subject.authenticate("unlock Orvlet").finally(() => {
    settled = true;
  });
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(settled, false, "the prompt waits while Main keeps the input open");
  subject.cancel();
  await rejectsWith(pending, "cancelled");
});

test("a second prompt while one is in flight is refused", async () => {
  const subject = authenticator(await standIn("busy", AVAILABLE, `cat >/dev/null; echo '{"ok":false,"error":"cancelled"}'`));
  const first = subject.authenticate("unlock Orvlet");
  await new Promise((done) => setTimeout(done, 200));
  await rejectsWith(subject.authenticate("unlock Orvlet"), "busy");
  subject.cancel();
  await rejectsWith(first, "cancelled");
});

test("without a usable helper Electron's Touch ID is used, and without either nothing authenticates", async () => {
  const electronPrompts: string[] = [];
  const missing = authenticator(join(scratch, "does-not-exist"), { touchID: true, electronPrompts });
  assert.deepEqual(await missing.availability(), { available: true, method: "touchID", via: "electron" });
  await missing.authenticate("unlock Orvlet");
  assert.deepEqual(electronPrompts, ["unlock Orvlet"]);

  const unavailableHelper = await standIn("no-password", '{"ok":true,"available":false,"method":"none"}', "exit 9");
  const noPassword = authenticator(unavailableHelper, { touchID: false });
  assert.deepEqual(await noPassword.availability(), { available: false, method: "none", via: "none" });
  await rejectsWith(noPassword.authenticate("unlock Orvlet"), "unavailable");

  const broken = authenticator(await standIn("broken-status", "not json", "exit 9"), { touchID: false });
  assert.equal(await broken.canAuthenticate(), false);

  const otherPlatform = authenticator(await standIn("linux", AVAILABLE, `echo '{"ok":true}'`), { platform: "linux", touchID: true });
  assert.equal(await otherPlatform.canAuthenticate(), false);
  await rejectsWith(otherPlatform.authenticate("unlock Orvlet"), "unavailable");
});

async function scripted(name: string, statusBody: string, authenticateBody: string): Promise<string> {
  const path = join(scratch, name);
  await writeFile(
    path,
    `#!/bin/sh\ncase "$1" in\n  status) ${statusBody} ;;\n  authenticate) ${authenticateBody} ;;\n  *) exit 2 ;;\nesac\n`,
  );
  await chmod(path, 0o755);
  return path;
}

// Verifier probe A (row 1025 repair): a cancel issued while the authenticator is still running the
// helper's `status` used to be lost, so the `authenticate` sheet was started anyway and stayed up
// until its timeout.
test("a cancel during the availability check ends the prompt and never starts the helper's authenticate", async () => {
  const marker = join(scratch, "slow-status-authenticate-started");
  const helper = await scripted(
    "slow-status",
    `sleep 1; echo '${AVAILABLE}'`,
    `touch '${marker}'; cat >/dev/null; echo '{"ok":false,"error":"cancelled"}'`,
  );
  const subject = authenticator(helper, { timeoutMs: 3_000 });
  const started = Date.now();
  const pending = subject.authenticate("unlock Orvlet");
  await new Promise((done) => setTimeout(done, 100));
  subject.cancel();
  await rejectsWith(pending, "cancelled");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2_500, `the cancelled prompt settled in ${elapsed} ms, not at the helper timeout`);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(existsSync(marker), false, "the helper's authenticate never ran, so no sheet was shown");

  // The cancel applies only to prompts requested before it: the next prompt is not busy and runs.
  const next = authenticator(await scripted("slow-status-ok", `sleep 0.2; echo '${AVAILABLE}'`, `echo '{"ok":true}'`));
  next.cancel();
  await next.authenticate("unlock Orvlet");
  const reused = authenticator(
    await scripted("slow-status-reuse", `sleep 0.5; echo '${AVAILABLE}'`, `echo '{"ok":true}'`),
  );
  const first = reused.authenticate("unlock Orvlet");
  await new Promise((done) => setTimeout(done, 100));
  reused.cancel();
  await rejectsWith(first, "cancelled");
  await reused.authenticate("unlock Orvlet");
});

test("a second prompt requested during the first one's availability check is refused before any helper sheet", async () => {
  const counter = join(scratch, "concurrent-authenticate-count");
  const helper = await scripted(
    "concurrent",
    `sleep 0.5; echo '${AVAILABLE}'`,
    `echo x >> '${counter}'; cat >/dev/null; echo '{"ok":false,"error":"cancelled"}'`,
  );
  const subject = authenticator(helper);
  const first = subject.authenticate("unlock Orvlet");
  await new Promise((done) => setTimeout(done, 50));
  await rejectsWith(subject.authenticate("unlock Orvlet"), "busy");
  await new Promise((done) => setTimeout(done, 900));
  subject.cancel();
  await rejectsWith(first, "cancelled");
  assert.equal((await readFile(counter, "utf8")).trim().split("\n").length, 1, "only one authenticate ran");
});

// Verifier probe B: a success that races the cancel is still a cancellation.
test("a success answered after Main cancelled the prompt is reported as cancelled", async () => {
  const subject = authenticator(await scripted("late-ok", `echo '${AVAILABLE}'`, `cat >/dev/null; echo '{"ok":true}'`));
  const pending = subject.authenticate("unlock Orvlet");
  await new Promise((done) => setTimeout(done, 200));
  subject.cancel();
  await rejectsWith(pending, "cancelled");
});

// Verifier probe C: the client used to ignore the helper's exit status.
test("an ok answer counts only when the helper exits with status 0", async () => {
  const badAuthenticate = authenticator(await scripted("ok-exit-3", `echo '${AVAILABLE}'`, `echo '{"ok":true}'; exit 3`));
  await rejectsWith(badAuthenticate.authenticate("unlock Orvlet"), "exit-status");

  const killed = authenticator(await scripted("ok-then-signal", `echo '${AVAILABLE}'`, `echo '{"ok":true}'; kill -9 $$`));
  await rejectsWith(killed.authenticate("unlock Orvlet"), "exit-status");

  const badStatus = authenticator(await scripted("status-exit-3", `echo '${AVAILABLE}'; exit 3`, `echo '{"ok":true}'`), {
    touchID: false,
  });
  assert.deepEqual(await badStatus.availability(), { available: false, method: "none", via: "none" });
  await rejectsWith(badStatus.authenticate("unlock Orvlet"), "unavailable");
});

const realHelper = resolve(import.meta.dirname, "../packages/desktop/resources/app-lock/orvlet-app-lock");
test(
  "the real built helper answers status without showing anything",
  { skip: process.platform !== "darwin" || !existsSync(realHelper) ? "the app lock helper is not built here" : false },
  async () => {
    const { stdout } = await promisify(execFile)(realHelper, ["status"], { timeout: 10_000 });
    const answer = JSON.parse(stdout.trim()) as { ok: boolean; available: boolean; method: string };
    assert.equal(answer.ok, true);
    assert.equal(typeof answer.available, "boolean");
    assert.ok(["touchID", "opticID", "password", "none"].includes(answer.method));
    const subject = authenticator(realHelper, { touchID: false });
    const availability = await subject.availability();
    assert.equal(availability.via, answer.available ? "helper" : "none");
    console.log(`real helper status: ${JSON.stringify(answer)}`);
  },
);
