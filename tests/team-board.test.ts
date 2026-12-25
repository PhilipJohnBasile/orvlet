// Run with: pnpm exec tsx --test tests/team-board.test.ts
// specs/agent-teams.md: the team board is the fold of an append-only log. Stale revisions are
// rejected, only one of many racing claims wins (also across concurrent writers of the real file),
// cursors only move forward, malformed or duplicate lines change nothing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, appendFile, mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  TEAM_BOARD_LIMITS,
  applyTeamBoardEvent,
  foldTeamBoardLog,
  parseTeamBoardLine,
  readyTeamCards,
  teamCardsByStatus,
  teamBoardSnapshot,
  unreadTeamMessages,
  type TeamBoardEvent,
} from "../packages/shared/src/team-board.ts";
import {
  TeamBoardFullError,
  commitTeamBoardEvents,
  readTeamBoard,
  teamBoardDir,
  teamBoardPath,
} from "../packages/shared/src/team-board-node.ts";

let seq = 0;
function event(partial: Record<string, unknown>, actor = "lead"): TeamBoardEvent {
  seq += 1;
  return { v: 1, id: `e${seq}`, at: seq, actor: { name: actor }, ...partial } as TeamBoardEvent;
}

function log(events: TeamBoardEvent[]): string {
  return events.map((entry) => JSON.stringify(entry)).join("\n");
}

test("claims, stale revisions, hand-offs and status changes fold deterministically", () => {
  const created = event({ type: "card.created", card: { id: "c1", title: "Fix", detail: "", status: "todo" } });
  const claimA = event({ type: "card.claimed", cardId: "c1", expectedRevision: 1, name: "alpha" }, "alpha");
  const claimB = event({ type: "card.claimed", cardId: "c1", expectedRevision: 1, name: "beta" }, "beta");
  const handoff = event(
    { type: "card.handoff", cardId: "c1", expectedRevision: 2, handoff: { to: "beta", summary: "Your turn", done: ["a"], remaining: ["b"], files: ["x.ts"] } },
    "alpha",
  );
  const staleStatus = event({ type: "card.status", cardId: "c1", expectedRevision: 2, status: "done" }, "beta");
  const status = event({ type: "card.status", cardId: "c1", expectedRevision: 3, status: "done" }, "beta");
  const lateHandoff = event(
    { type: "card.handoff", cardId: "c1", expectedRevision: 4, handoff: { to: "alpha", summary: "Back", done: [], remaining: [], files: [] } },
    "beta",
  );
  const state = foldTeamBoardLog(log([created, claimA, claimB, handoff, staleStatus, status, lateHandoff]));
  assert.deepEqual(state.outcomes.get(claimA.id), { applied: true });
  assert.deepEqual(state.outcomes.get(claimB.id), { applied: false, reason: "stale_revision" });
  assert.deepEqual(state.outcomes.get(staleStatus.id), { applied: false, reason: "stale_revision" });
  assert.deepEqual(state.outcomes.get(lateHandoff.id), { applied: false, reason: "card_done" });
  const card = state.cards[0]!;
  assert.equal(card.assignee, "beta");
  assert.equal(card.status, "done");
  assert.equal(card.revision, 4);
  assert.deepEqual(card.handoffs.map((entry) => [entry.from, entry.to, entry.summary]), [["alpha", "beta", "Your turn"]]);
  assert.equal(teamCardsByStatus(state).done.length, 1);
});

test("a claim of a card assigned to someone else is refused even with the current revision", () => {
  const state = foldTeamBoardLog(
    log([
      event({ type: "card.created", card: { id: "c2", title: "Docs", detail: "", status: "todo", assignee: "gamma" } }),
      event({ type: "card.claimed", cardId: "c2", expectedRevision: 1, name: "delta" }, "delta"),
    ]),
  );
  assert.deepEqual([...state.outcomes.values()].at(-1), { applied: false, reason: "assigned_to_other" });
  assert.equal(state.cards[0]!.assignee, "gamma");
});

test("channels: per-subscriber cursors only move forward; mailboxes are channels named @name", () => {
  const events = [
    event({ type: "message.posted", message: { id: "m1", channel: "#build", body: "one" } }),
    event({ type: "message.posted", message: { id: "m2", channel: "#build", body: "two" } }),
    event({ type: "channel.subscribed", channel: "#build", subscriber: "alpha" }),
    event({ type: "cursor.advanced", channel: "#build", subscriber: "alpha", seq: 2 }, "alpha"),
    event({ type: "cursor.advanced", channel: "#build", subscriber: "alpha", seq: 1 }, "alpha"),
    event({ type: "message.posted", message: { id: "m3", channel: "@beta", body: "for beta" } }, "alpha"),
    event({ type: "message.posted", message: { id: "m4", channel: "no-prefix", body: "bad" } }),
  ];
  const state = foldTeamBoardLog(log(events));
  assert.deepEqual(unreadTeamMessages(state, "#build", "alpha"), []);
  assert.deepEqual(unreadTeamMessages(state, "#build", "beta").map((message) => message.body), ["one", "two"]);
  assert.deepEqual(unreadTeamMessages(state, "@beta", "beta").map((message) => [message.from, message.body]), [["alpha", "for beta"]]);
  assert.deepEqual(state.outcomes.get(events[6]!.id), { applied: false, reason: "invalid" });
  assert.deepEqual(teamBoardSnapshot(state).channels, [
    { channel: "#build", messages: 2, subscribers: ["alpha"], publishers: ["lead"] },
    { channel: "@beta", messages: 1, subscribers: [], publishers: ["alpha"] },
  ]);
  assert.deepEqual(teamBoardSnapshot(state).teammates.map((entry) => entry.name), ["alpha", "lead"]);
});

test("goal tree and dependencies: sub-goals need an existing parent, claims wait for dependencies", () => {
  const root = event({ type: "card.created", card: { id: "g", title: "Goal", detail: "", status: "todo", assignee: "lead" } });
  const a = event({ type: "card.created", card: { id: "a", title: "A", detail: "", status: "todo", parentId: "g" } });
  const b = event({ type: "card.created", card: { id: "b", title: "B", detail: "", status: "todo", parentId: "g", dependsOn: ["a"] } });
  const orphan = event({ type: "card.created", card: { id: "x", title: "X", detail: "", status: "todo", parentId: "missing" } });
  const forward = event({ type: "card.created", card: { id: "y", title: "Y", detail: "", status: "todo", dependsOn: ["z"] } });
  const earlyClaim = event({ type: "card.claimed", cardId: "b", expectedRevision: 1, name: "beta" }, "beta");
  const claimA = event({ type: "card.claimed", cardId: "a", expectedRevision: 1, name: "alpha" }, "alpha");
  const doneA = event({ type: "card.status", cardId: "a", expectedRevision: 2, status: "done" }, "alpha");
  const lateClaim = event({ type: "card.claimed", cardId: "b", expectedRevision: 1, name: "beta" }, "beta");
  const state = foldTeamBoardLog(log([root, a, b, orphan, forward, earlyClaim, claimA]));
  assert.deepEqual(state.outcomes.get(orphan.id), { applied: false, reason: "unknown_card" });
  assert.deepEqual(state.outcomes.get(forward.id), { applied: false, reason: "unknown_card" });
  assert.deepEqual(state.outcomes.get(earlyClaim.id), { applied: false, reason: "blocked_by_dependency" });
  assert.deepEqual(readyTeamCards(state).map((card) => card.id), [], "a is claimed, b waits for a, g is the lead's");
  const after = foldTeamBoardLog(log([root, a, b, claimA, doneA]));
  assert.deepEqual(readyTeamCards(after).map((card) => card.id), ["b"]);
  applyTeamBoardEvent(after, lateClaim);
  assert.equal(after.cards.find((card) => card.id === "b")!.assignee, "beta");
  assert.deepEqual(after.cards.map((card) => [card.id, card.parentId ?? null, card.dependsOn]), [
    ["g", null, []],
    ["a", "g", []],
    ["b", "g", ["a"]],
  ]);
});

test("malformed, foreign and duplicate lines are skipped", () => {
  const created = event({ type: "card.created", card: { id: "c3", title: "T", detail: "", status: "todo" } });
  const text = [
    "not json",
    JSON.stringify({ v: 2, id: "x", type: "card.created" }),
    JSON.stringify(created),
    JSON.stringify(created),
    '{"v":1,"id":"partial"',
  ].join("\n");
  const state = foldTeamBoardLog(text);
  assert.equal(state.cards.length, 1);
  assert.equal(state.outcomes.size, 1);
});

test("concurrent writers of the real log: exactly one of eight racing claims wins", async () => {
  const root = await mkdtemp(join(tmpdir(), "team-board-test-"));
  try {
    const created = await commitTeamBoardEvents(root, { name: "lead" }, [
      { type: "card.created", card: { id: "race", title: "Race", detail: "", status: "todo" } },
    ]);
    assert.deepEqual(created.outcomes, [{ applied: true }]);
    const names = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"];
    const results = await Promise.all(
      names.map((name) =>
        commitTeamBoardEvents(root, { name }, [{ type: "card.claimed", cardId: "race", expectedRevision: 1, name }]),
      ),
    );
    const winners = results.filter((result) => result.outcomes[0]!.applied);
    assert.equal(winners.length, 1, "one winner");
    const state = await readTeamBoard(root);
    assert.equal(state.cards[0]!.assignee, winners[0]!.events[0]!.actor.name);
    assert.equal(state.cards[0]!.revision, 2);
    const lines = (await readFile(teamBoardPath(root), "utf8")).trim().split("\n");
    assert.equal(lines.length, 9, "every line is whole");
    for (const line of lines) JSON.parse(line);
    // A torn trailing line (a writer that died mid-write) does not break the fold.
    await mkdir(join(root, ".orvlet", "team"), { recursive: true });
    await appendFile(teamBoardPath(root), '{"v":1,"id":"torn","type":"card.st');
    assert.equal((await readTeamBoard(root)).cards[0]!.revision, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Ported from the independent review's probes (scratch-ledger/verify-p10/probes/log-probe.mts and race.mts).

test("a torn last line does not swallow the next commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "team-board-torn-"));
  try {
    await commitTeamBoardEvents(root, { name: "lead" }, [{ type: "card.created", card: { id: "c1", title: "A", detail: "", status: "todo" } }]);
    // A writer died in the middle of a line.
    await appendFile(teamBoardPath(root), '{"v":1,"id":"torn","type":"card.created","at":1,"actor":{"name":"le');
    const next = await commitTeamBoardEvents(root, { name: "lead" }, [{ type: "card.created", card: { id: "c2", title: "B", detail: "", status: "todo" } }]);
    assert.deepEqual(next.outcomes, [{ applied: true }]);
    const after = await commitTeamBoardEvents(root, { name: "lead" }, [{ type: "card.created", card: { id: "c3", title: "C", detail: "", status: "todo" } }]);
    assert.deepEqual(after.outcomes, [{ applied: true }]);
    assert.deepEqual(after.state.cards.map((card) => card.id), ["c1", "c2", "c3"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("events with a well-formed envelope but a bad payload are skipped, never thrown", () => {
  const created = '{"v":1,"id":"e0","type":"card.created","at":0,"actor":{"name":"a"},"card":{"id":"c1","title":"t","detail":"","status":"todo"}}';
  for (const line of [
    '{"v":1,"id":"x1","type":"card.created","at":1,"actor":{"name":"a"}}',
    '{"v":1,"id":"x2","type":"message.posted","at":1,"actor":{"name":"a"},"message":{"channel":"#a","body":5}}',
    '{"v":1,"id":"x3","type":"card.handoff","at":1,"actor":{"name":"a"},"cardId":"c1","expectedRevision":1,"handoff":{"to":"b","summary":"s","done":"notarray"}}',
    '{"v":1,"id":"x4","type":"card.created","at":1,"actor":{"name":"a"},"card":{"id":"c9","title":"t","detail":"","status":"bogus"}}',
    '{"v":1,"id":"x5","type":"nonsense","at":1,"actor":{"name":"a"}}',
  ]) {
    const state = foldTeamBoardLog(`${created}\n${line}\n`);
    assert.equal(state.cards.length, 1, line);
    assert.deepEqual(state.cards[0]!.handoffs, []);
    assert.equal([...state.outcomes.values()].at(-1)?.applied, false, line);
  }
});

test("a reader only moves its own cursor, and a mailbox only its owner's or the lead's", () => {
  const posted = event({ type: "message.posted", message: { id: "m1", channel: "@beta", body: "hi" } }, "alpha");
  const byOther = event({ type: "cursor.advanced", channel: "@beta", subscriber: "beta", seq: 1 }, "gamma");
  const intoOther = event({ type: "cursor.advanced", channel: "@beta", subscriber: "gamma", seq: 1 }, "gamma");
  const byLead = event({ type: "cursor.advanced", channel: "@beta", subscriber: "lead", seq: 1 }, "lead");
  const byOwner = event({ type: "cursor.advanced", channel: "@beta", subscriber: "beta", seq: 1 }, "beta");
  const state = foldTeamBoardLog(log([posted, byOther, intoOther, byLead]));
  assert.deepEqual(state.outcomes.get(byOther.id), { applied: false, reason: "invalid" });
  assert.deepEqual(state.outcomes.get(intoOther.id), { applied: false, reason: "invalid" });
  assert.deepEqual(state.outcomes.get(byLead.id), { applied: true });
  assert.equal(unreadTeamMessages(state, "@beta", "beta").length, 1, "beta's mail is still unread");
  applyTeamBoardEvent(state, byOwner);
  assert.equal(unreadTeamMessages(state, "@beta", "beta").length, 0);
});

test("a full log refuses new events but stays readable, and the fold is linear", async () => {
  const root = await mkdtemp(join(tmpdir(), "team-board-full-"));
  try {
    await mkdir(root, { recursive: true });
    const lines: string[] = [];
    let bytes = 0;
    for (let index = 0; bytes < TEAM_BOARD_LIMITS.logBytes; index += 1) {
      const line = `${JSON.stringify({ v: 1, id: `e${index}`, type: "card.created", at: index, actor: { name: "lead" }, card: { id: `c${index}`, title: "t", detail: "", status: "todo" } })}\n`;
      lines.push(line);
      bytes += line.length;
    }
    await writeFile(teamBoardPath(root), lines.join(""));
    const started = Date.now();
    const state = await readTeamBoard(root);
    const elapsed = Date.now() - started;
    assert.equal(state.cards.length, lines.length);
    assert.ok(elapsed < 5000, `folding ${lines.length} cards took ${elapsed} ms`);
    await assert.rejects(
      commitTeamBoardEvents(root, { name: "lead" }, [{ type: "card.created", card: { id: "late", title: "L", detail: "", status: "todo" } }]),
      TeamBoardFullError,
    );
    assert.equal((await readTeamBoard(root)).cards.length, lines.length, "still readable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("boards are keyed by workspace identity, else path", () => {
  const root = "/data";
  const a = teamBoardDir(root, { workspacePath: "/p", workspaceIdentity: "ssh://host-a/p" });
  const b = teamBoardDir(root, { workspacePath: "/p", workspaceIdentity: "ssh://host-b/p" });
  const local = teamBoardDir(root, { workspacePath: "/p" });
  assert.notEqual(a, b);
  assert.notEqual(a, local);
  assert.equal(teamBoardDir(root, { workspacePath: "/p", workspaceIdentity: "  " }), local);
  assert.notEqual(teamBoardDir(root, { workspacePath: "/p/sub" }), local);
});

test("four writer processes with large batches: no torn or lost line, one claim winner", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "team-board-race-"));
  try {
    await commitTeamBoardEvents(root, { name: "lead" }, [{ type: "card.created", card: { id: "c1", title: "T", detail: "", status: "todo" } }]);
    const writer = join(import.meta.dirname, "fixtures", "team-board-writer.ts");
    const results = await Promise.all(
      ["w1", "w2", "w3", "w4"].map(
        (name) =>
          new Promise<{ name: string; lost: number; claim: boolean }>((resolve, reject) => {
            const child = spawn(process.execPath, ["--import", "tsx", writer, root, name], {
              cwd: join(import.meta.dirname, ".."),
              stdio: ["ignore", "pipe", "inherit"],
            });
            let out = "";
            child.stdout.on("data", (chunk) => (out += chunk));
            child.on("error", reject);
            child.on("exit", (code) => (code === 0 ? resolve(JSON.parse(out.trim())) : reject(new Error(`writer ${name} exited ${code}`))));
          }),
      ),
    );
    const text = await readFile(teamBoardPath(root), "utf8");
    const lines = text.split("\n").filter(Boolean);
    assert.ok(lines.every((line) => parseTeamBoardLine(line) !== undefined), "every line is whole");
    assert.deepEqual(results.map((result) => result.lost), [0, 0, 0, 0]);
    assert.equal(foldTeamBoardLog(text).messages.get("#race")?.length, 4 * 12 * 9);
    assert.equal(results.filter((result) => result.claim).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Ported from the final review's probes (scratch-ledger/verify-p10/probes2/lock2.mts).

function runProcess(script: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
      cwd: join(import.meta.dirname, ".."),
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("exit", () => resolve(out.trim()));
  });
}

test("takers racing for a stale lock never pass the size limit together", { timeout: 180_000 }, async () => {
  const taker = join(import.meta.dirname, "fixtures", "team-board-taker.ts");
  for (let trial = 0; trial < 8; trial += 1) {
    const root = await mkdtemp(join(tmpdir(), "team-board-stale-"));
    try {
      // Room for exactly one ~96 KB batch; a stale lock left by a writer that died.
      await writeFile(teamBoardPath(root), `${" ".repeat(TEAM_BOARD_LIMITS.logBytes - 150_001)}\n`);
      await writeFile(join(root, "board.lock"), "dead-writer");
      const old = new Date(Date.now() - 20_000);
      await utimes(join(root, "board.lock"), old, old);
      const startAt = String(Date.now() + 1500);
      const outcomes = await Promise.all(["a", "b", "c"].map((name) => runProcess(taker, [root, name, startAt])));
      assert.ok((await stat(teamBoardPath(root))).size <= TEAM_BOARD_LIMITS.logBytes, `trial ${trial}: ${outcomes.join(",")}`);
      assert.equal(outcomes.filter((outcome) => outcome === "ok").length, 1, `trial ${trial}: ${outcomes.join(",")}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("only the lock's owner removes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "team-board-owner-"));
  try {
    // Another writer holds a fresh lock: a commit waits and fails as busy, and leaves that lock alone.
    await writeFile(join(root, "board.lock"), "someone-else");
    // Its owner is alive (its lock stays fresh for the whole wait).
    const future = new Date(Date.now() + 60_000);
    await utimes(join(root, "board.lock"), future, future);
    const started = Date.now();
    await assert.rejects(
      commitTeamBoardEvents(root, { name: "lead" }, [{ type: "card.created", card: { id: "c1", title: "A", detail: "", status: "todo" } }]),
      (error: { reason?: string }) => error.reason === "board_busy",
    );
    assert.ok(Date.now() - started >= 9_000);
    assert.equal(await readFile(join(root, "board.lock"), "utf8"), "someone-else");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a conditional mailbox post applies only when its hand-off did", () => {
  const created = event({ type: "card.created", card: { id: "c1", title: "T", detail: "", status: "todo" } });
  const staleHandoff = event({ type: "card.handoff", cardId: "c1", expectedRevision: 9, handoff: { to: "bob", summary: "s", done: [], remaining: [], files: [] } });
  const orphanPost = { ...event({ type: "message.posted", message: { id: "m1", channel: "@bob", body: "hand-off" } }), onlyIf: staleHandoff.id } as TeamBoardEvent;
  const handoff = event({ type: "card.handoff", cardId: "c1", expectedRevision: 1, handoff: { to: "bob", summary: "s", done: [], remaining: [], files: [] } });
  const post = { ...event({ type: "message.posted", message: { id: "m2", channel: "@bob", body: "hand-off" } }), onlyIf: handoff.id } as TeamBoardEvent;
  const state = foldTeamBoardLog(log([created, staleHandoff, orphanPost, handoff, post]));
  assert.deepEqual(state.outcomes.get(orphanPost.id), { applied: false, reason: "invalid" });
  assert.deepEqual(state.outcomes.get(post.id), { applied: true });
  assert.deepEqual(state.messages.get("@bob")?.map((message) => message.id), ["m2"]);
});
