// Row 2901: the acceptance-tracked work ledger's pure fold — easiest-first claims, racing claims,
// holds and stale claims, and filing: Have only with a named real run. Run:
// pnpm exec tsx --test packages/shared/test/workLedger.row2901.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  WORK_LEDGER_STALE_CLAIM_MS,
  claimableWorkLedgerRows,
  foldWorkLedgerLog,
  nextWorkLedgerRow,
  staleWorkLedgerClaims,
  workLedgerSnapshot,
  workLedgerVerdictProblem,
  type WorkLedgerEvent,
  type WorkLedgerVerdict,
} from "../src/work-ledger.ts";

const T0 = 1_700_000_000_000;
const actor = (name: string) => ({ name });

/** A small log, built line by line exactly as the store writes it. */
class Log {
  private readonly lines: string[] = [];
  private seq = 0;
  add(requirement: string, i: number, size: "S" | "M" | "L", notes = "", at = T0): this {
    return this.emit({ type: "row.added", row: { i, requirement, size, ...(notes ? { notes } : {}) } } as Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">, actor("lead"), at);
  }
  claim(i: number, by: string, token: string, expectedRevision: number, at = T0): this {
    return this.emit({ type: "row.claimed", i, by, token, expectedRevision } as Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">, actor(by), at);
  }
  release(i: number, by: string, expectedRevision: number, token?: string): this {
    return this.emit({ type: "row.released", i, by, expectedRevision, ...(token ? { token } : {}) } as Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">, actor(by), T0);
  }
  hold(i: number, by: string, reason: string, expectedRevision: number): this {
    return this.emit({ type: "row.held", i, by, reason, expectedRevision } as Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">, actor(by), T0);
  }
  unhold(i: number, expectedRevision: number): this {
    return this.emit({ type: "row.unheld", i, expectedRevision } as Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">, actor("user"), T0);
  }
  verdict(i: number, verdict: WorkLedgerVerdict, expectedRevision: number, options: { token?: string; actor?: string } = {}): this {
    return this.emit(
      { type: "row.verdict", i, expectedRevision, ...(options.token ? { token: options.token } : {}), verdict } as Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">,
      actor(options.actor ?? verdict.by),
      T0,
    );
  }
  reopen(i: number, reason: string, expectedRevision: number): this {
    return this.emit({ type: "row.reopened", i, reason, expectedRevision } as Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">, actor("coordinator"), T0);
  }
  raw(line: string): this {
    this.lines.push(line);
    return this;
  }
  fold() {
    return foldWorkLedgerLog(this.lines.join("\n"));
  }
  text(): string {
    return this.lines.join("\n");
  }
  private emit(event: Omit<WorkLedgerEvent, "v" | "id" | "at" | "actor">, writer: { name: string }, at: number): this {
    this.seq += 1;
    this.lines.push(JSON.stringify({ ...event, v: 1, id: `wle_test${this.seq}`, at, actor: writer }));
    return this;
  }
}

const have = (by = "alpha"): WorkLedgerVerdict => ({
  verdict: "HAVE",
  evidence: "The panel ran and the queue moved",
  realRun: { kind: "app", receipt: "docs/parity-workstreams/receipts/x/row1/receipt.json" },
  by,
  at: T0,
});
const partial = (by = "alpha"): WorkLedgerVerdict => ({ verdict: "PARTIAL", evidence: "Unit tested", notes: "Needs a real app run", by, at: T0 });

test("rows add once, and a duplicate number is refused", () => {
  const log = new Log().add("First row", 1, "S").add("Again", 1, "S");
  const state = log.fold();
  assert.equal(state.rows.length, 1);
  assert.equal([...state.outcomes.values()].filter((outcome) => !outcome.applied).length, 1);
});

test("claims are easiest first: Missing before Partial, S before M before L, lowest number first", () => {
  const log = new Log()
    .add("Large missing", 10, "L")
    .add("Small missing", 11, "S")
    .add("Medium partial", 12, "M")
    .claim(12, "alpha", "tok-1", 1)
    .verdict(12, partial("alpha"), 2, { token: "tok-1" })
    .add("Small partial", 13, "S");
  const state = log.fold();
  assert.deepEqual(claimableWorkLedgerRows(state).map((row) => row.i), [11, 13, 10, 12], "the Partial row is still claimable, after every Missing row");
  assert.equal(nextWorkLedgerRow(state)?.i, 11);
});

test("two agents race for one row: exactly one claim applies", () => {
  const log = new Log().add("Contended", 1, "S").claim(1, "alpha", "tok-alpha", 1).claim(1, "beta", "tok-beta", 1);
  const state = log.fold();
  assert.equal(state.rows[0]?.claim?.by, "alpha");
  assert.deepEqual([...state.outcomes.values()].map((outcome) => outcome.applied), [true, true, false]);
});

test("a hold clears the claim, keeps the row out of the queue and is surfaced", () => {
  const log = new Log().add("Wait for the owner", 1, "S").claim(1, "alpha", "tok", 1).hold(1, "user", "Needs an owner decision", 2);
  const state = log.fold();
  assert.equal(state.rows[0]?.claim, undefined);
  assert.equal(state.rows[0]?.hold?.reason, "Needs an owner decision");
  assert.equal(nextWorkLedgerRow(state), undefined);
  assert.deepEqual(workLedgerSnapshot(state, T0).holds.map((entry) => entry.i), [1]);
});

test("a claim older than the threshold is surfaced as stale, a fresh one is not", () => {
  const log = new Log().add("Slow", 1, "S").claim(1, "alpha", "tok", 1);
  const state = log.fold();
  assert.equal(staleWorkLedgerClaims(state, T0 + 60_000).length, 0);
  const stale = staleWorkLedgerClaims(state, T0 + WORK_LEDGER_STALE_CLAIM_MS + 1);
  assert.deepEqual(stale.map((entry) => entry.by), ["alpha"]);
  assert.equal(stale[0]?.ageMs, WORK_LEDGER_STALE_CLAIM_MS + 1);
});

test("a Have without a named real run is refused with the exact rule", () => {
  const missingRun: WorkLedgerVerdict = { verdict: "HAVE", evidence: "It works", by: "alpha", at: T0 };
  const noReceipt: WorkLedgerVerdict = { ...missingRun, realRun: { kind: "app", receipt: " " } };
  assert.match(workLedgerVerdictProblem(missingRun) ?? "", /named real run/u);
  assert.match(workLedgerVerdictProblem(noReceipt) ?? "", /receipt path/u);
  assert.equal(workLedgerVerdictProblem(have()), undefined);
  assert.equal(workLedgerVerdictProblem(partial()), undefined);
  assert.match(workLedgerVerdictProblem({ ...partial(), notes: " " }) ?? "", /what remains/u);

  const log = new Log().add("Claimed", 1, "S").claim(1, "alpha", "tok", 1).verdict(1, missingRun, 2, { token: "tok" });
  const state = log.fold();
  assert.equal(state.rows[0]?.status, "Missing");
  assert.equal(state.rows[0]?.claim?.by, "alpha", "a refused verdict leaves the claim in place");
  const outcome = [...state.outcomes.values()].at(-1);
  assert.equal(outcome?.applied, false);
  assert.equal(outcome && !outcome.applied ? outcome.reason : "", "invalid_verdict");
});

test("an accepted verdict files the row and releases the claim", () => {
  const log = new Log().add("Claimed", 1, "S").claim(1, "alpha", "tok", 1).verdict(1, have(), 2, { token: "tok" });
  const state = log.fold();
  const row = state.rows[0]!;
  assert.equal(row.status, "Have");
  assert.equal(row.claim, undefined);
  assert.equal(row.verdict?.realRun?.kind, "app");
  assert.equal(row.filedAt, T0);
  assert.equal(workLedgerSnapshot(state, T0).summary.Have, 1);
});

test("a verdict with the wrong token is a stale claim, and the row cannot then be overwritten", () => {
  const log = new Log().add("Claimed", 1, "S").claim(1, "alpha", "tok", 1).verdict(1, have("beta"), 2, { token: "other" });
  const state = log.fold();
  assert.equal(state.rows[0]?.status, "Missing");
  assert.equal(state.rows[0]?.claim?.by, "alpha");
  const outcome = [...state.outcomes.values()].at(-1);
  assert.equal(outcome && !outcome.applied ? outcome.reason : "", "stale_claim");
});

test("the coordinator files an agent's verdict without holding the token", () => {
  const log = new Log().add("Claimed", 1, "S").claim(1, "alpha", "tok", 1).verdict(1, partial("alpha"), 2, { actor: "coordinator" });
  const state = log.fold();
  assert.equal(state.rows[0]?.status, "Partial");
  assert.equal(state.rows[0]?.verdict?.by, "alpha");
});

test("a released claim frees the row for the next agent, and a reopen puts a Have back in the queue", () => {
  const log = new Log()
    .add("Released", 1, "S")
    .claim(1, "alpha", "tok", 1)
    .release(1, "alpha", 2, "tok")
    .add("Done", 2, "S")
    .claim(2, "alpha", "tok2", 1)
    .verdict(2, have(), 2, { token: "tok2" })
    .reopen(2, "The receipt was for another build", 3);
  const state = log.fold();
  assert.equal(state.rows[0]?.claim, undefined);
  assert.equal(state.rows[1]?.status, "Missing");
  assert.match(state.rows[1]?.notes ?? "", /another build/u);
  assert.deepEqual(claimableWorkLedgerRows(state).map((row) => row.i), [1, 2]);
});

test("malformed lines and repeated event ids are skipped, and the summary counts statuses", () => {
  const good = new Log().add("A", 1, "S");
  const text = `${good.text()}\n{not json}\n${good.text()}\n`;
  const state = foldWorkLedgerLog(text);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0]?.i, 1);
  assert.deepEqual(workLedgerSnapshot(state, T0).summary, { Missing: 1, Partial: 0, Have: 0 });
});
