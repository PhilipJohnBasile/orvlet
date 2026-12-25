// Run from the repository root with:
// pnpm exec tsx --test tests/collab-coedit-multi-guest-v153-row1247.test.ts
// specs/collab-coediting-multi-guest-row1247.md: authenticated guests share one host-owned Y.Doc.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import test, { type TestContext } from "node:test";
import type { RemoteControlInterfaceOption } from "../packages/shared/src/index.ts";
import { CollabController } from "../packages/desktop/src/main/collab/collabController.ts";
import { CollabDocRelay } from "../packages/desktop/src/main/collab/collabDocRelay.ts";
import { createRemoteControlCertificate, type RemoteControlCertificate } from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";
import { CoeditGuestClient, type CoeditTransport } from "../packages/desktop/src/renderer/collab-guest/coeditClient.ts";
import { CoeditPeer, coeditFromBase64, coeditToBase64, Y } from "../packages/shared/src/collab-coedit-peer.ts";
import { HostCoeditSession } from "../packages/ui/src/collab/coedit/hostCoeditSession.ts";

const LOOPBACK_ONLY: RemoteControlInterfaceOption[] = [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }];
const SHARING_WINDOW = 7;
let certificate: Promise<RemoteControlCertificate> | null = null;
const testCertificate = () => (certificate ??= createRemoteControlCertificate("127.0.0.1"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function call(options: { port: number; ca: string; method: string; path: string; token?: string; body?: unknown; signal?: AbortSignal }) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        ca: options.ca,
        agent: false,
        checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
        headers: {
          host: `127.0.0.1:${options.port}`,
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload ? { "content-type": "application/json" } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // An error response may have no JSON body.
          }
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    request.on("error", reject);
    options.signal?.addEventListener("abort", () => request.destroy(new Error("aborted")), { once: true });
    if (payload) request.write(payload);
    request.end();
  });
}

async function until(check: () => boolean, what: string, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

test("co-edit POST allowance is independent per guest identity", () => {
  const relay = new CollabDocRelay(() => 0);
  let alicePosts = 0;
  while (relay.allowPost("alice")) alicePosts += 1;
  assert.ok(alicePosts > 0);
  assert.equal(relay.allowPost("alice"), false, "Alice's exhausted bucket rejects another post");
  assert.equal(relay.allowPost("bob"), true, "Bob has a separate post allowance");
  relay.removeGuest("alice");
  assert.equal(relay.allowPost("alice"), true, "removing a guest clears only that guest's rate-limit state");
});

test("a coalesced sync answer includes history missing from every requesting guest", async (t: TestContext) => {
  const outbound: { messages: string[] }[] = [];
  const sessionId = "session-sync-fanout";
  const docId = "doc-sync-fanout";
  const host = new HostCoeditSession(
    {
      openCollabDoc: async () => true,
      closeCollabDoc: () => {},
      sendCollabDocMessages: ({ messages }) => outbound.push({ messages }),
    },
    sessionId,
    docId,
    "shared.ts",
    "seed\n",
    () => "Guest",
    () => {},
  );
  t.after(() => host.stop());
  assert.equal(await host.start(), true);
  outbound.length = 0;

  const makeGuestPeer = () => {
    let sent: Uint8Array[] = [];
    const peer = new CoeditPeer({ user: { name: "Guest", color: "#000" }, send: (messages) => { sent = messages; } });
    return { peer, sent: () => sent };
  };
  const alice = makeGuestPeer();
  const bob = makeGuestPeer();
  t.after(() => alice.peer.destroy());
  t.after(() => bob.peer.destroy());
  const receiveGuest = (guestId: string, messages: Uint8Array[]) =>
    host.receive({ sessionId, docId, guestId, messages: messages.map(coeditToBase64) });
  const applyRelayed = (peer: CoeditPeer, batches: { messages: string[] }[]) =>
    peer.receive(batches.flatMap((batch) => batch.messages.map(coeditFromBase64)));

  alice.peer.start();
  receiveGuest("alice", alice.sent());
  await until(() => outbound.length > 0, "Alice's initial sync answer");
  applyRelayed(alice.peer, outbound.splice(0));
  assert.equal(alice.peer.text.toString(), "seed\n");

  host.peer.text.insert(host.peer.text.length, "// newer host text\n");
  Y.applyUpdate(alice.peer.doc, Y.encodeStateAsUpdate(host.peer.doc));
  outbound.length = 0;

  // Bob has no history. His request is queued by the three-second answer limit. Alice then asks
  // from a state vector that already contains the text, so the combined answer must still include
  // everything Bob is missing.
  bob.peer.start();
  receiveGuest("bob", bob.sent());
  alice.peer.start();
  receiveGuest("alice", alice.sent());
  await sleep(30);
  outbound.length = 0;
  await until(() => outbound.length > 0, "the coalesced sync answer", 5_000);
  applyRelayed(bob.peer, outbound);
  assert.equal(bob.peer.text.toString(), host.peer.text.toString());
});

test("successive invitations admit four guests; their edits broadcast and one leave preserves the shared session", async (t: TestContext) => {
  const cert = await testCertificate();
  const port = await freePort();
  let host: HostCoeditSession | null = null;
  const controller = new CollabController({
    listInterfaces: () => LOOPBACK_ONLY,
    now: () => Date.now(),
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => {},
    sendGuestPrompt: () => true,
    createCertificate: async () => cert,
    sendDocToHost: (windowId, payload) => {
      if (windowId !== SHARING_WINDOW) return false;
      queueMicrotask(() => host?.receive(payload));
      return true;
    },
    loadCoeditScript: async () => "/* coedit */",
  });
  t.after(() => controller.shutdown());
  const started = await controller.start(SHARING_WINDOW, {
    taskId: "task-multi-guest",
    title: "Shared edit",
    address: "127.0.0.1",
    port,
  });
  assert.ok(started.session, started.error ?? "sharing did not start");
  const sessionId = started.session.sessionId;
  const api = (options: Omit<Parameters<typeof call>[0], "port" | "ca">) => call({ port, ca: cert.certificatePem, ...options });
  let lastUsedCode = "";
  const invite = async (name: string) => {
    await controller.renewCode();
    const code = controller.getState(SHARING_WINDOW).session?.pairing?.code ?? lastUsedCode;
    assert.ok(code, `a host-issued single-use invitation is available for ${name}`);
    const reply = await api({ method: "POST", path: "/api/v1/join", body: { code, name } });
    if (reply.status === 200) lastUsedCode = code;
    return reply;
  };
  const first = await invite("Alice");
  assert.equal(first.status, 200);
  const second = await invite("Bob");
  assert.equal(second.status, 200);
  const guests = [first, second].map((reply) => {
    const value = reply.body as { token: string; guest: { id: string; name: string } };
    assert.match(value.token, /^orv1\./u);
    return value;
  });
  assert.equal(new Set(guests.map((guest) => guest.token)).size, 2);
  const sessionView = controller.getState(SHARING_WINDOW).session;
  assert.deepEqual(sessionView?.guests.map((guest) => guest.name), ["Alice", "Bob"]);
  assert.deepEqual(sessionView?.guests.map((guest) => guest.allowPrompts), [false, false]);

  const ended: string[] = [];
  host = new HostCoeditSession(
    {
      openCollabDoc: async (request) => controller.openDoc(SHARING_WINDOW, request),
      closeCollabDoc: (request) => controller.closeDoc(SHARING_WINDOW, request),
      sendCollabDocMessages: (payload) => void controller.docToGuest(SHARING_WINDOW, payload),
    },
    sessionId,
    "doc-multi-guest",
    "shared.ts",
    "export const answer = 42;\n",
    (guestId) => guests.find((guest) => guest.guest.id === guestId)?.guest.name ?? "Unknown guest",
    (reason) => ended.push(reason),
  );
  t.after(() => host?.stop());
  assert.equal(await host.start(), true);
  controller.publishTask(SHARING_WINDOW, {
    sessionId,
    view: {
      title: "Shared edit",
      status: "settled",
      items: [],
      olderItemsOmitted: false,
      waitingForHost: false,
      acceptsPrompt: true,
    },
  });
  await controller.setAllowPrompts(SHARING_WINDOW, guests[0]!.guest.id, true);
  assert.equal(controller.getState(SHARING_WINDOW).session?.guests[0]?.allowPrompts, true);
  assert.equal(controller.getState(SHARING_WINDOW).session?.guests[1]?.allowPrompts, false, "another guest does not inherit a grant");
  const aliceView = await api({ method: "GET", path: "/api/v1/view", token: guests[0]!.token });
  const bobView = await api({ method: "GET", path: "/api/v1/view", token: guests[1]!.token });
  assert.equal(aliceView.body.canPrompt, true);
  assert.equal(bobView.body.canPrompt, false, "the guest API applies only the selected guest's prompt permission");
  const bobPrompt = await api({ method: "POST", path: "/api/v1/prompt", token: guests[1]!.token, body: { text: "Should not be sent" } });
  assert.equal((bobPrompt.body as { outcome: string }).outcome, "refused", "a guest without permission cannot submit a prompt");

  const third = await invite("Casey");
  assert.equal(third.status, 200);
  const fourth = await invite("Dana");
  assert.equal(fourth.status, 200);
  for (const reply of [third, fourth]) {
    const value = reply.body as { token: string; guest: { id: string; name: string } };
    assert.match(value.token, /^orv1\./u);
    guests.push(value);
    assert.equal(controller.getState(SHARING_WINDOW).session?.guests.find((guest) => guest.id === value.guest.id)?.allowPrompts, false,
      "a guest joining after another guest's prompt grant starts disabled");
  }
  const full = await invite("Eve");
  assert.equal(full.status, 409, "capacity is refused without issuing a token");
  assert.equal(new Set(guests.map((guest) => guest.token)).size, 4);
  assert.deepEqual(controller.getState(SHARING_WINDOW).session?.guests.map((guest) => guest.name), ["Alice", "Bob", "Casey", "Dana"]);
  assert.deepEqual(controller.getState(SHARING_WINDOW).session?.guests.map((guest) => guest.allowPrompts), [true, false, false, false]);

  const clients = guests.slice(0, 2).map((guest) => {
    const observed = { resyncs: 0 };
    const transport: CoeditTransport = {
      get: async (path, signal) => {
        const reply = await api({ method: "GET", path: `/api/v1/${path}`, token: guest.token, signal });
        if ((reply.body as { resync?: boolean }).resync) observed.resyncs += 1;
        return reply;
      },
      post: (path, body) => api({ method: "POST", path: `/api/v1/${path}`, token: guest.token, body }),
    };
    const client = new CoeditGuestClient(transport, { name: "Guest supplied name", color: "#000" });
    const loop = new AbortController();
    t.after(() => {
      loop.abort();
      client.destroy();
    });
    void client.run(loop.signal);
    return { guest, client, loop, observed };
  });
  await until(() => clients.every(({ client }) => client.peer?.text.toString() === host!.peer.text.toString()), "both guests' initial sync");

  host.peer.text.insert(0, "// host\n");
  clients[0]!.client.peer!.text.insert(clients[0]!.client.peer!.text.length, "// Alice\n");
  clients[1]!.client.peer!.text.insert(clients[1]!.client.peer!.text.length, "// Bob\n");
  await until(
    () => clients.every(({ client }) => client.peer?.text.toString() === host!.peer.text.toString()),
    "the host and both guests to converge",
  );
  const sharedText = host.peer.text.toString();
  assert.ok(sharedText.includes("// Alice\n"));
  assert.ok(sharedText.includes("// Bob\n"));
  await until(() => {
    const names = [...host!.peer.awareness.getStates().entries()]
      .filter(([id]) => id !== host!.peer.doc.clientID)
      .map(([, state]) => (state as { user: { name: string } }).user.name)
      .sort();
    return names.length === 2 && names[0] === "Alice (guest)" && names[1] === "Bob (guest)";
  }, "authenticated awareness names");
  const awarenessNames = [...host.peer.awareness.getStates().entries()]
    .filter(([id]) => id !== host!.peer.doc.clientID)
    .map(([, state]) => (state as { user: { name: string } }).user.name)
    .sort();
  assert.deepEqual(awarenessNames, ["Alice (guest)", "Bob (guest)"]);
  const peerAwarenessNames = (client: CoeditGuestClient) =>
    [...(client.peer?.awareness.getStates().entries() ?? [])]
      .filter(([id]) => id !== client.peer?.doc.clientID)
      .map(([, state]) => (state as { user: { name: string } }).user.name)
      .sort();
  await until(
    () => peerAwarenessNames(clients[0]!.client).includes("Bob (guest)") && peerAwarenessNames(clients[1]!.client).includes("Alice (guest)"),
    "guest awareness to fan out through the host relay",
  );
  const aliceClientId = clients[0]!.client.peer!.doc.clientID;
  const bobAwareness = clients[1]!.client.peer!.awareness;
  const previousAliceClock = bobAwareness.meta.get(aliceClientId)?.clock ?? -1;
  clients[0]!.client.peer!.awareness.setLocalStateField("user", { name: "Mallory", color: "#f00" });
  await until(
    () => (bobAwareness.meta.get(aliceClientId)?.clock ?? -1) > previousAliceClock,
    "the peer to receive Alice's changed awareness clock",
  );
  assert.ok(peerAwarenessNames(clients[1]!.client).includes("Alice (guest)"), "the host keeps the label from the authenticated identity");
  clients[0]!.client.peer!.text.insert(0, "// peer relay\n");
  await until(
    () => clients[1]!.client.peer?.text.toString().startsWith("// peer relay\n"),
    "an edit from one guest to reach the other guest",
  );

  // A replaced replica cannot recover its own accepted history from Main's replay: entries
  // originating from Alice are excluded for Alice. Her fresh sync request must restore it.
  await until(() => clients.every(({ client }) => client.peer?.text.toString() === host!.peer.text.toString()), "accepted history before the attack");
  const beforeAttack = host.peer.text.toString();
  assert.ok(beforeAttack.includes("// Alice\n") && beforeAttack.includes("// Bob\n") && beforeAttack.includes("// host\n"));
  const alice = clients[0]!;
  const bob = clients[1]!;
  const previousPeer = alice.client.peer!;
  const previousBobPeer = bob.client.peer;
  const forgedDoc = new Y.Doc();
  Y.applyUpdate(forgedDoc, Y.encodeStateAsUpdate(previousPeer.doc));
  forgedDoc.clientID = host.peer.doc.clientID;
  const forgedMessages: Uint8Array[] = [];
  const forger = new CoeditPeer({ doc: forgedDoc, user: { name: "Host", color: "#000" }, send: (messages) => forgedMessages.push(...messages) });
  forger.text.insert(0, "FORGED-ROW1247-HOST");
  const forgedReply = await api({ method: "POST", path: "/api/v1/doc", token: alice.guest.token,
    body: { docId: "doc-multi-guest", messages: forgedMessages.map(coeditToBase64) } });
  forger.destroy();
  assert.equal(forgedReply.status, 200, "Main admits opaque bytes; the host validates their identity");
  await until(() => alice.observed.resyncs === 1 && alice.client.peer !== previousPeer, "Alice's forced resync and replacement");
  await until(() => clients.every(({ client }) => client.peer?.text.toString() === beforeAttack), "fresh Alice replica recovers all accepted history", 10_000);
  assert.equal(host.peer.text.toString(), beforeAttack, "the forged content never changes the host");
  assert.equal(bob.observed.resyncs, 0, "only the attacker resyncs");
  assert.equal(bob.client.peer, previousBobPeer, "Bob keeps his replica");
  assert.notEqual(alice.client.peer!.doc.clientID, previousPeer.doc.clientID, "Alice's new replica has a fresh identity");
  host.peer.text.insert(host.peer.text.length, "// lawful host\n");
  alice.client.peer!.text.insert(0, "// lawful Alice\n");
  bob.client.peer!.text.insert(0, "// lawful Bob\n");
  await until(() => clients.every(({ client }) => client.peer?.text.toString() === host!.peer.text.toString()), "lawful edits after Alice's forced resync");
  for (const marker of ["// lawful host\n", "// lawful Alice\n", "// lawful Bob\n"]) assert.ok(host.peer.text.toString().includes(marker));
  assert.ok(!host.peer.text.toString().includes("FORGED-ROW1247"));

  const fourthGuestId = guests[3]!.guest.id;
  await controller.removeGuest(SHARING_WINDOW, fourthGuestId);
  await until(() => controller.getState(SHARING_WINDOW).session?.guests.length === 3, "Dana to be removed");
  assert.equal((await api({ method: "GET", path: "/api/v1/view", token: guests[3]!.token })).status, 401);
  assert.deepEqual(controller.getState(SHARING_WINDOW).session?.doc, { docId: "doc-multi-guest", name: "shared.ts" });

  const left = clients[0]!;
  left.loop.abort();
  left.client.destroy();
  assert.equal((await api({ method: "POST", path: "/api/v1/leave", token: left.guest.token })).status, 200);
  await until(() => controller.getState(SHARING_WINDOW).session?.guests.length === 2, "Alice to leave");
  assert.equal((await api({ method: "GET", path: "/api/v1/view", token: left.guest.token })).status, 401);
  assert.equal((await api({ method: "GET", path: "/api/v1/view", token: clients[1]!.guest.token })).status, 200);
  assert.deepEqual(controller.getState(SHARING_WINDOW).session?.doc, { docId: "doc-multi-guest", name: "shared.ts" });
  assert.deepEqual(ended, [], "one guest leaving does not end the shared Y.Doc");

  clients[1]!.client.peer!.text.insert(0, "// remains live\n");
  await until(() => host!.peer.text.toString().startsWith("// remains live\n"), "the remaining guest to keep editing");
  clients[1]!.loop.abort();
  clients[1]!.client.destroy();
  assert.equal((await api({ method: "POST", path: "/api/v1/leave", token: clients[1]!.guest.token })).status, 200);
  await until(() => controller.getState(SHARING_WINDOW).session?.guests.length === 1, "Bob to leave");
  assert.deepEqual(controller.getState(SHARING_WINDOW).session?.doc, { docId: "doc-multi-guest", name: "shared.ts" });
  assert.equal((await api({ method: "POST", path: "/api/v1/leave", token: guests[2]!.token })).status, 200);
  await until(() => controller.getState(SHARING_WINDOW).session?.guests.length === 0, "Casey to leave");
  assert.equal(controller.getState(SHARING_WINDOW).session?.doc, null, "the final guest leaving closes the shared Y.Doc");
  assert.deepEqual(ended, [], "the renderer host session remains responsible for handling Main's doc-close notification");
});
