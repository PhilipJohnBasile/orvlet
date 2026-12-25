// Run with: pnpm exec tsx --test tests/terminal-handoff-lease-identity-env.test.ts
// specs/terminal-handoff-after-quit.md, "Process identity": a start time recorded under one locale
// and time zone reads back identically under others, so a live lease holder is never mistaken for
// a reused pid. The writer (this process) and checkers (child processes) run with different TZ and
// LC_ALL. Also (specs/herd.md): report text is cut on whole code points, never leaving a lone
// surrogate.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { grantSessionDriverLease } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-lease.ts";
import { readProcessStart } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-identity.ts";
import { startHerdSocketServer } from "../packages/services/src/herd/adapters/herdSocketServer.ts";
import { scriptedBackend } from "./fixtures/herd-scripted-backend.ts";

const run = promisify(execFile);
const LEASE = fileURLToPath(new URL("../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-lease.ts", import.meta.url));
const IDENTITY = fileURLToPath(new URL("../apps/orvlet-cli/packages/bootstrap/src/app/session-driver-identity.ts", import.meta.url));
const ENVIRONMENTS = [
  { TZ: "UTC", LC_ALL: "C" },
  { TZ: "Europe/London", LC_ALL: "en_GB.UTF-8" },
  { TZ: "Europe/Berlin", LC_ALL: "de_DE.UTF-8" },
  { TZ: "America/Los_Angeles", LC_ALL: "en_US.UTF-8" },
  { TZ: "Asia/Tokyo", LC_ALL: "ja_JP.UTF-8" },
];

test("a recorded start time reads back the same under other time zones and locales", { timeout: 120_000 }, async (t) => {
  const storeDirectory = await mkdtemp(join(tmpdir(), "orvlet-lease-env-"));
  t.after(() => rm(storeDirectory, { recursive: true, force: true }));
  const recorded = await readProcessStart(process.pid);
  assert.ok(recorded, "this platform reports a start time");
  await grantSessionDriverLease({ storeDirectory }, "task-env");
  for (const env of ENVIRONMENTS) {
    const script = `
      import { readProcessStart } from ${JSON.stringify(IDENTITY)};
      import { readLiveSessionDriverLease } from ${JSON.stringify(LEASE)};
      const start = await readProcessStart(${process.pid});
      const live = await readLiveSessionDriverLease({ storeDirectory: ${JSON.stringify(storeDirectory)} }, "task-env");
      console.log(JSON.stringify({ start, live: live !== null }));`;
    const { stdout } = await run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, ...env, LANG: env.LC_ALL },
    });
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!) as { start: string; live: boolean };
    assert.equal(result.start, recorded, `start time under ${env.TZ} / ${env.LC_ALL}`);
    assert.equal(result.live, true, `the live grantor keeps its lease under ${env.TZ} / ${env.LC_ALL}`);
  }
});

test("report text is cut on whole code points", async (t) => {
  const root = await mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "orvlet-herd-cp-"));
  const { backend, reports } = scriptedBackend();
  const server = await startHerdSocketServer({ folder: join(root, ".orvlet", "herd"), backend, name: "herd-1", herdrReports: true, herdrName: "herdr-1" });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const emoji = String.fromCodePoint(0x1f600);
  // 99 ASCII characters then an astral character: a UTF-16 slice at 100 would split its surrogates.
  const agent = `${"a".repeat(99)}${emoji}${emoji}`;
  const message = `${"m".repeat(199)}${emoji}${emoji}`;
  const { createConnection } = await import("node:net");
  await new Promise<void>((done) => {
    const socket = createConnection(server.herdrSocketPath!);
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: "r", method: "pane.report_agent", params: { pane_id: "w1:p3", source: "s", agent, state: "working", message } })}\n`));
    socket.on("data", () => undefined);
    socket.on("close", () => done());
  });
  const [, stored] = reports.at(-1)!;
  for (const text of [stored.agent, stored.message ?? ""]) {
    assert.equal(/[\ud800-\udfff]/u.test(text), false, "no lone surrogate");
    assert.ok(text.endsWith(emoji), "the last kept character is whole");
  }
  assert.equal(Array.from(stored.agent).length, 100);
  assert.equal(Array.from(stored.message ?? "").length, 200);
});
