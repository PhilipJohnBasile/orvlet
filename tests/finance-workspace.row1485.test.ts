// Run with: pnpm exec tsx --test tests/finance-workspace.row1485.test.ts
// specs/personal-finance-workspace.md: real statement files on disk, a real JSON store file, no network.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  FinanceError,
  FinanceWorkspace,
  parseCsvStatement,
  openFinanceSession,
  parseAmountToMinor,
  parseOfxStatement,
  renderReportText,
} from "../apps/orvlet-cli/packages/cli/src/finance/index.ts";

const fixture = (name: string) => readFile(fileURLToPath(new URL(`./fixtures/finance/${name}`, import.meta.url)), "utf8");

async function fresh() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-finance-"));
  const filePath = join(dir, "finance.json");
  const ws = await FinanceWorkspace.open({
    filePath,
    categoryRules: [
      { contains: "netflix", category: "subscriptions" },
      { contains: "gym", category: "health" },
      { contains: "grocery", category: "food" },
    ],
  });
  return { dir, filePath, ws };
}

async function importAll(ws: FinanceWorkspace) {
  const c = await ws.connect("Local statements");
  const a = await ws.importStatement(
    c.id,
    parseCsvStatement(await fixture("checking-2026-08.csv"), { accountId: "CHK-1", currency: "USD", statementDate: "2026-08-31" }),
    "checking-2026-08.csv",
  );
  const b = await ws.importStatement(
    c.id,
    parseCsvStatement(await fixture("checking-2026-09.csv"), { accountId: "CHK-1", currency: "USD", statementDate: "2026-09-30" }),
    "checking-2026-09.csv",
  );
  const s = await ws.importStatement(c.id, parseOfxStatement(await fixture("savings-2026-09.ofx")), "savings-2026-09.ofx");
  return { c, a, b, s };
}

test("gate 1: overlapping statements reconcile without double-counting; real repeats survive; transfers pair", async () => {
  const { dir, ws } = await fresh();
  try {
    const { c, a, b, s } = await importAll(ws);
    assert.equal(a.addedCount, 7);
    assert.equal(b.addedCount, 3, "two overlapping rows are duplicates");
    assert.equal(b.duplicateCount, 2);
    assert.equal(s.addedCount, 2);
    const txs = ws.transactions([c.id]);
    assert.equal(txs.length, 12);
    assert.equal(txs.filter((t) => t.description === "GROCERY MART").length, 2, "two real same-day purchases are kept");
    const overlap = txs.find((t) => t.externalId === "c-6")!;
    assert.equal(overlap.sourceImportIds.length, 2);
    assert.equal(overlap.statementDate, "2026-09-30");
    const transfer = txs.filter((t) => t.internalTransferWith);
    assert.equal(transfer.length, 2, "checking-out and savings-in are one internal transfer");

    const session = openFinanceSession(ws, { temporary: false });
    const spending = (await session.spending()).report;
    assert.equal(spending.kind, "spending");
    if (spending.kind !== "spending") return;
    const row = spending.rows[0]!;
    // 15.49*3 + 54.20*2 + 32*2 = 46.47 + 108.40 + 64 = 218.87; the 300.00 transfer is excluded.
    assert.equal(row.totalSpentMinor, 21887);
    assert.equal(row.totalIncomeMinor, 500000 + 112);
    assert.equal(row.excludedInternalTransfers, 2);
    assert.equal(row.currency, "USD");
    assert.equal(row.statementDate, "2026-09-30");
    assert.equal(row.importIds.length, 3);
    // Re-importing the same file adds nothing.
    const again = await ws.importStatement(
      c.id,
      parseCsvStatement(await fixture("checking-2026-09.csv"), { accountId: "CHK-1", currency: "USD", statementDate: "2026-09-30" }),
      "again.csv",
    );
    assert.equal(again.addedCount, 0);
    assert.equal(ws.transactions([c.id]).length, 12);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("subscriptions, upcoming payments and goals are source-bound with statement date and currency", async () => {
  const { dir, ws } = await fresh();
  try {
    const { c } = await importAll(ws);
    await ws.setGoal({ connectionId: c.id, name: "Emergency fund", accountId: "SAV-1", currency: "USD", target: "5000.00" });
    const session = openFinanceSession(ws, { temporary: false });
    const subs = (await session.subscriptions()).report;
    assert.equal(subs.kind, "subscriptions");
    if (subs.kind !== "subscriptions") return;
    assert.deepEqual(
      subs.rows.map((r) => [r.merchant, r.cadence, r.amountMinor, r.occurrences]),
      [["netflix", "monthly", 1549, 3]],
      "two gym payments are not enough to call a subscription",
    );
    const up = await session.upcoming(35);
    assert.equal(up.report.kind, "upcoming");
    if (up.report.kind !== "upcoming") return;
    assert.equal(up.report.rows[0]!.expectedDate, "2026-10-02");
    assert.equal(up.report.rows[0]!.asOf, "2026-09-30");
    assert.equal(up.report.rows[0]!.currency, "USD");
    const goals = await session.goals();
    if (goals.report.kind !== "goals") return;
    const g = goals.report.rows[0]!;
    assert.deepEqual([g.savedMinor, g.remainingMinor, g.percent, g.statementDate, g.currency], [180112, 319888, 36, "2026-09-30", "USD"]);
    for (const text of [up.text, goals.text]) assert.match(text, /USD/);
    assert.match(goals.text, /statement 2026-09-30/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gate 3: currency is mandatory, never summed across currencies, dates are never guessed", async () => {
  const { dir, ws } = await fresh();
  try {
    assert.throws(
      () => parseCsvStatement("Date,Description,Amount\n2026-01-01,X,-1.00\n", { accountId: "A" }),
      (e) => e instanceof FinanceError && e.code === "currency_required",
    );
    assert.throws(
      () => parseCsvStatement("Date,Description,Amount\n03/04/2026,X,-1.00\n", { accountId: "A", currency: "USD" }),
      (e) => e instanceof FinanceError && e.code === "ambiguous_date",
    );
    assert.throws(
      () => parseCsvStatement("Date,Description,Amount,Currency\n2026-01-01,X,-1.00,EUR\n", { accountId: "A", currency: "USD" }),
      (e) => e instanceof FinanceError && e.code === "mixed_currency",
    );
    const mdy = parseCsvStatement("Date,Description,Amount\n03/04/2026,X,-1.00\n", { accountId: "A", currency: "USD", dateFormat: "mdy" });
    assert.equal(mdy.transactions[0]!.postedDate, "2026-03-04");
    assert.equal(mdy.statementDateSource, "derived-from-last-transaction");

    const { c } = await importAll(ws);
    await ws.importStatement(c.id, parseCsvStatement(await fixture("travel-eur-2026-09.csv"), { accountId: "TRV-1", statementDate: "2026-09-30" }), "travel.csv");
    const out = (await openFinanceSession(ws, { temporary: true }).spending()).report;
    if (out.kind !== "spending") return;
    assert.deepEqual(out.rows.map((r) => [r.currency, r.totalSpentMinor]), [["EUR", 21850], ["USD", 21887]]);
    assert.ok(out.rows.every((r) => r.statementDate === "2026-09-30" && r.importIds.length > 0));
    assert.match(renderReportText(out), /218\.50 EUR/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gate 2: disconnect purges data and derived reports from memory and the store file; reconnecting starts empty", async () => {
  const { dir, filePath, ws } = await fresh();
  try {
    const { c } = await importAll(ws);
    await ws.setGoal({ connectionId: c.id, name: "Fund", accountId: "SAV-1", currency: "USD", target: "100.00" });
    const session = openFinanceSession(ws, { temporary: false });
    await session.spending();
    await session.subscriptions();
    assert.equal(session.recall().length, 2);
    assert.match(await readFile(filePath, "utf8"), /GROCERY MART/);

    const removed = await ws.disconnect(c.id);
    assert.deepEqual(removed, { transactions: 12, imports: 3, goals: 1, reports: 2 });
    const bytes = await readFile(filePath, "utf8");
    for (const needle of ["GROCERY MART", "NETFLIX", "SAV-1", "grocery", c.id]) assert.ok(!bytes.includes(needle), needle);
    assert.equal(ws.storedReports().length, 0);
    assert.equal(session.recall().length, 0);
    const empty = await session.spending();
    assert.equal(empty.report.kind === "spending" && empty.report.rows.length, 0);
    assert.throws(() => openFinanceSession(ws, { temporary: false, connectionIds: [c.id] }), FinanceError);

    // A reopened workspace and a new connection see none of it.
    const reopened = await FinanceWorkspace.open({ filePath });
    const c2 = await reopened.connect("Local statements");
    assert.notEqual(c2.id, c.id);
    assert.equal(reopened.transactions().length, 0);
    assert.equal(openFinanceSession(reopened, { temporary: false }).recall().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gate 2: a temporary session stores nothing and cannot be reused after close", async () => {
  const { dir, filePath, ws } = await fresh();
  try {
    const { c } = await importAll(ws);
    const before = await readFile(filePath, "utf8");
    const temp = openFinanceSession(ws, { temporary: true });
    const r = await temp.spending();
    assert.ok(r.text.length > 0);
    await temp.subscriptions();
    assert.equal(temp.recall().length, 0);
    assert.equal(ws.storedReports().length, 0);
    assert.equal(await readFile(filePath, "utf8"), before, "the store file is byte-identical after temporary use");
    temp.close();
    await assert.rejects(temp.spending(), (e) => e instanceof FinanceError && e.code === "closed_session");
    assert.throws(() => temp.recall(), FinanceError);
    // An ordinary session started afterwards cannot recall anything from the temporary one.
    assert.equal(openFinanceSession(ws, { temporary: false }).recall().length, 0);
    // The reopened workspace on disk has no trace of the temporary session either.
    assert.equal((await FinanceWorkspace.open({ filePath })).storedReports().length, 0);
    void c;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("gate 4: a read-only connection admits no payment, transfer, trade or unknown write", async () => {
  const { dir, ws } = await fresh();
  try {
    const c = await ws.connect("Local statements");
    assert.equal(c.access, "read-only");
    for (const kind of ["analyze", "read", "summarize"]) assert.equal(ws.admitAction(c.id, { kind }).admitted, true, kind);
    for (const kind of ["payment", "transfer", "trade", "order", "pay-bill", "set-up-autopay", "anything-else"]) {
      const d = ws.admitAction(c.id, { kind });
      assert.equal(d.admitted, false, kind);
      assert.match(d.reason, /read-only/);
    }
    assert.equal(ws.admitAction("fin-missing", { kind: "read" }).admitted, false);
    assert.equal(ws.transactions().length, 0, "refusals change nothing");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("amount parsing is exact in minor units", () => {
  const usd = parseCsvStatement('Date,Description,Debit,Credit\n2026-01-02,"A, B",1234.50,\n2026-01-03,C,,0.07\n', {
    accountId: "A",
    currency: "USD",
    statementDate: "2026-01-31",
  });
  assert.deepEqual(usd.transactions.map((t) => [t.description, t.amountMinor]), [["A, B", -123450], ["C", 7]]);
  assert.equal(parseAmountToMinor("(12.30)", "USD"), -1230);
  assert.equal(parseAmountToMinor("1,234", "JPY"), 1234);
  assert.throws(() => parseAmountToMinor("1234.50", "JPY"), FinanceError);
});
