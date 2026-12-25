import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { rpcFailure, verifyLedgerMainLog } from "./fixtures/ledger-desktop-diagnostics.mjs";

test("the packaged ledger check counts early error levels and warning RPC failures without retaining bodies", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ledger-diagnostics-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const logs = join(home, ".orvlet", "v2", "logs");
  await mkdir(logs, { recursive: true });
  const report = { home, errors: [] };
  const file = join(logs, "2026-12-13.log");
  await writeFile(file, [
    "[timestamp] [error] [pid:500] [main] private-text",
    "[timestamp] [error] [pid:500] [host] private-text",
    "[timestamp] [warn] [pid:500] [host] [rpc:call] foo FAIL TypeError",
    "[timestamp] [warn] [pid:500] [host] harmless",
    "[timestamp] [error] [pid:501] [main] other-process",
  ].join("\n"));
  await verifyLedgerMainLog(report, 500);
  assert.deepEqual(report.fileDiagnostics, { records: 4, errors: 2, rpc: 1 });
  assert.equal(report.errors.length, 3);
  assert.ok(report.errors.every(line => /^Desktop log failure [a-f0-9]{64}$/u.test(line)));
  assert.equal(rpcFailure("[rpc:call] ok"), false);
  assert.equal(rpcFailure("[rpc:call] foo FAIL"), true);
  await assert.rejects(verifyLedgerMainLog(report, 502), /No structured log lines/u);
});
