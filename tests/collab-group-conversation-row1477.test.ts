// Run with: pnpm exec tsx --test tests/collab-group-conversation-row1477.test.ts
// specs/collab-group-conversation-row1477.md: two pinned peer clients on loopback join one host's
// conversation. Pinning, roles, the people thread with mentions, attachments, an AI that answers only
// `@AI` from a contributor, immediate role changes and revocation. Everything binds 127.0.0.1.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { checkServerIdentity } from "node:tls";
import test, { type TestContext } from "node:test";
import {
  parseCollabMentions,
  type CollabGuestPrompt,
  type CollabPeerState,
  type CollabTaskView,
  type RemoteControlInterfaceOption,
} from "../packages/shared/src/index.ts";
import { CollabController } from "../packages/desktop/src/main/collab/collabController.ts";
import {
  COLLAB_PIN_MISMATCH,
  CollabPeerClient,
  parseCollabInvitation,
} from "../packages/desktop/src/main/collab/collabPeerClient.ts";
import {
  certificateFingerprint,
  createRemoteControlCertificate,
  type RemoteControlCertificate,
} from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";

const LOOPBACK_ONLY: RemoteControlInterfaceOption[] = [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }];
const SHARING_WINDOW = 7;

let certificates: Promise<[RemoteControlCertificate, RemoteControlCertificate]> | null = null;
const testCertificates = () =>
  (certificates ??= Promise.all([createRemoteControlCertificate("127.0.0.1"), createRemoteControlCertificate("127.0.0.1")]));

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

const settledTask: CollabTaskView = {
  title: "Plan the launch",
  status: "done",
  items: [{ kind: "assistant", id: 1, text: "Ready.", streaming: false, at: 1 }],
  olderItemsOmitted: false,
  waitingForHost: false,
  acceptsPrompt: true,
};

async function until(read: () => boolean, label: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (read()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out: ${label}`);
}

async function setUp(t: TestContext) {
  const [cert, otherCert] = await testCertificates();
  const port = await freePort();
  const prompts: CollabGuestPrompt[] = [];
  let answer: (prompt: CollabGuestPrompt) => { outcome: "done" | "refused"; message?: string } = () => ({ outcome: "done" });
  // `controller` is assigned below; the sharing window answers each relayed prompt.
  let controller: CollabController;
  controller = new CollabController({
    listInterfaces: () => LOOPBACK_ONLY,
    now: () => Date.now(),
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => {},
    sendGuestPrompt: (_windowId, prompt) => {
      prompts.push(prompt);
      setTimeout(() => controller.resolvePrompt(SHARING_WINDOW, { actionId: prompt.actionId, ...answer(prompt) }), 10);
      return true;
    },
    createCertificate: async () => cert,
  });
  t.after(() => controller.shutdown());
  const started = await controller.start(SHARING_WINDOW, { taskId: "task-1", title: "Plan the launch", address: "127.0.0.1", port });
  assert.ok(started.session, started.error ?? "sharing did not start");
  controller.publishTask(SHARING_WINDOW, { sessionId: started.session.sessionId, view: settledTask });
  const states: Record<string, CollabPeerState[]> = {};
  const peer = (label: string) => {
    states[label] = [];
    const client = new CollabPeerClient({
      logger: { info: () => {}, warn: () => {} },
      onStateChanged: (state) => states[label]!.push(state),
    });
    t.after(() => client.leave(null));
    return client;
  };
  const invitation = () => controller.getState(SHARING_WINDOW).session?.invitation ?? "";
  const guests = () => controller.getState(SHARING_WINDOW).session?.guests ?? [];
  const raw = (path: string, token: string, body: unknown) =>
    new Promise<number>((resolve, reject) => {
      const payload = JSON.stringify(body);
      const request = httpsRequest(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: `/api/v1/${path}`,
          ca: cert.certificatePem,
          agent: false,
          checkServerIdentity: (_host, presented) => checkServerIdentity("127.0.0.1", presented),
          headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, "content-type": "application/json" },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        },
      );
      request.on("error", reject);
      request.end(payload);
    });
  return { controller, port, prompts, setAnswer: (next: typeof answer) => void (answer = next), peer, states, invitation, guests, cert, otherCert, raw };
}

test("invitation: the URL carries the fingerprint and code in its fragment; parsing refuses public and unpinned ones", async (t) => {
  const { invitation, cert, port } = await setUp(t);
  const text = invitation();
  assert.match(text, new RegExp(`^https://127\\.0\\.0\\.1:${port}/#fp=([0-9A-F]{2}:){31}[0-9A-F]{2}&code=[A-Z2-9]{4}-[A-Z2-9]{4}$`, "u"));
  const parsed = parseCollabInvitation(text);
  assert.ok(parsed.ok);
  assert.equal(parsed.invitation.fingerprint, certificateFingerprint(cert.certificatePem));
  assert.equal(parseCollabInvitation(text.replace("https://127.0.0.1", "https://8.8.8.8")).ok, false, "a public address is refused");
  assert.equal(parseCollabInvitation(text.replace("https:", "http:")).ok, false, "plain http is refused");
  assert.equal(parseCollabInvitation(text.replace(/#fp=[^&]+/u, "#fp=")).ok, false, "no fingerprint, no join");
  assert.equal(parseCollabInvitation(text.replace(/&code=.*/u, "")).ok, false, "no code, no join");
});

test("pinning: a mismatched fingerprint is refused before the code is sent; the right one joins", async (t) => {
  const { invitation, otherCert, peer, guests } = await setUp(t);
  const real = invitation();
  const forged = real.replace(/#fp=[^&]+/u, `#fp=${certificateFingerprint(otherCert.certificatePem)}`);
  const alice = peer("alice");
  const refused = await alice.join(forged, "Alice");
  assert.equal(refused.status, "ended");
  assert.equal(refused.error, COLLAB_PIN_MISMATCH);
  assert.equal(guests().length, 0);
  // The code was never sent: the same invitation, with the true fingerprint, still admits Alice.
  assert.equal(invitation(), real, "the code is unspent and no wrong attempt was counted");
  const joined = await alice.join(real, "Alice");
  assert.equal(joined.status, "joined", joined.error ?? "");
  assert.deepEqual(guests().map((guest) => [guest.name, guest.role, guest.allowPrompts]), [["Alice", "commenter", false]]);
});

test("two peers: roles, the people thread with mentions, and immediate role changes", async (t) => {
  const { controller, invitation, peer, states, guests, raw } = await setUp(t);
  const alice = peer("alice");
  assert.equal((await alice.join(invitation(), "Alice")).status, "joined");
  await controller.renewCode();
  const bob = peer("bob");
  assert.equal((await bob.join(invitation(), "Bob")).status, "joined");
  const [aliceId, bobId] = guests().map((guest) => guest.id) as [string, string];
  await until(() => bob.getState().view?.role === "commenter", "bob's first view");

  // A commenter writes to the group; mentions resolve to people connected now.
  assert.deepEqual(await alice.post("@Bob can you check the dates? cc @host"), { ok: true });
  await until(() => (bob.getState().view?.feed.length ?? 0) === 1, "bob sees alice's message");
  const entry = bob.getState().view!.feed[0]!;
  assert.equal(entry.guest, "Alice");
  assert.equal(entry.authorId, aliceId);
  assert.deepEqual(entry.mentions, [bobId, "host"]);
  assert.equal(bob.getState().view!.you, bobId, "bob can mark entries that mention him");

  // The host writes to the group too.
  assert.ok(controller.postHostMessage(SHARING_WINDOW, "Thanks @Alice"));
  await until(() => (alice.getState().view?.feed.length ?? 0) === 2, "alice sees the host");
  assert.deepEqual(alice.getState().view!.feed[1]!.mentions, [aliceId]);
  assert.equal(alice.getState().view!.feed[1]!.guest, "Host");

  // Bob becomes a viewer: his page learns it at once, and every post route refuses him.
  const before = states.bob!.length;
  await controller.setGuestRole(SHARING_WINDOW, bobId, "viewer");
  await until(() => bob.getState().view?.role === "viewer", "bob's role change wakes his long poll", 2_000);
  assert.ok(states.bob!.length > before);
  const refused = await bob.post("hello");
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /viewer/u);
  const token = (bob as unknown as { token: string }).token;
  assert.equal(await raw("suggest", token, { text: "x" }), 403);
  assert.equal(await raw("prompt", token, { text: "x" }), 403);
  assert.equal(await raw("doc", token, { docId: "d", messages: [] }), 403);
  assert.equal(controller.getState(SHARING_WINDOW).session!.feed.length, 2, "nothing from the viewer reached the thread");

  // Removal revokes at once: the long poll ends and the token stops working.
  await controller.removeGuest(SHARING_WINDOW, bobId);
  await until(() => bob.getState().status === "ended", "bob is revoked", 2_000);
  assert.match(bob.getState().error ?? "", /removed/u);
  assert.equal(await raw("comment", token, { text: "still here?" }), 401);
  assert.equal(alice.getState().status, "joined", "alice stays in the conversation");
});

test("restrained AI: only a contributor's @AI message reaches the model, with its attachment", async (t) => {
  const { controller, invitation, peer, prompts, guests } = await setUp(t);
  const alice = peer("alice");
  await alice.join(invitation(), "Alice");
  const aliceId = guests()[0]!.id;

  // People talk among themselves: no prompt.
  assert.deepEqual(await alice.post("I think we should launch on Tuesday"), { ok: true });
  // A commenter's @AI message is posted but the AI does not answer.
  const commenter = await alice.post("@AI what do you think?");
  assert.equal(commenter.ok, true);
  assert.equal(commenter.ai?.outcome, "refused");
  assert.match(commenter.ai?.message ?? "", /Only contributors/u);
  assert.equal(prompts.length, 0);

  await controller.setGuestRole(SHARING_WINDOW, aliceId, "contributor");
  assert.equal(guests()[0]!.allowPrompts, true, "contributor is the old prompt grant");
  assert.deepEqual(await alice.post("Contributors chatting without a mention"), { ok: true });
  assert.equal(prompts.length, 0, "no mention, no model call");

  const attachment = { name: "dates.csv", mediaType: "text/csv" as const, text: "day,ok\nTue,yes\nWed,no\n" };
  const asked = await alice.post("@AI which day works best?", attachment);
  assert.deepEqual(asked, { ok: true, ai: { outcome: "done" } });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.text, "@AI which day works best?");
  assert.deepEqual(prompts[0]!.attachment, attachment);
  assert.equal(prompts[0]!.guest, "Alice");
  assert.equal(prompts[0]!.guestId, aliceId);
  const feed = controller.getState(SHARING_WINDOW).session!.feed;
  assert.equal(feed.filter((entry) => entry.kind === "prompt").length, 0, "the @AI message is the only entry");
  assert.deepEqual(feed.at(-1)!.mentions, ["ai"]);
  assert.equal(feed.at(-1)!.attachment?.name, "dates.csv");
});

test("restrained AI: the sharing window's refusal (memory on) is what the contributor sees", async (t) => {
  const { controller, invitation, peer, setAnswer, guests } = await setUp(t);
  const alice = peer("alice");
  await alice.join(invitation(), "Alice");
  await controller.setGuestRole(SHARING_WINDOW, guests()[0]!.id, "contributor");
  setAnswer(() => ({ outcome: "refused", message: "The host's memory is on for this task, so guests cannot ask the AI yet." }));
  const result = await alice.post("@Orvlet summarize");
  assert.deepEqual(result.ai, { outcome: "refused", message: "The host's memory is on for this task, so guests cannot ask the AI yet." });
});

test("attachments: metadata in the view, content by id, and the oldest content drops past twenty", async (t) => {
  const { controller, invitation, peer, guests } = await setUp(t);
  const alice = peer("alice");
  await alice.join(invitation(), "Alice");
  await controller.renewCode();
  const bob = peer("bob");
  await bob.join(invitation(), "Bob");
  assert.equal(guests().length, 2);
  const first = await alice.post("notes", { name: "notes.md", mediaType: "text/markdown", text: "# Notes\n- one" });
  assert.equal(first.ok, true);
  await until(() => (bob.getState().view?.feed.length ?? 0) === 1, "bob sees the attachment entry");
  const meta = bob.getState().view!.feed[0]!.attachment!;
  assert.deepEqual({ ...meta, id: "x" }, { id: "x", name: "notes.md", mediaType: "text/markdown", chars: 13, available: true });
  assert.equal(JSON.stringify(bob.getState().view).includes("# Notes"), false, "the view never carries the content");
  assert.deepEqual(await bob.attachment(meta.id), { name: "notes.md", mediaType: "text/markdown", text: "# Notes\n- one" });

  // Limits: a too-long attachment and a binary media type are refused.
  assert.equal((await alice.post("big", { name: "big.txt", mediaType: "text/plain", text: "x".repeat(32_001) })).ok, false);
  assert.equal(
    (await alice.post("img", { name: "a.png", mediaType: "image/png" as "text/plain", text: "x" })).ok,
    false,
  );
  for (let index = 0; index < 20; index += 1) {
    // 30 posts a minute per guest; Bob takes half.
    const author = index % 2 === 0 ? bob : alice;
    assert.equal((await author.post(`file ${index}`, { name: `f${index}.txt`, mediaType: "text/plain", text: `content ${index}` })).ok, true);
  }
  const feed = controller.getState(SHARING_WINDOW).session!.feed;
  assert.equal(feed[0]!.attachment?.available, false, "the oldest attachment content dropped");
  assert.equal(await bob.attachment(meta.id), null);
  assert.equal(feed.filter((entry) => entry.attachment?.available).length, 20);
  assert.equal(controller.attachmentText(SHARING_WINDOW, feed.at(-1)!.attachment!.id), "content 19");
  assert.equal(controller.attachmentText(SHARING_WINDOW + 1, feed.at(-1)!.attachment!.id), null, "only the sharing window reads attachments");
});

test("mentions: longest name first, word boundaries, no email addresses, each id once", () => {
  const people = [
    { id: "g1", name: "Ann" },
    { id: "g2", name: "Ann Lee" },
    { id: "g3", name: "Bo" },
  ];
  assert.deepEqual(parseCollabMentions("@ann lee and @Ann, @AI @orvlet @HOST", people), ["g2", "g1", "ai", "host"]);
  assert.deepEqual(parseCollabMentions("mail bo@example.com or @Bob", people), [], "no mention inside a word or of a longer name");
  assert.deepEqual(parseCollabMentions("@AIrport", people), []);
});

test("names: a guest cannot take the host's or the AI's name", async (t) => {
  const { controller, invitation, peer, guests } = await setUp(t);
  const alice = peer("alice");
  await alice.join(invitation(), "Host");
  await controller.renewCode();
  const bob = peer("bob");
  await bob.join(invitation(), "AI");
  assert.deepEqual(guests().map((guest) => guest.name), ["Host (2)", "AI (2)"]);
});
