// Run with: pnpm exec tsx --test tests/finance-cli.row1485.test.ts
// specs/personal-finance-workspace.md: the BUILT CLI (apps/orvlet-cli/packages/cli/dist/orvlet.cjs)
// in an isolated HOME, over the synthetic statement fixtures. No network, no model, no Electron.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../apps/orvlet-cli/packages/cli/dist/orvlet.cjs", import.meta.url));
const fx = (name: string) => fileURLToPath(new URL(`./fixtures/finance/${name}`, import.meta.url));

test("built CLI: import, reconcile, report, temporary, read-only refusal, disconnect", { skip: !existsSync(cli) }, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-finance-home-"));
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, "finance", ...args], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  try {
    const c = JSON.parse(run("connect", "Local statements", "--json").out).id as string;
    const store = join(home, ".orvlet", "cli", "finance.json");
    const cat = ["--category", "netflix=subscriptions"];
    const a = run("import", c, fx("checking-2026-08.csv"), "--account", "CHK-1", "--currency", "USD", "--statement-date", "2026-08-31", ...cat, "--json");
    assert.equal(JSON.parse(a.out).addedCount, 7, a.err);
    const b = JSON.parse(
      run("import", c, fx("checking-2026-09.csv"), "--account", "CHK-1", "--currency", "USD", "--statement-date", "2026-09-30", ...cat, "--json").out,
    );
    assert.deepEqual([b.addedCount, b.duplicateCount], [3, 2]);
    const s = JSON.parse(run("import", c, fx("savings-2026-09.ofx"), "--account", "SAV-1", "--json").out);
    assert.equal(s.statementDate, "2026-09-30");
    const eur = run("import", c, fx("travel-eur-2026-09.csv"), "--account", "TRV-1", "--statement-date", "2026-09-30");
    assert.equal(eur.code, 0, eur.err);
    const noCurrency = run("import", c, fx("checking-2026-09.csv"), "--account", "X");
    assert.equal(noCurrency.code, 1);
    assert.match(noCurrency.err, /currency/i);

    const spending = JSON.parse(run("report", "spending", "--json").out);
    assert.deepEqual(
      spending.rows.map((r: { currency: string; totalSpentMinor: number; statementDate: string }) => [r.currency, r.totalSpentMinor, r.statementDate]),
      [["EUR", 21850, "2026-09-30"], ["USD", 21887, "2026-09-30"]],
    );
    const subs = run("report", "subscriptions");
    assert.match(subs.out, /netflix: 15\.49 USD monthly/);
    assert.match(run("report", "upcoming").out, /2026-10-02/);

    const before = await readFile(store, "utf8");
    const temp = run("report", "spending", "--temporary");
    assert.match(temp.out, /nothing was stored/);
    assert.equal(await readFile(store, "utf8"), before);

    for (const kind of ["payment", "transfer", "trade"]) {
      const d = run("act", c, kind);
      assert.equal(d.code, 3, kind);
      assert.match(d.out, /read-only/);
    }

    assert.match(await readFile(store, "utf8"), /GROCERY MART/);
    const gone = run("disconnect", c);
    assert.match(gone.out, /Removed 14 transaction\(s\), 4 statement\(s\)/);
    const bytes = await readFile(store, "utf8");
    for (const needle of ["GROCERY MART", "NETFLIX", "HOTEL PARIS", "SAV-1"]) assert.ok(!bytes.includes(needle), needle);
    assert.match(run("list").out, /No finance connections/);
    assert.match(run("report", "spending").out, /No data/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
