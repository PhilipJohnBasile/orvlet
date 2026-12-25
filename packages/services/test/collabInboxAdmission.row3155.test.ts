import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { createCollabInboxOwner } from "../src/collab-inbox/collabInboxOwner.js";
import { readTrustedOrvletAgentV4Connection } from "../src/orvlet-agent/orvletAgentConnectionScope.js";
import { CommandInbox } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/command-inbox.ts";
import { AttachmentUploadRegistry } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/attachment-upload-registry.ts";
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("production task adapter files enter real V4 upload and session admission gate; rejection/lost ACK retain retryable hold", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "inbox-admission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = { taskId: "session", workspacePath: "/same/path", workspaceIdentity: "remote:ssh:owner:/same/path", remoteSessionId: "remote-owner-lease" };
  const commands: CommandEnvelope[] = [];
  const modes: string[] = [];
  let mode = "ask";
  let refuse = true;
  let loseAck = false;
  let release!: () => void;
  let blocked = false;
  const inbox = new CommandInbox({
    getRevision: () => 0, getLogEpoch: () => "epoch",
    async admitRun(envelope) {
      if (envelope.commandId === "change-mode") { blocked = true; await new Promise<void>((r) => { release = r; }); mode = "plan"; return null; }
      modes.push(mode);
      return refuse ? { verdict: "reject", reasonCode: "policy.denied", message: "Refused by current policy" } : { verdict: "allow" };
    },
  });
  const artifactBytes = new Map<string, Uint8Array>();
  const registry = new AttachmentUploadRegistry({ now: Date.now, putSessionAttachment: async (_id, input) => {
    const ref = `artifact:${artifactBytes.size}`; artifactBytes.set(ref, input.bytes); return { ref };
  } });
  const routes: unknown[] = [];
  const wire = (params: Record<string, unknown>) => {
    const trusted = readTrustedOrvletAgentV4Connection(params);
    assert.ok(trusted, "the real attachment service rejects a bare, untrusted connection");
    routes.push(params);
    return { ...params, connectionId: trusted.connectionId } as never;
  };
  const tasks = createOrvletTaskServiceAdapter({
    taskIndexRepo: { noteUserMessage: async () => {}, listTaskMetas: async () => [{ ...scope, provider: "orvlet", title: "Task" }] } as never,
    taskIndexSyncer: new Proxy({}, { get: () => () => ({ dispose() {} }) }) as never,
    orvletAgentService: {
      sendPrompt: async () => { assert.fail("legacy session/send must never be called"); },
      attachmentBeginV4: async (p: Record<string, unknown>) => registry.begin(wire(p)),
      attachmentChunkV4: async (p: Record<string, unknown>) => registry.chunk(wire(p)),
      attachmentCommitV4: async (p: Record<string, unknown>) => registry.commit(wire(p)),
      attachmentAbortV4: async (p: Record<string, unknown>) => registry.abort(wire(p)),
      setConnectionFlowStateV4: async () => ({ state: "closed" }),
      async sendConversationCommandV4(params: { envelope: CommandEnvelope }) {
        assert.ok(readTrustedOrvletAgentV4Connection(params), "the same trusted relay admits the attachment-bearing command");
        routes.push(params); commands.push(params.envelope);
        const result = await inbox.handle(params.envelope);
        if (result.kind === "execute") result.settle({ status: "accepted" });
        if (loseAck) { loseAck = false; throw new Error("Lost admission ACK"); }
        return result.ack;
      },
    } as never,
  });
  await tasks.listTasks(scope);
  const owner = createCollabInboxOwner({ rootDir: () => join(root, "held-owner"), tasks });
  t.after(() => owner.dispose());
  const path = join(root, "source.txt"); await writeFile(path, "actual uploaded bytes");
  const hold = { requestId: "request", sessionId: "share-generation", task: scope, guestId: "guest", guest: "Sam", text: "Please inspect", files: [{ fileId: "file", name: "notes.txt", mediaType: "text/plain", bytes: 21, path }] };
  assert.equal((await owner.hold(hold)).ok, true);
  const target = { requestId: hold.requestId, sessionId: hold.sessionId, task: scope };
  const changing = inbox.handle({ commandId: "change-mode", clientId: "owner", sessionId: scope.taskId, issuedAt: Date.now(), baseRevision: 0, type: "switchCollaborationMode", payload: { mode: "plan" } });
  for (let i = 0; i < 20 && !blocked; i++) await tick();
  assert.equal(blocked, true);
  const sending = owner.send(target);
  for (let i = 0; i < 40 && !commands.length; i++) await tick();
  assert.equal(commands.length, 1); assert.deepEqual(modes, [], "Send waits behind the competing mode command");
  assert.equal((await owner.list({ sessionId: target.sessionId, task: scope }))[0]?.status, "sending");
  release(); const changed = await changing;
  assert.equal(changed.kind, "execute"); if (changed.kind === "execute") changed.settle({ status: "accepted" });
  assert.equal((await sending).ok, false); assert.deepEqual(modes, ["plan"]);
  assert.equal((await owner.list({ sessionId: target.sessionId, task: scope }))[0]?.status, "held");
  assert.equal(artifactBytes.size, 1); assert.equal(Buffer.from([...artifactBytes.values()][0]!).toString(), "actual uploaded bytes");
  const command = commands[0]!;
  assert.equal(command.type, "sendText"); assert.equal("mode" in command.payload, false);
  assert.equal("modelSelection" in command.payload, false);
  assert.ok((command.payload as { attachments: unknown[] }).attachments.length);
  for (const route of routes as Array<Record<string, unknown>>) {
    assert.equal(route.workspaceIdentity, scope.workspaceIdentity); assert.equal(route.remoteSessionId, scope.remoteSessionId);
  }
  refuse = false; loseAck = true;
  assert.equal((await owner.send(target)).ok, false, "lost ACK does not claim Sent");
  assert.equal((await owner.list({ sessionId: target.sessionId, task: scope }))[0]?.status, "held");
  assert.equal((await owner.send(target)).ok, true);
  assert.equal((await owner.list({ sessionId: target.sessionId, task: scope })).length, 0);
  assert.equal(new Set(commands.map((c) => c.commandId)).size, 1, "one stable command ID across explicit retries");
  assert.equal(modes.length, 2, "lost-ACK retry finds admitted command without another run admission");
  assert.equal(artifactBytes.size, 1, "same upload ID reuses committed bytes");
  assert.equal(await readFile(path, "utf8"), "actual uploaded bytes");
  assert.ok(await readdir(root));
});
