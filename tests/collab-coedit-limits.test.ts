// Run with: pnpm exec tsx --test tests/collab-coedit-limits.test.ts
// specs/collab-coediting.md, "Chunks", "Host checks on guest messages", "No amplification", "Who wrote
// what", "Start", "A message Main refuses" and "Guest cursors": the review's repros as tests. The host
// is the sharing window's HostCoeditSession, Main is the real CollabDocRelay, the guest is a CoeditPeer
// or the guest page's client module.
import assert from "node:assert/strict";
import test from "node:test";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import {
  collabDocMessagesSchema,
  COLLAB_COEDIT_FILE_REFUSED,
  COLLAB_COEDIT_MAX_STATE_BYTES,
  COLLAB_COEDIT_RELAY_FAILED,
  COLLAB_COEDIT_START_RACE,
  COLLAB_COEDIT_SYNC_ANSWER_BUDGET_BYTES,
  COLLAB_COEDIT_TOO_LARGE,
  type CollabDocMessages,
} from "../packages/shared/src/collab-coedit.ts";
import {
  CoeditPeer,
  COEDIT_CHUNK_BYTES,
  coeditFromBase64,
  coeditToBase64,
  updateTouchesOnlyContent,
  Y,
} from "../packages/shared/src/collab-coedit-peer.ts";
import { CollabDocRelay } from "../packages/desktop/src/main/collab/collabDocRelay.ts";
import { CoeditGuestClient } from "../packages/desktop/src/renderer/collab-guest/coeditClient.ts";
import {
  COEDIT_ANSWER_BUDGET_NOTICE,
  GUEST_COEDIT_COLOR,
  HostCoeditSession,
  sanitizeCoeditCursor,
  type HostCoeditBridge,
} from "../packages/ui/src/collab/coedit/hostCoeditSession.ts";
import { startCoedit } from "../packages/ui/src/collab/coedit/startCoedit.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const guestUser = { name: "g", color: "#000" };

function recordingBridge() {
  const sent: CollabDocMessages[] = [];
  const closed: string[] = [];
  const bridge: HostCoeditBridge = {
    openCollabDoc: async () => true,
    closeCollabDoc: (request) => closed.push(request.reason ?? ""),
    sendCollabDocMessages: (payload) => sent.push(payload),
  };
  return { bridge, sent, closed, sentChars: () => sent.reduce((sum, p) => sum + p.messages.reduce((a, m) => a + m.length, 0), 0) };
}

/** The guest's messages to the host in posts of at most 32, as Main relays them. */
function deliver(host: HostCoeditSession, messages: Uint8Array[]): void {
  const encoded = messages.map(coeditToBase64);
  for (let at = 0; at < encoded.length; at += 32) {
    const payload = { sessionId: "s1", docId: "d1", messages: encoded.slice(at, at + 32) };
    assert.ok(collabDocMessagesSchema.safeParse(payload).success, "every guest post fits Main's schema");
    host.receive(payload);
  }
}

function syncStep1Of(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

test("repro A: a document larger than one message reaches the guest in chunks through Main", async () => {
  const relay = new CollabDocRelay(() => Date.now());
  let refused = 0;
  const bridge: HostCoeditBridge = {
    openCollabDoc: async (request) => relay.hostOpen("s1", request),
    closeCollabDoc: (request) => relay.hostClose("s1", request),
    sendCollabDocMessages: (payload) => {
      if (!relay.hostSend("s1", payload)) refused += 1;
    },
  };
  // 600,000 characters: below the text limit, far above one 256 KiB message.
  const host = new HostCoeditSession(bridge, "s1", "d1", "f.ts", "x".repeat(600_000), () => "Sam", () => {});
  assert.equal(await host.start(), true);
  const guest = new CoeditPeer({ user: guestUser, send: (messages) => deliver(host, messages) });
  guest.start();
  await tick();
  let seq: number | null = null;
  for (let round = 0; round < 20; round += 1) {
    const poll = relay.poll(seq);
    if (poll.messages.length === 0) break;
    for (const message of poll.messages) assert.ok(coeditFromBase64(message).length <= COEDIT_CHUNK_BYTES + 32);
    guest.receive(poll.messages.map(coeditFromBase64));
    seq = poll.seq;
    await tick();
  }
  assert.equal(refused, 0, "Main accepted every batch");
  assert.equal(guest.text.toString(), "x".repeat(600_000));
  assert.equal(relay.endedReason(), null);
  host.stop();
  guest.destroy();
});

test("chunks: reassembly refuses pieces out of order and never applies a partial message", () => {
  const sent: Uint8Array[] = [];
  const source = new CoeditPeer({ user: guestUser, send: (messages) => sent.push(...messages) });
  source.text.insert(0, "y".repeat(COEDIT_CHUNK_BYTES * 2));
  assert.ok(sent.length >= 3, "a large update is sent as pieces");
  const target = new CoeditPeer({ user: guestUser, send: () => {} });
  const swapped = [sent[1]!, sent[0]!, ...sent.slice(2)];
  assert.ok(target.receive(swapped) > 0);
  assert.equal(target.text.length, 0);
  assert.equal(target.receive(sent), 0);
  assert.equal(target.text.length, COEDIT_CHUNK_BYTES * 2);
  source.destroy();
  target.destroy();
});

test("repro B: updates to shared types other than `content` are refused and the host document stays small", async () => {
  const { bridge } = recordingBridge();
  let ended: string | null = null;
  const host = new HostCoeditSession(bridge, "s1", "d1", "f.ts", "", () => "Sam", (reason) => (ended = reason));
  await host.start();
  const out: Uint8Array[] = [];
  const guest = new CoeditPeer({ user: guestUser, send: (messages) => out.push(...messages) });
  const blob = "y".repeat(200_000);
  for (let index = 0; index < 20; index += 1) guest.doc.getMap("junk").set(`k${index}`, blob);
  deliver(host, out);
  assert.ok(host.refusedUpdates >= 20);
  assert.ok(Y.encodeStateAsUpdate(host.peer.doc).length < 1_000, "nothing outside `content` was kept");
  assert.equal(host.peer.doc.share.has("junk"), false);
  assert.equal(ended, null);
  host.stop();
  guest.destroy();
});

test("only plain text in `content`: embeds, formatting and nested types are refused", () => {
  const plain = new Y.Doc();
  plain.getText("content").insert(0, "hello");
  assert.equal(updateTouchesOnlyContent(Y.encodeStateAsUpdate(plain)), true);
  const edited = new Y.Doc();
  Y.applyUpdate(edited, Y.encodeStateAsUpdate(plain));
  edited.getText("content").delete(0, 2);
  assert.equal(updateTouchesOnlyContent(Y.encodeStateAsUpdate(edited)), true);
  const formatted = new Y.Doc();
  formatted.getText("content").insert(0, "bold", { bold: true });
  assert.equal(updateTouchesOnlyContent(Y.encodeStateAsUpdate(formatted)), false);
  const embed = new Y.Doc();
  embed.getText("content").insertEmbed(0, { image: "x" });
  assert.equal(updateTouchesOnlyContent(Y.encodeStateAsUpdate(embed)), false);
  const nested = new Y.Doc();
  nested.getText("content").insertEmbed(0, new Y.Map());
  assert.equal(updateTouchesOnlyContent(Y.encodeStateAsUpdate(nested)), false);
  const other = new Y.Doc();
  other.getText("other").insert(0, "x");
  assert.equal(updateTouchesOnlyContent(Y.encodeStateAsUpdate(other)), false);
});

test("the size limits end co-editing with a notice", async () => {
  const { bridge, closed } = recordingBridge();
  let ended: string | null = null;
  const host = new HostCoeditSession(bridge, "s1", "d1", "f.ts", "", () => "Sam", (reason) => (ended = reason));
  await host.start();
  const out: Uint8Array[] = [];
  const guest = new CoeditPeer({ user: guestUser, send: (messages) => out.push(...messages) });
  guest.text.insert(0, "abcdefghij".repeat(110_000));
  deliver(host, out);
  assert.equal(ended, COLLAB_COEDIT_TOO_LARGE);
  assert.deepEqual(closed, [COLLAB_COEDIT_TOO_LARGE]);
  guest.destroy();

  // The encoded document cap (4 MiB by default) of every peer.
  assert.ok(COLLAB_COEDIT_MAX_STATE_BYTES >= 4 * 1024 * 1024);
  const small = new CoeditPeer({ user: guestUser, send: () => {}, maxStateBytes: 10_000 });
  const rejected: string[] = [];
  const capped = new CoeditPeer({ user: guestUser, send: () => {}, maxStateBytes: 10_000, onRejected: (reason) => rejected.push(reason) });
  small.text.insert(0, "z".repeat(20_000));
  const update = Y.encodeStateAsUpdate(small.doc);
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  syncProtocol.writeUpdate(encoder, update);
  assert.equal(capped.receive([encoding.toUint8Array(encoder)]), 1);
  assert.deepEqual(rejected, ["size"]);
  assert.equal(capped.text.length, 0);
  small.destroy();
  capped.destroy();
});

test("repro C: repeated sync requests get one answer per 3 s, by state vector, within a byte budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_000_000;
  const notices: string[] = [];
  const { bridge, sent, sentChars } = recordingBridge();
  const host = new HostCoeditSession(bridge, "s1", "d1", "f.ts", "z".repeat(250_000), () => "Sam", () => {}, {
    now: () => now,
    onNotice: (text) => notices.push(text),
  });
  await host.start();
  await Promise.resolve();
  sent.length = 0;
  const empty = new Y.Doc();
  const step1 = syncStep1Of(empty);
  deliver(host, Array.from({ length: 32 }, () => step1));
  await Promise.resolve();
  const inChars = coeditToBase64(step1).length * 32;
  const first = sentChars();
  assert.ok(first > 250_000 && first < 2 * 250_000 * 1.4, "exactly one full answer for 32 requests");
  assert.ok(first / inChars < 5_000, `amplification bounded (${Math.round(first / inChars)}x)`);

  // The later requests are answered together after 3 s, with the latest state vector.
  sent.length = 0;
  const caughtUp = new Y.Doc();
  Y.applyUpdate(caughtUp, Y.encodeStateAsUpdate(host.peer.doc));
  deliver(host, [syncStep1Of(caughtUp)]);
  now += 2_999;
  t.mock.timers.tick(2_999);
  await Promise.resolve();
  assert.equal(sent.length, 0, "nothing before the interval");
  now += 1;
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.ok(sentChars() < 200, "a peer that has the document gets only what it lacks");

  // Full-state requests every 3 s stop at the per-minute budget, with a notice.
  let answered = 0;
  for (let round = 0; round < 20; round += 1) {
    sent.length = 0;
    now += 3_000;
    t.mock.timers.tick(3_000);
    deliver(host, [step1]);
    await Promise.resolve();
    if (sent.length > 0) answered += 1;
  }
  assert.ok(answered <= 20, "at most one answer every 3 s");
  const perAnswer = Y.encodeStateAsUpdate(host.peer.doc).length;
  assert.ok(answered * perAnswer <= COLLAB_COEDIT_SYNC_ANSWER_BUDGET_BYTES + perAnswer, "the minute budget holds");
  host.stop();
  empty.destroy();
  caughtUp.destroy();
  // 250 kB answers every 3 s stay below 16 MiB per minute; a 1 MB document does not.
  let bigNow = 5_000_000;
  const big = recordingBridge();
  const bigHost = new HostCoeditSession(big.bridge, "s1", "d1", "f.ts", "q".repeat(1_000_000), () => "Sam", () => {}, {
    now: () => bigNow,
    onNotice: (text) => notices.push(text),
  });
  await bigHost.start();
  await Promise.resolve();
  let bigAnswers = 0;
  for (let round = 0; round < 20; round += 1) {
    big.sent.length = 0;
    bigNow += 3_000;
    t.mock.timers.tick(3_000);
    deliver(bigHost, [syncStep1Of(new Y.Doc())]);
    await Promise.resolve();
    if (big.sent.length > 0) bigAnswers += 1;
  }
  assert.ok(bigAnswers < 20, `the budget held back answers (${bigAnswers})`);
  assert.ok(notices.includes(COEDIT_ANSWER_BUDGET_NOTICE));
  bigHost.stop();
});

test("repro D: the guest's awareness user is overwritten and only a well-formed cursor is kept", async () => {
  const { bridge } = recordingBridge();
  const host = new HostCoeditSession(bridge, "s1", "d1", "f.ts", "abc", () => "<img src=x onerror=alert(1)>", () => {});
  await host.start();
  const out: Uint8Array[] = [];
  const guest = new CoeditPeer({ user: { name: "Host", color: "red;background:url(https://evil)" }, send: (m) => out.push(...m) });
  guest.awareness.setLocalStateField("cursor", { anchor: { bogus: 1 }, head: 5 });
  guest.awareness.setLocalStateField("extra", "x".repeat(1000));
  guest.start();
  deliver(host, out);
  const state = host.peer.awareness.getStates().get(guest.doc.clientID) as Record<string, unknown>;
  assert.deepEqual(Object.keys(state).sort(), ["user"]);
  assert.deepEqual(state.user, { name: "<img src=x onerror=alert(1)> (guest)", color: GUEST_COEDIT_COLOR, colorLight: `${GUEST_COEDIT_COLOR}33` });

  // A real relative position is kept.
  Y.applyUpdate(guest.doc, Y.encodeStateAsUpdate(host.peer.doc));
  out.length = 0;
  const position = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(guest.text, 1));
  guest.awareness.setLocalStateField("cursor", { anchor: position, head: position });
  deliver(host, out);
  const kept = host.peer.awareness.getStates().get(guest.doc.clientID) as Record<string, unknown>;
  assert.deepEqual(kept.cursor, JSON.parse(JSON.stringify({ anchor: position, head: position })));
  assert.equal(sanitizeCoeditCursor({ anchor: position, head: position, x: 1 }), undefined);
  assert.equal(sanitizeCoeditCursor({ anchor: { type: { client: -1, clock: 0 } }, head: position }), undefined);
  assert.equal(sanitizeCoeditCursor({ anchor: { tname: "t".repeat(300) }, head: position }), undefined);
  host.stop();
  guest.destroy();
});

test("who wrote what: only guest changes mark the session as guest-edited", async () => {
  const { bridge } = recordingBridge();
  let guestEdits = 0;
  const host = new HostCoeditSession(bridge, "s1", "d1", "f.ts", "start", () => "Sam", () => {}, { onGuestEdit: () => (guestEdits += 1) });
  await host.start();
  assert.equal(host.guestEdited, false, "the initial text is the host's");
  host.peer.text.insert(0, "host ");
  assert.equal(host.guestEdited, false, "the host's own typing is the host's");
  const out: Uint8Array[] = [];
  const guest = new CoeditPeer({ user: guestUser, send: (m) => out.push(...m) });
  Y.applyUpdate(guest.doc, Y.encodeStateAsUpdate(host.peer.doc));
  out.length = 0;
  guest.text.insert(guest.text.length, " guest");
  guest.text.insert(0, "!");
  deliver(host, out);
  assert.equal(host.guestEdited, true);
  assert.equal(guestEdits, 1, "reported once");
  // The host's undo undoes only the host's own change.
  host.undoManager.undo();
  assert.equal(host.peer.text.toString(), "!start guest");
  host.stop();
  guest.destroy();
});

test("start: the text is taken after the checks and compared after Main answered", async () => {
  const base = (overrides: Partial<Parameters<typeof startCoedit>[0]> = {}) => {
    const { bridge, closed } = recordingBridge();
    return {
      closed,
      input: {
        path: "/w/f.ts",
        name: "f.ts",
        sessionId: "s1",
        docId: "d1",
        bridge,
        check: async () => null,
        snapshot: () => ({ text: "one", version: "v1" }),
        guestName: () => "Sam",
        onEnded: () => {},
        ...overrides,
      },
    };
  };

  const ok = base();
  const started = await startCoedit(ok.input);
  assert.ok("session" in started);
  assert.equal(started.session.peer.text.toString(), "one");
  started.session.stop();

  // A reload during start: the editor text changes while Main opens the document.
  let text = "one";
  const reload = base({ snapshot: () => ({ text, version: text === "one" ? "v1" : "v2" }) });
  const openCollabDoc = reload.input.bridge.openCollabDoc;
  reload.input.bridge = { ...reload.input.bridge, openCollabDoc: async (request) => ((text = "two"), openCollabDoc(request)) };
  assert.deepEqual(await startCoedit(reload.input), { message: COLLAB_COEDIT_START_RACE });
  assert.deepEqual(reload.closed, [COLLAB_COEDIT_START_RACE], "the guest is told co-editing stopped");

  // Same text, new version on disk.
  let version = "v1";
  const disk = base({ snapshot: () => ({ text: "one", version }) });
  const diskOpen = disk.input.bridge.openCollabDoc;
  disk.input.bridge = { ...disk.input.bridge, openCollabDoc: async (request) => ((version = "v2"), diskOpen(request)) };
  assert.deepEqual(await startCoedit(disk.input), { message: COLLAB_COEDIT_START_RACE });

  // The file became a link to a secret while starting.
  let checks = 0;
  const swapped = base({ check: async () => ((checks += 1), checks > 1 ? "The file resolves outside the workspace." : null) });
  const result = await startCoedit(swapped.input);
  assert.deepEqual(result, { message: `${COLLAB_COEDIT_FILE_REFUSED} The file resolves outside the workspace.` });
  assert.deepEqual(swapped.closed, [COLLAB_COEDIT_FILE_REFUSED]);

  const secret = base({ path: "/w/.env", name: ".env" });
  assert.ok("message" in (await startCoedit(secret.input)));
});

test("a message Main refuses ends co-editing for both sides with a notice", async () => {
  const relay = new CollabDocRelay(() => Date.now());
  assert.equal(relay.hostOpen("s1", { sessionId: "s1", docId: "d1", name: "f.ts" }), true);
  const tooLong = "A".repeat(400 * 1024);
  assert.equal(relay.hostSend("s1", { sessionId: "s1", docId: "d1", messages: [tooLong] }), false);
  assert.equal(relay.current(), null);
  assert.equal(relay.endedReason(), COLLAB_COEDIT_RELAY_FAILED);
  assert.equal(relay.poll(null).ended, COLLAB_COEDIT_RELAY_FAILED);

  // The guest page: a post Main refuses as invalid ends co-editing there too.
  const endings: (string | null)[] = [];
  const client = new CoeditGuestClient(
    {
      get: async () => ({ status: 200, body: { doc: { docId: "d1", name: "f.ts" }, seq: 1, messages: [], resync: false, ended: null } }),
      post: async () => ({ status: 400, body: { error: "That co-editing message is not valid." } }),
    },
    guestUser,
    { onEnded: (reason) => endings.push(reason) },
  );
  await client.pollOnce(new AbortController().signal);
  assert.ok(client.peer);
  client.peer.text.insert(0, "hi");
  await client.flush();
  assert.deepEqual(endings, [COLLAB_COEDIT_RELAY_FAILED]);
  assert.equal(client.peer, null);
});
