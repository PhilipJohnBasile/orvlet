// Run with: pnpm exec tsx --test packages/services/test/remoteHostOwnsRemoteWorkspaceRow1378.test.ts
// The remote workspace Host (desktop-attached remote) runs the remote workspace's own runtime: the
// desktop's remote identity names its local workspace there, and the desktop lease
// (remoteSessionId) never reaches it. The lease rule therefore applies on the desktop only. Without
// this, the remote Host never indexed its own tasks: remote tasks were missing from the sidebar and
// from cross-session listing, and every cross-session operation said the task was not available.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { SessionsIndexTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type { IOrvletAgentService } from "../src/orvlet-agent/orvletAgent.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const identity = "remote:ssh:127.0.0.1:2222:user:/home/user/project";

async function subscribeCalls(ownsRemoteWorkspaces: boolean | undefined): Promise<Array<Record<string, unknown>>> {
  const temp = await mkdtemp(join(tmpdir(), "row1378-remote-host-"));
  const repo = new TaskIndexRepo(join(temp, "tasks-index.sqlite"));
  const index = new Emitter<SessionsIndexTopicWireCandidate>();
  const config = new Emitter<never>();
  const calls: Array<Record<string, unknown>> = [];
  const agentService = {
    onDynamicSessionsIndexFrame() {
      return index.event;
    },
    onDynamicWorkspaceConfigFrame() {
      return config.event;
    },
    async subscribeSessionsIndexV4(input: Record<string, unknown>) {
      calls.push({ kind: "index-subscribe", ...input });
      return { ack: { subscriptionId: "index", mode: "snapshot", logEpoch: "epoch" } };
    },
    async subscribeWorkspaceConfigV4() {
      return { ack: { subscriptionId: "config", mode: "snapshot", logEpoch: "config-epoch" } };
    },
    async unsubscribeSessionsIndexV4() {},
    async unsubscribeWorkspaceConfigV4() {},
    async listSessions() {
      return [];
    },
    async readSession() {
      throw Error("not used");
    },
  } as unknown as IOrvletAgentService;
  const syncer = createOrvletTaskIndexSyncer({
    agentService,
    taskIndexRepo: repo,
    ...(ownsRemoteWorkspaces === undefined ? {} : { ownsRemoteWorkspaces }),
  });
  try {
    syncer.ensureSessionSubscription({ workspacePath: "/home/user/project", workspaceIdentity: identity, sessionId: "task-1" });
    await tick();
    await tick();
    return calls;
  } finally {
    syncer.disposeAll();
    await tick();
    repo.close();
    await rm(temp, { recursive: true, force: true });
    index.dispose();
    config.dispose();
  }
}

test("the remote workspace Host ingests its own workspace under the desktop's remote identity without a lease", async () => {
  assert.equal(isRemoteWorkspaceIdentity(identity), true);
  const calls = await subscribeCalls(true);
  assert.equal(calls.length, 1, "the remote Host subscribes to its own sessions index");
  assert.equal(calls[0]!.workspaceIdentity, identity);
  assert.equal(calls[0]!.remoteSessionId, undefined, "no lease is invented");
});

test("the desktop still requires the actual lease for a remote identity", async () => {
  assert.deepEqual(await subscribeCalls(undefined), [], "no lease-less remote ingest on the desktop");
  assert.deepEqual(await subscribeCalls(false), []);
});
