// Run with: pnpm exec tsx --test tests/project-share-members-row1478.test.ts
// specs/project-share-members-row1478.md: two pinned member clients on loopback against one host's
// project share. Pinning, roles, the scope boundary (unshared or unknown ids answer 404 before any
// relay), message and branch relays with the member's identity, branches visible to their owner only,
// file reads and writes with conflicts, role changes and removal. Everything binds 127.0.0.1.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import test, { type TestContext } from "node:test";
import type { ProjectShareRequest, ProjectShareResult, RemoteControlInterfaceOption } from "../packages/shared/src/index.ts";
import { ProjectShareController } from "../packages/desktop/src/main/projectShare/projectShareController.ts";
import {
  COLLAB_PIN_MISMATCH,
  parseCollabInvitation,
  PeerHttpError,
  pinnedRequest,
  type CollabInvitation,
} from "../packages/desktop/src/main/collab/collabPeerClient.ts";
import {
  certificateFingerprint,
  createRemoteControlCertificate,
  type RemoteControlCertificate,
} from "../packages/desktop/src/main/remoteControl/remoteControlCertificate.ts";

const LOOPBACK_ONLY: RemoteControlInterfaceOption[] = [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }];
const WINDOW = 3;
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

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

/** A member: the pinned invitation and its token. */
class Member {
  token: string | null = null;
  id = "";
  constructor(readonly invitation: CollabInvitation) {}
  async join(name: string) {
    const result = await pinnedRequest(this.invitation, { method: "POST", path: "join", body: { code: this.invitation.code, name } });
    this.token = String(result.token);
    this.id = String((result.member as { id: string }).id);
    return result;
  }
  get(path: string, signal?: AbortSignal) {
    return pinnedRequest(this.invitation, { method: "GET", path, token: this.token, ...(signal ? { signal } : {}) });
  }
  post(path: string, body: unknown) {
    return pinnedRequest(this.invitation, { method: "POST", path, token: this.token, body });
  }
  async status(run: () => Promise<unknown>): Promise<number> {
    try {
      await run();
      return 200;
    } catch (error) {
      if (error instanceof PeerHttpError) return error.status;
      throw error;
    }
  }
}

async function setUp(t: TestContext) {
  const [cert, otherCert] = await testCertificates();
  const port = await freePort();
  const requests: ProjectShareRequest[] = [];
  let answer: (request: ProjectShareRequest) => Omit<ProjectShareResult, "requestId"> = () => ({ outcome: "done" });
  let controller: ProjectShareController;
  controller = new ProjectShareController({
    listInterfaces: () => LOOPBACK_ONLY,
    now: () => Date.now(),
    logger: { info: () => {}, warn: () => {} },
    onStateChanged: () => {},
    sendRequest: (_windowId, request) => {
      requests.push(request);
      setTimeout(() => controller.resolve(WINDOW, { requestId: request.requestId, ...answer(request) }), 5);
      return true;
    },
    createCertificate: async () => cert,
  });
  t.after(() => controller.shutdown());
  const started = await controller.start(WINDOW, {
    workspaceKey: "/Users/me/launch",
    projectName: "launch",
    tasks: [
      { id: "task-plan", title: "Plan" },
      { id: "task-budget", title: "Budget" },
    ],
    files: [
      { path: "AGENTS.md", kind: "instructions" },
      { path: "notes/dates.md", kind: "file" },
    ],
    address: "127.0.0.1",
    port,
  });
  assert.ok(started.session, started.error ?? "sharing did not start");
  const session = started.session;
  controller.publishTask(WINDOW, {
    sessionId: session.sessionId,
    taskId: "task-plan",
    view: { title: "Plan", status: "done", items: [{ kind: "assistant", id: 1, text: "Plan ready.", streaming: false, at: 1 }], olderItemsOmitted: false, waitingForHost: false, acceptsPrompt: true },
  });
  const invitation = () => {
    const parsed = parseCollabInvitation(controller.getState(WINDOW).session?.invitation ?? "");
    assert.ok(parsed.ok);
    return parsed.invitation;
  };
  const member = async (name: string) => {
    const created = new Member(invitation());
    await created.join(name);
    await controller.renewCode();
    return created;
  };
  const roleOf = (id: string) => controller.getState(WINDOW).session?.members.find((entry) => entry.id === id)?.role;
  return { controller, session, requests, setAnswer: (next: typeof answer) => void (answer = next), invitation, member, otherCert, roleOf };
}

test("pinning and joining: a forged fingerprint is refused before the code is sent; members start as readers", async (t) => {
  const { invitation, otherCert, member, controller } = await setUp(t);
  const real = invitation();
  const forged = new Member({ ...real, fingerprint: certificateFingerprint(otherCert.certificatePem) });
  await assert.rejects(forged.join("Mallory"), (error: Error) => error.message === COLLAB_PIN_MISMATCH);
  assert.equal(controller.getState(WINDOW).session?.members.length, 0, "the code was not used");
  const alice = await member("Alice");
  const bob = await member("Bob");
  assert.deepEqual(controller.getState(WINDOW).session?.members.map((entry) => [entry.name, entry.role]), [["Alice", "read"], ["Bob", "read"]]);
  const view = await alice.get("view");
  assert.equal((view.project as { name: string }).name, "launch");
  assert.equal(view.role, "read");
  assert.deepEqual((view.tasks as Array<{ id: string }>).map((task) => task.id), ["task-plan", "task-budget"]);
  assert.deepEqual(view.files, [{ path: "AGENTS.md", kind: "instructions" }, { path: "notes/dates.md", kind: "file" }]);
  assert.notEqual(alice.id, bob.id);
});

test("policy withdrawal relays the authenticated member's current binding and ignores a stale answer", async (t) => {
  const { controller, requests, setAnswer, member } = await setUp(t);
  const alice = await member("Alice");
  assert.equal(await alice.status(() => alice.post("policy/withdraw", { requestId: "role-1" })), 403);
  assert.equal(requests.length, 0);
  await controller.setPerson(WINDOW, alice.id, "alice-policy-person");
  const initial = await alice.get("view");
  assert.equal(initial.policyBindingRevision, 1);
  assert.equal(await alice.status(() => alice.post("policy/withdraw", { requestId: "role-1", personId: "other-person" })), 400);
  assert.equal(requests.length, 0);
  setAnswer(() => ({ outcome: "done", policy: { myRequests: [] } }));
  assert.deepEqual(await alice.post("policy/withdraw", { requestId: "role-1" }), { myRequests: [] });
  assert.deepEqual(requests.at(-1), {
    kind: "policyWithdraw", sessionId: controller.getState(WINDOW).session?.sessionId,
    requestId: requests.at(-1)?.requestId, memberId: alice.id,
    member: "Alice",
    personId: "alice-policy-person", policyRequestId: "role-1",
  });
  let invalidated: Promise<void> | undefined;
  setAnswer(() => {
    invalidated = controller.setPerson(WINDOW, alice.id, null);
    return { outcome: "done", policy: { myRequests: ["old binding"] } };
  });
  assert.equal(await alice.status(() => alice.get("policy")), 409);
  await invalidated;
  assert.equal((await alice.get("view")).policyBindingRevision, 2);
});

test("scope boundary: unshared tasks and files answer 404 before anything is relayed", async (t) => {
  const { member, requests } = await setUp(t);
  const alice = await member("Alice");
  for (const path of ["task?id=task-secret", "file?path=src%2Fsecret.ts", "file?path=..%2F.ssh%2Fid_ed25519", "file?path=%2Fetc%2Fpasswd", "file?path=notes%2F..%2FAGENTS.md"]) {
    assert.equal(await alice.status(() => alice.get(path)), 404, path);
  }
  for (const [path, body] of [
    ["message", { taskId: "task-secret", text: "hi" }],
    ["branch", { taskId: "task-secret" }],
    ["file", { path: "src/secret.ts", content: "x", expectedSha256: SHA_A }],
  ] as const) {
    assert.equal(await alice.status(() => alice.post(path, body)), 404, path);
  }
  for (const path of ["tasks", "projects", "settings", "approve", "files"]) {
    assert.equal(await alice.status(() => alice.get(path)), 404, path);
  }
  assert.equal(requests.length, 0, "no unshared request reached the sharing window");
  const task = await alice.get("task?id=task-plan");
  assert.equal(((task.task as { items: Array<{ text: string }> }).items[0]!).text, "Plan ready.");
});

test("roles: read refuses messages, branches and edits; chat messages and branches; edit writes files", async (t) => {
  const { controller, member, requests, setAnswer, roleOf } = await setUp(t);
  const alice = await member("Alice");
  assert.equal(await alice.status(() => alice.post("message", { taskId: "task-plan", text: "hi" })), 403);
  assert.equal(await alice.status(() => alice.post("branch", { taskId: "task-plan" })), 403);
  assert.equal(await alice.status(() => alice.post("file", { path: "notes/dates.md", content: "x", expectedSha256: SHA_A })), 403);
  assert.equal(requests.length, 0);

  // A role change wakes the member's long poll at once.
  const first = await alice.get("view");
  const waiting = alice.get(`view?after=${String(first.version)}`);
  await controller.setRole(WINDOW, alice.id, "chat");
  assert.equal((await waiting).role, "chat");
  assert.equal(roleOf(alice.id), "chat");

  assert.deepEqual(await alice.post("message", { taskId: "task-plan", text: "Add a launch checklist" }), { outcome: "done" });
  const relayed = requests.at(-1)!;
  assert.equal(relayed.kind, "message");
  assert.deepEqual(
    relayed.kind === "message" ? [relayed.taskId, relayed.text, relayed.memberId, relayed.member] : [],
    ["task-plan", "Add a launch checklist", alice.id, "Alice"],
    "the relay names the authenticated member, never a member-supplied identity",
  );
  // The window's refusal (memory on, busy task) is what the member sees.
  setAnswer(() => ({ outcome: "refused", message: "The host's memory is on for this task, so guests cannot ask the AI yet." }));
  assert.deepEqual(await alice.post("message", { taskId: "task-plan", text: "again" }), {
    outcome: "refused",
    message: "The host's memory is on for this task, so guests cannot ask the AI yet.",
  });
  assert.equal(await alice.status(() => alice.post("file", { path: "notes/dates.md", content: "x", expectedSha256: SHA_A })), 403, "chat cannot edit");

  await controller.setRole(WINDOW, alice.id, "edit");
  setAnswer((request) =>
    request.kind === "writeFile"
      ? request.expectedSha256 === SHA_A
        ? { outcome: "done", sha256: SHA_B }
        : { outcome: "conflict", sha256: SHA_B }
      : { outcome: "done", content: "# Dates\n", sha256: SHA_A },
  );
  assert.deepEqual(await alice.get("file?path=notes%2Fdates.md"), { path: "notes/dates.md", kind: "file", content: "# Dates\n", sha256: SHA_A });
  assert.deepEqual(await alice.post("file", { path: "notes/dates.md", content: "# Dates\nTue\n", expectedSha256: SHA_A }), { status: "saved", sha256: SHA_B });
  assert.deepEqual(await alice.post("file", { path: "notes/dates.md", content: "late", expectedSha256: SHA_A.replace("a", "c") }), { status: "conflict", sha256: SHA_B });
  assert.equal(await alice.status(() => alice.post("file", { path: "AGENTS.md", content: "x".repeat(256 * 1024 + 1), expectedSha256: SHA_A })), 413, "AGENTS.md keeps its limit");
  const writes = requests.filter((request) => request.kind === "writeFile");
  assert.deepEqual(writes.map((request) => (request.kind === "writeFile" ? request.path : "")), ["notes/dates.md", "notes/dates.md"]);
});

test("branching: the branch is the member's own; other members never see it", async (t) => {
  const { controller, member, requests, setAnswer } = await setUp(t);
  const alice = await member("Alice");
  const bob = await member("Bob");
  await controller.setRole(WINDOW, alice.id, "chat");
  await controller.setRole(WINDOW, bob.id, "chat");
  setAnswer((request) => (request.kind === "branch" ? { outcome: "done", taskId: "task-branch-1", title: "Branch by Alice: Plan" } : { outcome: "done" }));
  assert.deepEqual(await alice.post("branch", { taskId: "task-plan" }), { outcome: "done", taskId: "task-branch-1" });
  const branchRequest = requests.at(-1)!;
  assert.equal(branchRequest.kind, "branch");
  assert.equal(branchRequest.memberId, alice.id);

  const aliceTasks = ((await alice.get("view")).tasks as Array<{ id: string; branchOf?: string; mine?: boolean }>);
  assert.deepEqual(aliceTasks.at(-1), { id: "task-branch-1", title: "Branch by Alice: Plan", branchOf: "task-plan", mine: true });
  const bobTasks = ((await bob.get("view")).tasks as Array<{ id: string }>).map((task) => task.id);
  assert.deepEqual(bobTasks, ["task-plan", "task-budget"], "Bob does not see Alice's branch");
  assert.equal(await bob.status(() => bob.get("task?id=task-branch-1")), 404);
  assert.equal(await bob.status(() => bob.post("message", { taskId: "task-branch-1", text: "peek" })), 404);
  const before = requests.length;
  assert.deepEqual(await alice.post("message", { taskId: "task-branch-1", text: "Try a later date" }), { outcome: "done" });
  assert.equal(requests.length, before + 1, "Alice works in her branch asynchronously");
  // The host sees the branch and its owner.
  const hostTask = controller.getState(WINDOW).session?.tasks.find((task) => task.id === "task-branch-1");
  assert.deepEqual(hostTask, { id: "task-branch-1", title: "Branch by Alice: Plan", branchOf: "task-plan", ownerId: alice.id });
});

test("removal and leaving: tokens stop working at once, open polls end, the others continue", async (t) => {
  const { controller, member } = await setUp(t);
  const alice = await member("Alice");
  const bob = await member("Bob");
  const view = await bob.get("view");
  const poll = bob.get(`view?after=${String(view.version)}`).then(
    () => "answered",
    (error: unknown) => (error instanceof PeerHttpError ? error.status : "error"),
  );
  await controller.removeMember(WINDOW, bob.id);
  assert.ok(["answered", 401].includes((await poll) as never), "the open poll ends");
  assert.equal(await bob.status(() => bob.get("view")), 401);
  assert.equal((await alice.get("view")).role, "read", "alice continues");
  await alice.post("leave", {});
  assert.equal(await alice.status(() => alice.get("view")), 401);
  assert.equal(controller.getState(WINDOW).session?.members.length, 0);
  assert.ok(controller.getState(WINDOW).session?.invitation, "a fresh code opens when the last member leaves");
});

test("stop: members see the ended state and nothing listens", async (t) => {
  const { controller, member, invitation } = await setUp(t);
  const alice = await member("Alice");
  const next = invitation();
  await controller.stop();
  await assert.rejects(alice.get("view"));
  await assert.rejects(new Member(next).join("Late"));
  assert.equal(controller.getState(WINDOW).session, null);
  assert.equal(controller.getState(WINDOW).endedReason, "The host stopped sharing the project.");
});
