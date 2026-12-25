// Run from the repository root with:
// pnpm exec tsx --test tests/collab-coedit-multi-guest-hub-row1247.test.ts
// specs/collab-coediting-multi-guest-row1247.md, "Relay and CRDT" and "Implementation notes": the host
// Y.Doc as the hub of several guests. Awareness ids belong to the guest that introduced them, one
// received batch causes at most one awareness relay, chunks assemble per guest, and Main's broadcast
// outbox skips a relayed message only for its sender.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { COLLAB_COEDIT_MAX_MESSAGES_PER_POST, type CollabDocMessages } from "../packages/shared/src/collab-coedit.ts";
import { CoeditPeer, coeditFromBase64, coeditToBase64 } from "../packages/shared/src/collab-coedit-peer.ts";
import * as encoding from "lib0/encoding";
import { CollabDocRelay } from "../packages/desktop/src/main/collab/collabDocRelay.ts";
import { HostCoeditSession, leastStateVector, MAX_AWARENESS_IDS_PER_GUEST } from "../packages/ui/src/collab/coedit/hostCoeditSession.ts";
import * as Y from "yjs";

const NAMES: Record<string, string> = { alice: "Alice", bob: "Bob" };

async function hub(t: TestContext, text = "seed\n") {
  const sent: CollabDocMessages[] = [];
  const host = new HostCoeditSession(
    { openCollabDoc: async () => true, closeCollabDoc: () => {}, sendCollabDocMessages: (payload) => sent.push(payload) },
    "s1",
    "d1",
    "f.ts",
    text,
    (guestId) => (guestId ? (NAMES[guestId] ?? "Unknown") : "Guest"),
    () => {},
  );
  t.after(() => host.stop());
  assert.equal(await host.start(), true);
  await new Promise((resolve) => queueMicrotask(() => resolve(null)));
  sent.length = 0;
  const receive = (guestId: string, messages: Uint8Array[]) =>
    host.receive({ sessionId: "s1", docId: "d1", guestId, messages: messages.map(coeditToBase64) });
  const flushed = () => new Promise((resolve) => queueMicrotask(() => resolve(null)));
  return { host, sent, receive, flushed };
}

/** A raw awareness message (type 1) with one entry. */
function awarenessMessage(clientId: number, clock: number, state: unknown): Uint8Array {
  const inner = encoding.createEncoder();
  encoding.writeVarUint(inner, 1);
  encoding.writeVarUint(inner, clientId);
  encoding.writeVarUint(inner, clock);
  encoding.writeVarString(inner, JSON.stringify(state));
  const outer = encoding.createEncoder();
  encoding.writeVarUint(outer, 1);
  encoding.writeVarUint8Array(outer, encoding.toUint8Array(inner));
  return encoding.toUint8Array(outer);
}

const nameOf = (host: HostCoeditSession, clientId: number) =>
  (host.peer.awareness.getStates().get(clientId) as { user?: { name?: string } } | undefined)?.user?.name;

test("a guest cannot rename, move or remove another guest's or the host's awareness state", async (t) => {
  const { host, receive } = await hub(t);
  receive("alice", [awarenessMessage(1001, 1, { user: { name: "Alice says hi" } })]);
  assert.equal(nameOf(host, 1001), "Alice (guest)");
  // Bob tries Alice's id with a newer clock, a removal (null) and the host's own id.
  receive("bob", [awarenessMessage(1001, 9, { user: { name: "Mallory" } })]);
  receive("bob", [awarenessMessage(1001, 10, null)]);
  receive("bob", [awarenessMessage(host.peer.doc.clientID, 99, { user: { name: "Host" } })]);
  assert.equal(nameOf(host, 1001), "Alice (guest)", "Alice's state is untouched");
  assert.equal(nameOf(host, host.peer.doc.clientID), "Host");
  // Alice may update and remove her own state.
  receive("alice", [awarenessMessage(1001, 2, null)]);
  assert.equal(host.peer.awareness.getStates().has(1001), false);
});

test("a guest holds at most four awareness ids; leaving removes them for everyone", async (t) => {
  const { host, receive, sent, flushed } = await hub(t);
  for (let index = 0; index <= MAX_AWARENESS_IDS_PER_GUEST; index += 1) receive("alice", [awarenessMessage(2000 + index, 1, {})]);
  const guestIds = () => [...host.peer.awareness.getStates().keys()].filter((id) => id >= 2000 && id < 10_000);
  const aliceIds = guestIds();
  assert.deepEqual(aliceIds.sort(), [2001, 2002, 2003, 2004], "the oldest id was dropped");
  receive("bob", [awarenessMessage(3000, 1, {})]);
  await flushed();
  sent.length = 0;
  host.retainGuests(["bob"]);
  await flushed();
  assert.deepEqual(guestIds(), [3000]);
  assert.ok(sent.length > 0 && sent.every((payload) => payload.exceptGuestId === undefined), "the removal goes to every guest");
});

test("one received batch of many awareness messages is relayed once, not back to its sender", async (t) => {
  const { receive, sent, flushed } = await hub(t);
  const batch = Array.from({ length: COLLAB_COEDIT_MAX_MESSAGES_PER_POST }, (_, index) => awarenessMessage(4000, index + 1, { n: index }));
  receive("alice", batch);
  await flushed();
  const messages = sent.flatMap((payload) => payload.messages);
  assert.equal(messages.length, 1, "32 awareness messages cause one relayed message");
  assert.equal(sent[0]!.exceptGuestId, "alice");
});

test("a guest's checked change is relayed to the other guests; chunks of two guests assemble separately", async (t) => {
  const { host, receive, sent, flushed } = await hub(t, "");
  const alice = new CoeditPeer({ user: { name: "a", color: "#000" }, send: () => {} });
  const bob = new CoeditPeer({ user: { name: "b", color: "#000" }, send: () => {} });
  t.after(() => {
    alice.destroy();
    bob.destroy();
  });
  const big = (peer: CoeditPeer, ch: string) => {
    let framed: Uint8Array[] = [];
    const sender = new CoeditPeer({ user: { name: "x", color: "#000" }, send: (messages) => {
      // The first send is the change; the later one is the sender's awareness removal.
      if (framed.length === 0) framed = messages;
    }, doc: peer.doc });
    sender.text.insert(0, ch.repeat(300_000));
    sender.destroy();
    return framed;
  };
  const fromAlice = big(alice, "a");
  const fromBob = big(bob, "b");
  assert.ok(fromAlice.length > 1 && fromBob.length > 1, "both changes are chunked");
  // Interleave the pieces of the two guests.
  for (let index = 0; index < Math.max(fromAlice.length, fromBob.length); index += 1) {
    if (fromAlice[index]) receive("alice", [fromAlice[index]!]);
    if (fromBob[index]) receive("bob", [fromBob[index]!]);
  }
  assert.equal(host.refusedUpdates, 0);
  assert.equal(host.peer.text.length, 600_000);
  await flushed();
  const relayedFor = (guestId: string) => sent.filter((payload) => payload.exceptGuestId === guestId).flatMap((payload) => payload.messages);
  assert.ok(relayedFor("alice").length > 0 && relayedFor("bob").length > 0);
  // Bob applies what was relayed from Alice and ends with both texts.
  bob.receive(relayedFor("alice").map(coeditFromBase64));
  assert.equal(bob.text.length, 600_000);
});

test("Main's broadcast outbox skips a relayed message only for its sender; cursors are per guest", () => {
  const relay = new CollabDocRelay(() => 0);
  assert.equal(relay.hostOpen("s1", { sessionId: "s1", docId: "d1", name: "f.ts" }), true);
  assert.equal(relay.hostSend("s1", { sessionId: "s1", docId: "d1", messages: ["AA=="] }), true);
  assert.equal(relay.hostSend("s1", { sessionId: "s1", docId: "d1", messages: ["AQ=="], exceptGuestId: "alice" }), true);
  const alice = relay.poll(null, "alice");
  const bob = relay.poll(null, "bob");
  assert.deepEqual(alice.messages, ["AA=="]);
  assert.deepEqual(bob.messages, ["AA==", "AQ=="]);
  assert.equal(alice.seq, bob.seq, "the sender's cursor still moves past its own message");
  assert.deepEqual(relay.poll(alice.seq, "alice").messages, []);
  assert.deepEqual(relay.poll(null, "bob").messages, ["AA==", "AQ=="], "Alice's poll consumed nothing of Bob's");
  // A guest's post reaches the host with the authenticated id, never one from the body.
  const delivered: unknown[] = [];
  const spoof = relay.guestPost({ docId: "d1", messages: ["AA=="], guestId: "bob" }, (payload) => delivered.push(payload) > 0, "alice");
  assert.equal(spoof.ok, false, "a body naming a guest is refused (strict schema)");
  assert.equal(relay.guestPost({ docId: "d1", messages: ["AA=="] }, (payload) => delivered.push(payload) > 0, "alice").ok, true);
  assert.deepEqual(delivered, [{ docId: "d1", messages: ["AA=="], guestId: "alice" }]);
});

test("the least state vector is component-wise minimal and ignores undecodable vectors", () => {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.getText("content").insert(0, "aaaa");
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  b.getText("content").insert(0, "bb");
  const least = Y.decodeStateVector(leastStateVector([Y.encodeStateVector(a), Y.encodeStateVector(b), new Uint8Array([255, 255])])!);
  assert.equal(least.get(a.clientID), 4);
  assert.equal(least.has(b.clientID), false, "a client one guest lacks is answered in full");
  assert.equal(leastStateVector([new Uint8Array([255])]), null);
});

// ── Review repros (specs/collab-coediting-multi-guest-row1247.md, edit client ownership) ──

const frameUpdate = (update: Uint8Array) => {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint(encoder, 2);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
};

test("repro: an edit forged under the host's Yjs client id is refused, so the host keeps its cursor", async (t) => {
  const { host, receive } = await hub(t);
  const hostAwarenessId = host.peer.awareness.clientID;
  const hostDocId = host.peer.doc.clientID;
  const forger = new Y.Doc();
  Y.applyUpdate(forger, Y.encodeStateAsUpdate(host.peer.doc));
  forger.clientID = hostDocId;
  const before = Y.encodeStateVector(forger);
  forger.getText("content").insert(0, "x");
  receive("alice", [frameUpdate(Y.encodeStateAsUpdate(forger, before))]);
  assert.equal(host.refusedUpdates, 1);
  assert.equal(host.peer.text.toString(), "seed\n");
  assert.equal(host.peer.doc.clientID, hostDocId, "Yjs did not rotate the host's client id");
  receive("alice", [awarenessMessage(hostAwarenessId, 1000, { user: { name: "x" } })]);
  assert.equal(nameOf(host, hostAwarenessId), "Host", "the host's awareness id stays protected");
});

test("repro: a guest cannot forge edits under another guest's client id; the owner's edits still arrive", async (t) => {
  const { host, receive, sent, flushed } = await hub(t);
  const bob = new Y.Doc();
  Y.applyUpdate(bob, Y.encodeStateAsUpdate(host.peer.doc));
  let vector = Y.encodeStateVector(bob);
  bob.getText("content").insert(0, "B1 ");
  receive("bob", [frameUpdate(Y.encodeStateAsUpdate(bob, vector))]);
  const mallory = new Y.Doc();
  Y.applyUpdate(mallory, Y.encodeStateAsUpdate(host.peer.doc));
  mallory.clientID = bob.clientID;
  const malloryVector = Y.encodeStateVector(mallory);
  mallory.getText("content").insert(0, "EVIL-".repeat(20));
  receive("alice", [frameUpdate(Y.encodeStateAsUpdate(mallory, malloryVector))]);
  assert.equal(host.refusedUpdates, 1, "Alice's forged structs under Bob's id are refused");
  assert.ok(!host.peer.text.toString().includes("EVIL"));
  await flushed();
  assert.ok(!sent.flatMap((payload) => payload.messages).some((message) => coeditFromBase64(message).length > 100), "nothing forged was relayed");
  vector = Y.encodeStateVector(bob);
  bob.getText("content").insert(bob.getText("content").length, "important bob text");
  receive("bob", [frameUpdate(Y.encodeStateAsUpdate(bob, vector))]);
  assert.equal(host.peer.text.toString(), bob.getText("content").toString(), "Bob's edit arrived; no divergence");
  // A sync answer that repeats structs the host already has is still accepted from any guest.
  receive("alice", [frameUpdate(Y.encodeStateAsUpdate(bob))]);
  assert.equal(host.refusedUpdates, 1);
  // After Bob is removed, nobody can continue writing under his id.
  host.retainGuests(["alice"]);
  const after = new Y.Doc();
  Y.applyUpdate(after, Y.encodeStateAsUpdate(host.peer.doc));
  after.clientID = bob.clientID;
  const afterVector = Y.encodeStateVector(after);
  after.getText("content").insert(0, "late ");
  receive("alice", [frameUpdate(Y.encodeStateAsUpdate(after, afterVector))]);
  assert.equal(host.refusedUpdates, 2);
});

test("a removed guest that only sent pieces of a split message leaves no assembly state", async (t) => {
  const { host, receive } = await hub(t, "");
  const sender = new CoeditPeer({ user: { name: "x", color: "#000" }, send: () => {} });
  t.after(() => sender.destroy());
  let pieces: Uint8Array[] = [];
  const piecesOf = new CoeditPeer({ user: { name: "x", color: "#000" }, doc: sender.doc, send: (messages) => {
    if (pieces.length === 0) pieces = messages;
  } });
  piecesOf.text.insert(0, "p".repeat(300_000));
  piecesOf.destroy();
  assert.ok(pieces.length > 1);
  receive("carol", [pieces[0]!]);
  assert.equal(host.peer.assemblingSources, 1);
  host.retainGuests([]);
  assert.equal(host.peer.assemblingSources, 0);
});

test("the sync answer budget counts each answer once per guest it is delivered to", async (t) => {
  let now = 0;
  const notices: string[] = [];
  const host = new HostCoeditSession(
    { openCollabDoc: async () => true, closeCollabDoc: () => {}, sendCollabDocMessages: () => {} },
    "s1",
    "d1",
    "f.ts",
    "q".repeat(1_000_000),
    () => "Guest",
    () => {},
    { now: () => now, onNotice: (text) => notices.push(text) },
  );
  t.after(() => host.stop());
  assert.equal(await host.start(), true);
  host.retainGuests(["g1", "g2", "g3", "g4"]);
  const empty = new CoeditPeer({ user: { name: "x", color: "#000" }, send: () => {} });
  t.after(() => empty.destroy());
  let step1: Uint8Array[] = [];
  const asker = new CoeditPeer({ user: { name: "x", color: "#000" }, doc: empty.doc, send: (messages) => {
    // The first send is sync step 1; a later one is the asker's awareness removal.
    if (step1.length === 0) step1 = messages;
  } });
  asker.start();
  asker.destroy();
  let answers = 0;
  for (; answers < 16 && notices.length === 0; answers += 1) {
    host.receive({ sessionId: "s1", docId: "d1", guestId: "g1", messages: [coeditToBase64(step1[0]!)] });
    now += 3_100;
  }
  // About 1 MB per answer, delivered to four guests (4 MB): 16 MiB a minute is spent after five answers.
  // Counting each answer once would allow about sixteen.
  assert.ok(answers <= 6, `the budget notice came after ${answers} answers`);
});

// ── Round-2 review: pre-claiming a visible cursor id, and refusals that are never silent ──

test("repro: a guest cannot pre-claim another guest's visible cursor id before that guest's first edit", async (t) => {
  const { host, receive, sent, flushed } = await hub(t);
  const bobOut: Uint8Array[] = [];
  const bob = new CoeditPeer({ user: { name: "Bob", color: "#000" }, send: (messages) => bobOut.push(...messages) });
  t.after(() => bob.destroy());
  bob.start();
  receive("bob", bobOut.splice(0));
  const visible = [...host.peer.awareness.getStates().keys()].filter((id) => id !== host.peer.awareness.clientID);
  assert.deepEqual(visible, [bob.doc.clientID], "Bob's cursor id is his edit id and is visible");
  await flushed();
  sent.length = 0;
  const forger = new Y.Doc();
  Y.applyUpdate(forger, Y.encodeStateAsUpdate(host.peer.doc));
  forger.clientID = visible[0]!;
  const vector = Y.encodeStateVector(forger);
  forger.getText("content").insert(0, "x");
  receive("alice", [frameUpdate(Y.encodeStateAsUpdate(forger, vector))]);
  assert.equal(host.refusedUpdates, 1, "Alice's pre-claim is refused");
  await flushed();
  assert.deepEqual(sent.filter((payload) => payload.resyncGuestId !== undefined).map((payload) => [payload.resyncGuestId, payload.messages.length]), [["alice", 0]],
    "the refused guest is told to resync");
  Y.applyUpdate(bob.doc, Y.encodeStateAsUpdate(host.peer.doc), "sync");
  bobOut.length = 0;
  bob.text.insert(bob.text.length, "bob's first line\n");
  receive("bob", bobOut.splice(0));
  bob.text.insert(bob.text.length, "bob's second line\n");
  receive("bob", bobOut.splice(0));
  assert.equal(host.refusedUpdates, 1, "none of Bob's edits is refused");
  assert.equal(host.peer.text.toString(), bob.text.toString());
  // The reverse: a cursor cannot be registered under another guest's edit id.
  receive("alice", [awarenessMessage(bob.doc.clientID, 999, { user: { name: "Mallory" } })]);
  assert.notEqual(nameOf(host, bob.doc.clientID), "Mallory");
});

test("Main answers a forced resync only to the refused guest, once", () => {
  const relay = new CollabDocRelay(() => 0);
  relay.hostOpen("s1", { sessionId: "s1", docId: "d1", name: "f.ts" });
  relay.hostSend("s1", { sessionId: "s1", docId: "d1", messages: ["AA=="] });
  const head = relay.poll(null, "alice").seq;
  assert.equal(relay.hasNews(head, "alice"), false);
  assert.equal(relay.hostSend("s1", { sessionId: "s1", docId: "d1", messages: [], resyncGuestId: "alice" }), true);
  assert.equal(relay.hasNews(head, "alice"), true, "the waiting poll of the refused guest wakes");
  assert.equal(relay.hasNews(head, "bob"), false);
  assert.equal(relay.poll(head, "bob").resync, false);
  assert.equal(relay.poll(head, "alice").resync, true);
  assert.equal(relay.poll(head, "alice").resync, false, "once");
  assert.equal(relay.hostSend("s1", { sessionId: "s1", docId: "d1", messages: [] }), false, "an empty message without a resync is refused");
});
