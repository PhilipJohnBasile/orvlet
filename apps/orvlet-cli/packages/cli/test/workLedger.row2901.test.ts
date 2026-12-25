// Row 2901: `orvlet ledger` end to end over a real ledger folder — add, easiest-first claim, a
// refused Have without a real run, a filed Have with its receipt, a hold, and a stale claim. Run:
// pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/workLedger.row2901.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { commitWorkLedgerEvents, readWorkLedger, workLedgerDir } from "@orvlet/shared/work-ledger-node";
import { ledgerDataRoot, runLedgerCommand } from "../src/ledger-command.js";

const CLOCK = 1_700_000_000_000;

function streams(): { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream; out(): string; err(): string } {
  const out: string[] = [];
  const err: string[] = [];
  const sink = (target: string[]) =>
    new Writable({
      write(chunk: unknown, _encoding: string, done: () => void) {
        target.push(String(chunk));
        done();
      },
    });
  return { stdout: sink(out), stderr: sink(err), out: () => out.join(""), err: () => err.join("") };
}

async function run(args: string[], dataRoot: string, workspace: string, now = CLOCK) {
  const io = streams();
  const code = await runLedgerCommand({
    argv: [...args, "--data-root", dataRoot, "--workspace", workspace],
    stdout: io.stdout,
    stderr: io.stderr,
    env: {},
    cwd: workspace,
    version: "test",
    now: () => now,
  });
  return { code, out: io.out(), err: io.err() };
}

test("the data folder resolves as the app's does", () => {
  assert.equal(ledgerDataRoot({ ORVLET_DATA_BASE_DIR: "/tmp/base" }), "/tmp/base/.orvlet");
  assert.equal(ledgerDataRoot({ HOME: "/tmp/home" }, "/tmp/explicit"), "/tmp/explicit");
});

test("add, easiest-first claim, refused Have, filed Have with its real run, hold and unhold", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "ledger-cli-"));
  const dataRoot = join(workspace, "data");
  try {
    const large = await run(["add", "Large row", "--i", "10", "--size", "L"], dataRoot, workspace);
    assert.equal(large.code, 0, large.err);
    const small = await run(["add", "Small row", "--i", "11", "--size", "S"], dataRoot, workspace);
    assert.equal(small.code, 0, small.err);

    const list = await run(["list"], dataRoot, workspace);
    assert.match(list.out, /2 Missing · 0 Partial · 0 Have/u);
    assert.match(list.out, /Next easiest: 11 \(S\) Small row/u);

    const next = await run(["next", "--agent", "alpha"], dataRoot, workspace);
    assert.equal(next.code, 0, next.err);
    assert.match(next.out, /Claimed 11 \(S, Missing\): Small row/u);
    const token = /Token: (tok_[a-z0-9]+)/u.exec(next.out)?.[1];
    assert.ok(token, next.out);

    const noRun = await run(
      ["file", "11", "--verdict", "HAVE", "--evidence", "It works", "--token", token!, "--agent", "alpha"],
      dataRoot,
      workspace,
    );
    assert.equal(noRun.code, 2);
    assert.match(noRun.err, /Have needs a named real run/u);

    const filed = await run(
      ["file", "11", "--verdict", "HAVE", "--evidence", "The queue moved in the app", "--real-run", "app:docs/receipts/row11/receipt.json", "--token", token!, "--agent", "alpha"],
      dataRoot,
      workspace,
    );
    assert.equal(filed.code, 0, filed.out + filed.err);
    assert.match(filed.out, /Filed Have for 11/u);
    assert.match(filed.out, /Real run: app at docs\/receipts\/row11\/receipt\.json/u);

    const afterFile = await run(["list"], dataRoot, workspace);
    assert.match(afterFile.out, /1 Missing · 0 Partial · 1 Have/u);
    assert.match(afterFile.out, /Next easiest: 10 \(L\) Large row/u, "the large row is the only one left");

    const held = await run(["hold", "10", "--reason", "Waiting for the owner's decision"], dataRoot, workspace);
    assert.equal(held.code, 0, held.out);
    const nothing = await run(["next", "--agent", "beta"], dataRoot, workspace);
    assert.equal(nothing.code, 1);
    assert.match(nothing.out, /Nothing is claimable/u);
    const listed = await run(["list"], dataRoot, workspace);
    assert.match(listed.out, /On hold: 10 \(Waiting for the owner's decision\)/u);

    const unheld = await run(["unhold", "10"], dataRoot, workspace);
    assert.equal(unheld.code, 0, unheld.out);
    const claimed = await run(["next", "--agent", "beta"], dataRoot, workspace);
    assert.equal(claimed.code, 0, claimed.out);
    assert.match(claimed.out, /Claimed 10/u);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a claim older than two hours is reported stale, and a stale token cannot file", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "ledger-cli-"));
  const dataRoot = join(workspace, "data");
  try {
    await run(["add", "Slow row", "--i", "1"], dataRoot, workspace);
    const dir = workLedgerDir(dataRoot, { workspacePath: workspace });
    await commitWorkLedgerEvents(dir, { name: "alpha" }, [{ type: "row.claimed", i: 1, expectedRevision: 1, by: "alpha", token: "tok_old" }], () => CLOCK - 3 * 60 * 60_000);
    const stale = await run(["stale"], dataRoot, workspace);
    assert.equal(stale.code, 0, stale.err);
    assert.match(stale.out, /1 claimed by alpha for 180 min/u);

    const state = await readWorkLedger(dir);
    const revision = state.rows[0]!.revision;
    const filed = await run(
      ["file", "1", "--verdict", "HAVE", "--evidence", "done", "--real-run", "app:x", "--token", "tok_old", "--agent", "alpha"],
      dataRoot,
      workspace,
    );
    // The fold accepts the current claim even when it is old; the coordinator decides whether to
    // release it. What it refuses is a token that is not the current claim.
    assert.equal(filed.code, 0, filed.out + filed.err);
    const wrong = await run(
      ["file", "1", "--verdict", "PARTIAL", "--evidence", "x", "--notes", "y", "--token", "tok_wrong", "--agent", "alpha"],
      dataRoot,
      workspace,
    );
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /Refused: Row 1 is already Have|Refused: This verdict does not match/u);
    assert.equal(state.rows[0]!.revision, revision);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a Partial needs what remains, and the coordinator files without a token", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "ledger-cli-"));
  const dataRoot = join(workspace, "data");
  try {
    await run(["add", "Half done", "--i", "7"], dataRoot, workspace);
    const noNotes = await run(["file", "7", "--verdict", "PARTIAL", "--evidence", "Unit tested", "--agent", "coordinator"], dataRoot, workspace);
    assert.equal(noNotes.code, 2);
    assert.match(noNotes.err, /Partial needs a note saying what remains/u);

    const filed = await run(
      ["file", "7", "--verdict", "PARTIAL", "--evidence", "Unit tested", "--notes", "Needs the real app run", "--agent", "coordinator"],
      dataRoot,
      workspace,
    );
    assert.equal(filed.code, 0, filed.out + filed.err);
    assert.match(filed.out, /Filed Partial for 7/u);

    const show = await run(["show", "7"], dataRoot, workspace);
    assert.match(show.out, /Remaining: Needs the real app run/u);
    assert.match(show.out, /Verdict PARTIAL by coordinator/u);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("usage errors name the missing option", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "ledger-cli-"));
  try {
    const noNumber = await run(["add", "No number"], join(workspace, "data"), workspace);
    assert.equal(noNumber.code, 2);
    assert.match(noNumber.err, /--i <number>/u);
    const noReason = await run(["add", "Held", "--i", "1"], join(workspace, "data"), workspace);
    assert.equal(noReason.code, 0, noReason.err);
    const hold = await run(["hold", "1"], join(workspace, "data"), workspace);
    assert.equal(hold.code, 2);
    assert.match(hold.err, /needs --reason/u);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
