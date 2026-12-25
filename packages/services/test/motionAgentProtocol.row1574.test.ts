// specs/editable-motion.md, "Agent tools" (row 1574): `interaction/motion` handled by the real
// `createOrvletAgentService` with `motion` wired to `createMotionAgentHost` over the real motion
// service and store, exactly as `packages/services/src/node.ts` wires it. A real
// `OrvletProtocolClient` on a memory transport carries the requests; answers are validated with
// `orvletMotionResponseSchema`, the schema the CLI MotionPort parses. Covers create from an outline,
// idempotent retries, scoped edits, stale refusal with the head, foreign-workspace and foreign-task
// refusal, same-path different-identity separation, and restart persistence.
// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/motionAgentProtocol.row1574.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { Emitter } from "@orvlet/rpc";
import {
  orvletMotionResponseSchema,
  orvletProtocolMethods,
  resolveWorkspaceKey,
  type OrvletMotionResponse,
  type OrvletProtocolMessage,
} from "@orvlet/shared";
import type { IArtifactService } from "../src/artifacts/artifact.js";
import { createMotionAgentHost } from "../src/motion/motionAgentHost.js";
import { withMotion } from "../src/motion/motionService.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import type { OrvletProtocolTransport, OrvletProtocolTransportClosedEvent } from "../src/orvlet-agent/orvletProtocolTransport.js";

const ROOT = "/work/motion-project";
const IDENTITY = "remote-row1574";

function memoryClient() {
  const incoming = new Emitter<OrvletProtocolMessage>();
  const closed = new Emitter<OrvletProtocolTransportClosedEvent>();
  const sent: OrvletProtocolMessage[] = [];
  const transport: OrvletProtocolTransport = {
    kind: "memory",
    onMessage: incoming.event,
    onClose: closed.event,
    async send(message) {
      sent.push(message);
      if ("method" in message && "id" in message && message.method === "session/list") {
        queueMicrotask(() => incoming.fire({ id: message.id, result: { sessions: [] } }));
      }
    },
    dispose() {
      incoming.dispose();
      closed.dispose();
    },
  };
  return { client: new OrvletProtocolClient(transport), incoming, sent };
}

const OUTLINE = {
  title: "Quarterly revenue",
  scenes: [
    { name: "Intro", heading: "Revenue grew 50%", text: "From 12 to 18 million." },
    { name: "Data", chart: { points: [{ label: "Q1", value: 12 }, { label: "Q2", value: 15 }, { label: "Q3", value: 18 }] } },
  ],
};

async function rig(options: { identity?: string; dir?: string } = {}) {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "orvlet-motion-agent-")));
  // Tasks known to the Host's task index: sess_a in the identity workspace and, separately, a task
  // with the same id in the plain path; sess_b only in the plain path.
  const tasks = new Set([`sess_a:${IDENTITY}`, `sess_a:${ROOT}`, `sess_b:${ROOT}`]);
  const makeArtifacts = () =>
    withMotion({} as IArtifactService, {
      rootDir: join(dir, "motion"),
      isTaskWorkspace: async ({ taskId, workspacePath, workspaceIdentity }) =>
        tasks.has(`${taskId}:${workspaceIdentity?.trim() || workspacePath}`),
    });
  const ref: { current: IArtifactService | undefined } = { current: makeArtifacts() };
  const agent = createOrvletAgentService({ motion: createMotionAgentHost(() => ref.current) });
  const link = memoryClient();
  const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => link.client);
  const identity = options.identity === undefined ? IDENTITY : options.identity;
  const own = identity
    ? { workspacePath: ROOT, workspaceIdentity: identity, workspaceKey: resolveWorkspaceKey({ workspacePath: ROOT, workspaceIdentity: identity }) }
    : { workspacePath: ROOT, workspaceKey: ROOT };
  await agent.listSessions({ workspacePath: ROOT, ...(identity ? { workspaceIdentity: identity } : {}), runtimePolicy: "existing-only" });
  let wire = 0;
  const ask = async (sessionId: string, operation: unknown, workspace: unknown = own, requestId = `req-${wire}`): Promise<OrvletProtocolMessage> => {
    const id = `wire-${++wire}`;
    link.incoming.fire({ id, method: orvletProtocolMethods.interactionMotion, params: { requestId, sessionId, workspace, operation } });
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = link.sent.find((message) => "id" in message && message.id === id && ("result" in message || "error" in message));
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`no answer for ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const result = async (...args: Parameters<typeof ask>): Promise<OrvletMotionResponse> => {
    const reply = await ask(...args);
    assert.ok("result" in reply, `expected a result: ${JSON.stringify(reply)}`);
    return orvletMotionResponseSchema.parse(reply.result);
  };
  return {
    own,
    ask,
    result,
    restartHost: () => {
      ref.current = makeArtifacts();
    },
    async cleanup() {
      existing.mock.restore();
      link.client.dispose();
      await agent.disposeAllAndWait();
      if (!options.dir) await rm(dir, { recursive: true, force: true });
    },
  };
}

test("create from an outline, retry, scoped edit, stale refusal and restart over interaction/motion", async () => {
  const r = await rig();
  try {
    const created = await r.result("sess_a", { kind: "create", outline: OUTLINE }, r.own, "sess_a:motion:call_1");
    assert.equal(created.ok, true);
    if (!created.ok || !("document" in created)) return;
    const doc = created.document;
    assert.equal(doc.title, "Quarterly revenue");
    assert.equal(doc.created, true);
    assert.deepEqual(doc.scenes.map((scene) => scene.elements.map((element) => element.id)), [["s1-heading", "s1-text"], ["s2-chart"]]);
    assert.equal(doc.durationMs, 6000);

    // The same tool call again returns the first document; it never makes a second one.
    const retried = await r.result("sess_a", { kind: "create", outline: OUTLINE }, r.own, "sess_a:motion:call_1");
    assert.ok(retried.ok && "document" in retried);
    if (!retried.ok || !("document" in retried)) return;
    assert.equal(retried.document.docId, doc.docId);
    assert.equal(retried.document.created, false);
    const listed = await r.result("sess_a", { kind: "list" });
    assert.ok(listed.ok && "documents" in listed && listed.documents.length === 1);

    const edited = await r.result("sess_a", {
      kind: "edit",
      docId: doc.docId,
      baseVersionHash: doc.versionHash,
      operations: [
        { op: "setText", elementId: "s1-heading", text: "Revenue grew 75%" },
        { op: "setChartPoint", elementId: "s2-chart", label: "Q3", value: 21 },
        { op: "setSceneDuration", sceneId: "scene-2", durationMs: 4500 },
      ],
    });
    assert.ok(edited.ok && "document" in edited);
    if (!edited.ok || !("document" in edited)) return;
    assert.notEqual(edited.document.versionHash, doc.versionHash);
    assert.equal(edited.document.versions, 2);
    assert.equal(edited.document.scenes[0]!.elements[0]!.text, "Revenue grew 75%");
    assert.equal(edited.document.scenes[0]!.elements[1]!.text, "From 12 to 18 million.", "untargeted text is unchanged");
    assert.deepEqual(edited.document.scenes[1]!.elements[0]!.points?.map((p) => p.value), [12, 15, 21]);
    assert.equal(edited.document.durationMs, 7500);

    // A second edit on the old version is refused as stale, with the current head, and writes nothing.
    const stale = await r.result("sess_a", {
      kind: "edit",
      docId: doc.docId,
      baseVersionHash: doc.versionHash,
      operations: [{ op: "setText", elementId: "s1-text", text: "overwritten" }],
    });
    assert.equal(stale.ok, false);
    if (stale.ok) return;
    assert.equal(stale.code, "stale");
    assert.equal(stale.headHash, edited.document.versionHash);
    const invalid = await r.result("sess_a", { kind: "edit", docId: doc.docId, baseVersionHash: edited.document.versionHash, operations: [{ op: "setText", elementId: "s1-heading" }] });
    assert.ok(!invalid.ok && invalid.code === "invalid", JSON.stringify(invalid));
    const badOutline = await r.result("sess_a", { kind: "create", outline: { title: "x", scenes: [{ name: "empty" }] } });
    assert.ok(!badOutline.ok && badOutline.code === "invalid");

    // A restarted Host reads the same head from disk.
    r.restartHost();
    const reread = await r.result("sess_a", { kind: "read", docId: doc.docId });
    assert.ok(reread.ok && "document" in reread);
    if (!reread.ok || !("document" in reread)) return;
    assert.equal(reread.document.versionHash, edited.document.versionHash);
    assert.equal(reread.document.scenes[0]!.elements[1]!.text, "From 12 to 18 million.");
  } finally {
    await r.cleanup();
  }
});

test("interaction/motion refuses another workspace and a task that is not in this workspace", async () => {
  const r = await rig();
  try {
    const other = await r.ask("sess_a", { kind: "list" }, { workspacePath: "/elsewhere", workspaceKey: "/elsewhere" });
    assert.ok("error" in other && other.error.code === -32602, JSON.stringify(other));
    assert.match(String("error" in other ? other.error.message : ""), /does not match this runtime/u);
    // sess_b belongs to the plain path, not to this identity: equal paths never merge.
    const foreign = await r.result("sess_b", { kind: "create", outline: OUTLINE });
    assert.ok(!foreign.ok && /does not belong/u.test(foreign.errorMessage), JSON.stringify(foreign));
    const malformed = await r.ask("sess_a", { kind: "delete" });
    assert.ok("error" in malformed && malformed.error.code === -32602);
  } finally {
    await r.cleanup();
  }
});

test("a same-path runtime without the remote identity cannot see the identity's documents", async () => {
  const shared = await mkdtemp(join(tmpdir(), "orvlet-motion-agent-shared-"));
  // Both runtimes use one Host store and the same task id and path; only the workspace identity
  // keeps them apart.
  const remote = await rig({ dir: shared });
  let docId = "";
  try {
    const created = await remote.result("sess_a", { kind: "create", outline: OUTLINE });
    assert.ok(created.ok && "document" in created);
    docId = created.ok && "document" in created ? created.document.docId : "";
  } finally {
    await remote.cleanup();
  }
  const local = await rig({ identity: "", dir: shared });
  try {
    const listed = await local.result("sess_a", { kind: "list" });
    assert.ok(listed.ok && "documents" in listed);
    assert.equal(listed.ok && "documents" in listed ? listed.documents.length : -1, 0);
    const read = await local.result("sess_a", { kind: "read", docId });
    assert.ok(!read.ok && read.code === "not_found", JSON.stringify(read));
  } finally {
    await local.cleanup();
    await rm(shared, { recursive: true, force: true });
  }
});
