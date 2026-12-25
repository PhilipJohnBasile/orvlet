// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/financeService.row1485.test.ts
// The Local Host finance service behind the desktop dashboard (specs/personal-finance-workspace.md,
// "Desktop dashboard"): one store under the data root, statement files read once, reports that keep
// currency and statement date, temporary reports that store nothing, disconnect purge, read-only
// admission and file-type and size refusals.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createFinanceService } from "../src/finance/financeService.js";

const fixture = (name: string) => fileURLToPath(new URL(`../../../tests/fixtures/finance/${name}`, import.meta.url));

async function fresh(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-finance-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, service: createFinanceService({ dataRoot: () => root }), store: join(root, "finance", "finance.json") };
}

test("imports, reports with provenance, temporary reports and disconnect", async (t) => {
  const { service, store } = await fresh(t);
  const empty = await service.getOverview();
  assert.deepEqual(empty.connections, []);

  const connected = await service.connect({ label: "Checking" });
  const connectionId = connected.connections[0]!.id;
  assert.equal(connected.connections[0]!.access, "read-only");
  const first = await service.importStatement({ connectionId, filePath: fixture("checking-2026-08.csv"), accountId: "checking", currency: "USD" });
  assert.equal(first.record.currency, "USD");
  assert.equal(first.record.sourceName, "checking-2026-08.csv");
  await service.importStatement({ connectionId, filePath: fixture("checking-2026-09.csv"), accountId: "checking", currency: "USD" });
  const again = await service.importStatement({ connectionId, filePath: fixture("checking-2026-09.csv"), accountId: "checking", currency: "USD" });
  assert.equal(again.record.addedCount, 0, "an overlapping statement adds nothing");
  await service.importStatement({ connectionId, filePath: fixture("travel-eur-2026-09.csv"), accountId: "travel" });

  const before = await readFile(store);
  const spending = await service.report({ kind: "spending", temporary: true });
  assert.equal(spending.temporary, true);
  assert.deepEqual((await readFile(store)).equals(before), true, "a temporary report leaves the store byte-identical");
  assert.equal(spending.report.kind, "spending");
  const currencies = spending.report.rows.map((row) => row.currency).sort();
  assert.deepEqual(currencies, ["EUR", "USD"], "currencies are never summed together");
  for (const row of spending.report.rows) assert.match(row.statementDate, /^\d{4}-\d{2}-\d{2}$/u);
  for (const line of spending.text.split("\n").filter((value) => value.startsWith("Spending"))) assert.match(line, /statement \d{4}-\d{2}-\d{2}, (USD|EUR)/u);
  assert.match(spending.summaryPrompt, /Keep every statement date and currency exactly as given/u);
  assert.doesNotMatch(spending.summaryPrompt, /GROCERY MART,-54\.20/u, "no raw ledger rows reach the summary input");

  const stored = await service.report({ kind: "subscriptions", temporary: false });
  assert.ok(stored.report.rows.length >= 1);
  assert.equal((await service.getOverview()).storedReportCount, 1);

  await service.setGoal({ connectionId, name: "Holiday", accountId: "checking", currency: "USD", target: "1000" });
  const goals = await service.report({ kind: "goals", temporary: true });
  assert.equal(goals.report.kind, "goals");

  const admitted = await service.admitAction({ connectionId, kind: "summarize" });
  assert.equal(admitted.admitted, true);
  for (const kind of ["payment", "transfer", "trade", "order", "anything"]) {
    assert.equal((await service.admitAction({ connectionId, kind })).admitted, false, kind);
  }

  const gone = await service.disconnect({ connectionId });
  assert.equal(gone.removed.reports, 1);
  assert.equal(gone.overview.connections.length, 0);
  assert.equal(gone.overview.goals.length, 0);
  assert.equal(gone.overview.storedReportCount, 0);
  const after = await service.report({ kind: "spending", temporary: true });
  assert.equal(after.report.rows.length, 0, "a later session sees nothing of a disconnected source");
});

test("statement files are checked before they are read", async (t) => {
  const { root, service } = await fresh(t);
  const { connections } = await service.connect({ label: "Checking" });
  const connectionId = connections[0]!.id;
  await assert.rejects(service.importStatement({ connectionId, filePath: "relative.csv", accountId: "a", currency: "USD" }), /must be absolute/u);
  await writeFile(join(root, "notes.txt"), "Date,Description,Amount\n");
  await assert.rejects(service.importStatement({ connectionId, filePath: join(root, "notes.txt"), accountId: "a", currency: "USD" }), /\.csv, \.ofx or \.qfx/u);
  await assert.rejects(service.importStatement({ connectionId, filePath: join(root, "missing.csv"), accountId: "a", currency: "USD" }), /regular file of at most 10 MiB/u);
  await writeFile(join(root, "big.csv"), Buffer.alloc(10 * 1024 * 1024 + 1, 0x41));
  await assert.rejects(service.importStatement({ connectionId, filePath: join(root, "big.csv"), accountId: "a", currency: "USD" }), /regular file of at most 10 MiB/u);
  await assert.rejects(service.importStatement({ connectionId, filePath: fixture("checking-2026-08.csv"), accountId: "a" }), /currency/iu, "a CSV without a currency is refused");
  await assert.rejects(service.report({ kind: "payments" as never, temporary: true }), /spending, subscriptions, upcoming or goals/u);
  await assert.rejects(service.connect({ label: " " }), /label is required/u);
});
