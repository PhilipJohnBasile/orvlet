// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/command-inbox-unstarted-retry.row3177.test.ts
// specs/interrupted-turns.md, "Accepted runs that never started (row 3177)": the retry-once rule
// lives inside CommandInbox admission. These tests use a fake owner whose claim keeps the marker in
// memory; the durable claim is covered by unstarted-run-retry-claim.row3177.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parseCommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { CommandInbox, queueItemIdForCommand } from "../src/orvlet-protocol-v4/command-inbox.ts";
import { unstartedRunRetrySnapshot } from "../src/orvlet-protocol-v4/command-inbox-unstarted-retry.ts";
import type {
  CommandInboxHost,
  CommandInboxOutcome,
  RunAdmissionLease,
  UnstartedRunRetry,
  UnstartedRunRetryClaim,
} from "../src/orvlet-protocol-v4/command-inbox-types.ts";

const SESSION = "sess_retry";
const EPOCH = "epoch-current";

interface Owner {
  host: CommandInboxHost;
  claims: UnstartedRunRetry[];
  admitRunCalls: string[];
  /** Order in which the owner saw claims and policy questions. */
  order: string[];
  refuse?: UnstartedRunRetryClaim;
  markers: Set<string>;
}

function owner(overrides: Partial<CommandInboxHost> = {}, state: { markers?: Set<string> } = {}): Owner {
  const self: Owner = {
    claims: [],
    admitRunCalls: [],
    order: [],
    markers: state.markers ?? new Set<string>(),
    host: {
      getRevision: (sessionId) => (sessionId === SESSION ? 3 : null),
      getLogEpoch: (sessionId) => (sessionId === SESSION ? EPOCH : null),
      claimUnstartedRunRetry: async (retry) => {
        self.claims.push(retry);
        self.order.push(`claim:${retry.commandId}`);
        if (self.refuse) return self.refuse;
        // The marker is keyed by the durable input id, as the session owner keys it.
        if (self.markers.has(retry.queueItemId)) return { verdict: "refused", reasonCode: "retry.alreadyRetried" };
        self.markers.add(retry.queueItemId);
        return { verdict: "claimed" };
      },
      ...overrides,
    },
  };
  return self;
}

function retryOf(text: string, overrides: Partial<UnstartedRunRetry> = {}): UnstartedRunRetry {
  const commandId = overrides.commandId ?? randomUUID();
  return {
    sessionId: SESSION,
    commandId,
    queueItemId: queueItemIdForCommand(commandId),
    admittedSequence: 4,
    admittedAt: 1_700_000_000_000,
    logEpoch: EPOCH,
    command: {
      commandId,
      clientId: "client-original",
      sessionId: SESSION,
      type: "sendText",
      payload: { text, toolDisallowlist: ["Bash"] },
      issuedAt: 1_700_000_000_000,
    },
    ...overrides,
  };
}

function sendText(text: string, commandId = randomUUID()) {
  return { commandId, clientId: "client-live", sessionId: SESSION, type: "sendText", payload: { text }, issuedAt: Date.now() };
}

function executed(outcome: CommandInboxOutcome): Extract<CommandInboxOutcome, { kind: "execute" }> {
  assert.equal(outcome.kind, "execute", JSON.stringify(outcome.ack));
  return outcome as Extract<CommandInboxOutcome, { kind: "execute" }>;
}

test("an accepted run that never started is admitted for one retry with its stored command", async () => {
  const o = owner();
  const inbox = new CommandInbox(o.host);
  const retry = retryOf("Run me once");
  const outcome = executed(await inbox.retryUnstartedRun(retry));
  assert.equal(o.claims.length, 1);
  assert.deepEqual(
    { ...o.claims[0], command: undefined },
    { ...retry, command: undefined },
    "the claim receives the identity it was asked about",
  );
  assert.equal(outcome.envelope.commandId, retry.commandId, "the retry keeps the command identity");
  assert.equal(outcome.queueItemId, retry.queueItemId, "and its durable input id");
  assert.equal(outcome.envelope.type, "sendText");
  assert.deepEqual(outcome.envelope.payload, { text: "Run me once", toolDisallowlist: ["Bash"] }, "the stored tool limits travel with it");
  assert.equal(outcome.ack.status, "accepted");
  outcome.settle({ status: "accepted", result: { type: "inputAccepted", delivery: "startNow", inputId: retry.commandId } });
});

test("a second retry of the same run is refused and never executed", async () => {
  const o = owner();
  const inbox = new CommandInbox(o.host);
  const retry = retryOf("Only once");
  executed(await inbox.retryUnstartedRun(retry)).settle({ status: "failed", reasonCode: "fault.command.executionFailed" });

  // The same process answers from the fact it already holds, without asking the owner again.
  const again = await inbox.retryUnstartedRun(retry);
  assert.equal(again.kind, "ack");
  assert.equal(o.claims.length, 1, "the owner is not asked twice by one process");

  // A later process (new inbox, same durable marker) asks the owner, who finds the marker.
  const next = owner({}, { markers: o.markers });
  const later = await new CommandInbox(next.host).retryUnstartedRun(retry);
  assert.equal(later.kind, "ack");
  assert.equal(later.ack.status, "rejected");
  assert.equal(later.ack.reasonCode, "retry.alreadyRetried");
  assert.equal(next.claims.length, 1);
});

for (const reasonCode of ["retry.started", "retry.superseded", "retry.identityMismatch", "retry.notOwner"] as const) {
  test(`a claim refused with ${reasonCode} is answered and never executed`, async () => {
    const o = owner();
    o.refuse = { verdict: "refused", reasonCode };
    const inbox = new CommandInbox(o.host);
    const retry = retryOf("Must not run");
    const outcome = await inbox.retryUnstartedRun(retry);
    assert.equal(outcome.kind, "ack");
    assert.equal(outcome.ack.status, "rejected");
    assert.equal(outcome.ack.reasonCode, reasonCode);
    // Nothing is pinned: the task's admission gate is free for the next command.
    assert.equal(inbox.hasPinnedSessionState(SESSION), false);
    executed(await inbox.handle(sendText("Next message"))).settle({ status: "accepted" });
  });
}

test("a retry proposed by an earlier run of the task is stale: the owner is not asked", async () => {
  const o = owner();
  const inbox = new CommandInbox(o.host);
  const outcome = await inbox.retryUnstartedRun(retryOf("Stale", { logEpoch: "epoch-before-restart" }));
  assert.equal(outcome.kind, "ack");
  assert.equal(outcome.ack.status, "stale");
  assert.equal(outcome.ack.reasonCode, "proto.staleLogEpoch");
  assert.equal(o.claims.length, 0, "a stale run id cannot spend the retry");
  assert.equal(o.markers.size, 0);
});

test("a stored command that does not match the run identity is refused before the owner is asked", async () => {
  const cases: Array<[string, (retry: UnstartedRunRetry) => UnstartedRunRetry]> = [
    ["another command id", (retry) => ({ ...retry, command: { ...(retry.command as object), commandId: randomUUID() } })],
    ["another task", (retry) => ({ ...retry, command: { ...(retry.command as object), sessionId: "sess_other" } })],
    ["another command type", (retry) => ({ ...retry, command: { ...(retry.command as object), type: "stop", payload: {} } })],
    ["another durable input id", (retry) => ({ ...retry, queueItemId: "queue_someone-else" })],
    ["an invalid stored payload", (retry) => ({ ...retry, command: { ...(retry.command as object), payload: { text: 7 } } })],
    ["a secret-bearing payload", (retry) => ({
      ...retry,
      command: {
        ...(retry.command as object),
        payload: { text: "x", freshProviderSession: true },
      },
    })],
  ];
  for (const [name, mutate] of cases) {
    const o = owner();
    const outcome = await new CommandInbox(o.host).retryUnstartedRun(mutate(retryOf("Mismatch")));
    assert.equal(outcome.kind, "ack", name);
    assert.equal(outcome.ack.status, "rejected", name);
    assert.equal(outcome.ack.reasonCode, "retry.identityMismatch", name);
    assert.equal(o.claims.length, 0, name);
  }
});

test("the unchanged guards run before the claim, and Host run admission is asked after it", async () => {
  // A guard refusal spends nothing.
  const guarded = owner({ guard: () => ({ verdict: "reject", reasonCode: "guard.activeTurn" }) });
  const refused = await new CommandInbox(guarded.host).retryUnstartedRun(retryOf("Guarded"));
  assert.equal(refused.kind, "ack");
  assert.equal(refused.ack.reasonCode, "guard.activeTurn");
  assert.equal(guarded.claims.length, 0);

  // Policy is asked last, and its lease (turn-scoped tool limits) is attached to the retry.
  let finished: string | undefined;
  const lease: RunAdmissionLease = {
    toolDisallowlist: ["memory_write"],
    startNowOnly: true,
    claimed: false,
    finish: (outcome) => {
      finished = outcome;
    },
  };
  const o = owner();
  o.host.admitRun = async (envelope) => {
    o.order.push(`policy:${envelope.commandId}`);
    return { verdict: "allow", lease };
  };
  const retry = retryOf("Policy");
  const outcome = executed(await new CommandInbox(o.host).retryUnstartedRun(retry));
  assert.deepEqual(o.order, [`claim:${retry.commandId}`, `policy:${retry.commandId}`]);
  assert.equal(outcome.runLease, lease);
  assert.equal(finished, undefined);
  outcome.settle({ status: "accepted" });

  // A policy refusal after the claim is a refusal: the retry is spent and nothing runs.
  const denied = owner();
  denied.host.admitRun = async () => ({ verdict: "reject", reasonCode: "policy.budgetExceeded", message: "No budget." });
  const policyRefused = await new CommandInbox(denied.host).retryUnstartedRun(retryOf("Denied"));
  assert.equal(policyRefused.kind, "ack");
  assert.equal(policyRefused.ack.reasonCode, "policy.budgetExceeded");
  assert.equal(denied.markers.size, 1);
});

test("a command sent after the restart is admitted behind the retried run", async () => {
  const o = owner();
  const inbox = new CommandInbox(o.host);
  const retry = retryOf("First");
  const first = executed(await inbox.retryUnstartedRun(retry));

  const events: string[] = [];
  const laterCommand = inbox.handle(sendText("Second")).then((outcome) => {
    events.push("second admitted");
    return outcome;
  });
  // A second copy of the retried command waits for its final and is a duplicate, not a second run.
  const duplicate = inbox.handle(retry.command).then((outcome) => {
    events.push("duplicate answered");
    return outcome;
  });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(events, [], "nothing passes the retried run while it holds the task's gate");
  assert.equal(inbox.hasPinnedSessionState(SESSION), true);

  events.push("first settled");
  first.settle({ status: "accepted", result: { type: "inputAccepted", delivery: "startNow", inputId: retry.commandId } });
  const second = executed(await laterCommand);
  const copy = await duplicate;
  assert.equal(events[0], "first settled");
  assert.ok(second.admissionSeq > first.admissionSeq, "the later command has a later admission sequence");
  assert.equal(copy.kind, "ack");
  assert.equal(copy.ack.status, "duplicate");
  second.settle({ status: "accepted" });
});

test("a retry waits its turn behind a command that is already being admitted", async () => {
  const o = owner();
  const inbox = new CommandInbox(o.host);
  const running = executed(await inbox.handle(sendText("Already running")));
  let admitted = false;
  const retried = inbox.retryUnstartedRun(retryOf("Behind")).then((outcome) => {
    admitted = true;
    return outcome;
  });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(admitted, false);
  assert.equal(o.claims.length, 0, "the claim is made inside the task's gate, not before it");
  running.settle({ status: "accepted" });
  const outcome = executed(await retried);
  assert.ok(outcome.admissionSeq > running.admissionSeq);
  outcome.settle({ status: "accepted" });
});

test("an owner without the claim refuses every retry", async () => {
  const outcome = await new CommandInbox({
    getRevision: () => 1,
    getLogEpoch: () => EPOCH,
  }).retryUnstartedRun(retryOf("No owner"));
  assert.equal(outcome.kind, "ack");
  assert.equal(outcome.ack.status, "rejected");
  assert.equal(outcome.ack.reasonCode, "retry.notOwner");
});

test("the retry snapshot is written only for an input the record can reproduce exactly", () => {
  const owner = { branchGeneration: 2, workspaceKey: "/work/project" };
  const parsed = (raw: Record<string, unknown>) => {
    const result = parseCommandEnvelope({ clientId: "client-1", issuedAt: 1, ...raw });
    assert.ok(result.ok, JSON.stringify(raw));
    return result.envelope;
  };
  const message = (payload: Record<string, unknown>) =>
    unstartedRunRetrySnapshot(parsed({ commandId: "cmd-1", sessionId: SESSION, type: "sendText", payload }), owner);

  assert.deepEqual(message({ text: "Run", toolDisallowlist: ["Bash"], requestedDelivery: "startNow" }), {
    v: 1,
    commandId: "cmd-1",
    clientId: "client-1",
    branchGeneration: 2,
    workspaceKey: "/work/project",
    payload: { text: "Run", toolDisallowlist: ["Bash"], requestedDelivery: "startNow" },
  });
  // Fields with their own owner, reservation or secret, or a confirmed decision: no snapshot.
  assert.equal(message({ text: "Run", freshProviderSession: true }), null);
  assert.equal(message({ text: "Run", heldQueueDisposition: "keepQueueAndSend" }), null);
  assert.equal(message({ text: "Run", expectedHeldQueueItemIds: ["queue_x"] }), null);
  assert.equal(message({ text: "Run", context_refs: [] }), null);
  assert.equal(message({ text: "Run", requestedDelivery: "queue" }), null);
  assert.equal(message({ text: "Run", requestedDelivery: "guide" }), null);
  assert.equal(unstartedRunRetrySnapshot(parsed({ commandId: "cmd-1", sessionId: SESSION, type: "stop", payload: {} }), owner), null);
  assert.equal(message({ text: "Run" }) && unstartedRunRetrySnapshot(parsed({ commandId: "cmd-1", sessionId: SESSION, type: "sendText", payload: { text: "Run" } }), { branchGeneration: -1, workspaceKey: "/work/project" }), null);
  assert.equal(unstartedRunRetrySnapshot(parsed({ commandId: "cmd-1", sessionId: SESSION, type: "sendText", payload: { text: "Run" } }), { branchGeneration: 0, workspaceKey: " " }), null);

  // The first message of a new task is retried as a message to the task it created.
  const first = unstartedRunRetrySnapshot(
    parsed({
      commandId: "cmd-2",
      sessionId: null,
      type: "createSession",
      payload: { workspaceId: "/work/project", config: { mode: "build" }, firstInput: { text: "First", toolDisallowlist: ["Bash"] } },
    }),
    owner,
  );
  assert.deepEqual(first?.payload, { text: "First", toolDisallowlist: ["Bash"] });
  assert.equal(first?.commandId, "cmd-2");
  // A task created without a first message has nothing to retry.
  assert.equal(
    unstartedRunRetrySnapshot(parsed({ commandId: "cmd-3", sessionId: null, type: "createSession", payload: { workspaceId: "/work/project" } }), owner),
    null,
  );
});
