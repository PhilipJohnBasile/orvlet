// Run with: pnpm exec tsx --test packages/services/test/claudeCodeSessionImportApply.test.ts
// Row 1623 third slice (specs/conversation-import-wizard.md): stage -> apply -> re-open ->
// search -> continue, through the real task-service adapter and a synthetic on-disk corpus
// in a temp dir (never real ~/.claude data). The agent runtime is a recorder at its service
// boundary; it stores imported-history sessions so reopen/continue see real adapter state.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ORVLET_PROTOCOL_NAME,
  ORVLET_PROTOCOL_VERSION,
  orvletSessionStateSnapshotSchema,
  type OrvletSessionStateSnapshot,
  type OrvletWorkspaceEvent,
  type TraceId,
} from "@orvlet/shared";
import { Emitter } from "@orvlet/rpc";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";

const WORKSPACE = "/example/project";
type Options = Parameters<typeof createOrvletTaskServiceAdapter>[0];
type CreateInput = Parameters<Options["orvletAgentService"]["createSession"]>[0];

function messageFor(
  sessionId: string,
  index: number,
  role: "user" | "assistant",
  content: string,
  timestamp: number,
) {
  const messageId = `msg-${index}`;
  return {
    info:
      role === "user"
        ? { messageId, sessionId, role, time: { created: timestamp }, agent: "orvlet" }
        : {
            messageId,
            sessionId,
            role,
            time: { created: timestamp },
            parentMessageId: "msg-0",
            agent: "orvlet",
            path: { cwd: WORKSPACE, root: WORKSPACE },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
    parts: [{ partId: `part-${index}`, sessionId, messageId, type: "text", text: content }],
  };
}

function snapshotFor(input: CreateInput): OrvletSessionStateSnapshot {
  const history = input.importedHistory;
  const messages =
    history && "messages" in history
      ? history.messages.map((message, index) =>
          messageFor(
            input.sessionId,
            index,
            message.role === "assistant" ? "assistant" : "user",
            message.content,
            message.timestamp ?? index + 1,
          ),
        )
      : [];
  return orvletSessionStateSnapshotSchema.parse({
    protocol: { name: ORVLET_PROTOCOL_NAME, version: ORVLET_PROTOCOL_VERSION },
    session: {
      sessionId: input.sessionId,
      workspace: {
        workspacePath: input.workspacePath,
        workspaceKey: input.workspaceIdentity ?? input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      },
      sessionKind: "interactive",
      title: history?.title,
      mode: "build",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    },
    settings: {
      model: { available: [] },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: "build" },
    },
    projection: {
      sessionId: input.sessionId,
      status: "idle",
      mode: "build",
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 200000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] },
    messages,
  });
}

const line = (value: unknown) => JSON.stringify(value);
// Built at runtime so this file never contains a token-shaped literal.
const SECRET = ["s", "k", "-"].join("") + "x".repeat(36);
const hashFile = async (path: string) =>
  createHash("sha256").update(await readFile(path)).digest("hex");

async function plantCorpus(dir: string) {
  const projects = join(dir, "projects");
  const slug = join(projects, "-example-project");
  await mkdir(slug, { recursive: true });
  const good = join(slug, "sess-quokka.jsonl");
  const malformed = join(slug, "broken.jsonl");
  await writeFile(
    good,
    [
      line({
        type: "user",
        sessionId: "sess-quokka",
        cwd: "/work/proj",
        timestamp: "2026-10-01T10:00:00Z",
        message: {
          role: "user",
          content: `Fix the quokka parser; key is ${SECRET}`,
        },
      }),
      line({
        type: "assistant",
        sessionId: "sess-quokka",
        timestamp: "2026-10-01T10:00:05Z",
        message: { role: "assistant", content: [{ type: "text", text: "The quokka is fixed." }] },
      }),
      "",
    ].join("\n"),
  );
  await writeFile(
    malformed,
    `${line({ sessionId: "broken", message: { role: "user", content: "hi" } })}\n{not json\n`,
  );
  return { projects, good, malformed };
}

test("stage -> apply -> re-open, search and continue as a native task; sources byte-identical", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1623-apply-"));
  setDataBaseDir(dir);
  const corpus = await plantCorpus(dir);
  const hashesBefore = new Map([
    [corpus.good, await hashFile(corpus.good)],
    [corpus.malformed, await hashFile(corpus.malformed)],
  ]);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const lease = {};
  const created: CreateInput[] = [];
  const sessions = new Map<string, OrvletSessionStateSnapshot>();
  const disposable = () => ({ dispose() {} });
  const workspaceEvents = new Emitter<OrvletWorkspaceEvent>();
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo: repo,
    getImportWorkspaceLease: () => lease,
    claudeCodeSessionImportRoots: [corpus.projects],
    orvletAgentService: {
      async createSession(input: CreateInput) {
        created.push(input);
        const snapshot = snapshotFor(input);
        sessions.set(input.sessionId, snapshot);
        return snapshot;
      },
      async resumeSession(input: { sessionId: string }) {
        const snapshot = sessions.get(input.sessionId);
        if (!snapshot) throw new Error(`Session not found: ${input.sessionId}`);
        return snapshot;
      },
      async readSession(input: { sessionId: string }) {
        const snapshot = sessions.get(input.sessionId);
        if (!snapshot) throw new Error(`Session not found: ${input.sessionId}`);
        return snapshot;
      },
      async sendConversationCommandV4(input: {
        envelope: { sessionId: string; commandId: string; payload: { text: string } };
      }) {
        const snapshot = sessions.get(input.envelope.sessionId);
        assert.ok(snapshot, "continue targets the imported session");
        const next = structuredClone(snapshot) as { messages: unknown[] };
        next.messages.push(
          messageFor(
            input.envelope.sessionId,
            next.messages.length,
            "user",
            input.envelope.payload.text,
            9_999,
          ),
        );
        sessions.set(
          input.envelope.sessionId,
          orvletSessionStateSnapshotSchema.parse(next),
        );
        return { status: "accepted", commandId: input.envelope.commandId };
      },
      disposeAll() {},
    } as unknown as Options["orvletAgentService"],
    taskIndexSyncer: new Proxy(
      {},
      {
        get: (_target, name) => {
          if (name === "getWorkspaceEmitter") return () => workspaceEvents;
          return disposable;
        },
      },
    ) as unknown as Options["taskIndexSyncer"],
  });
  try {
    // Discover (read-only) finds both planted files.
    const discovery = await service.discoverClaudeCodeSessions!({ workspacePath: WORKSPACE });
    assert.deepEqual(
      discovery.sessions.map((session) => session.path),
      [corpus.malformed, corpus.good].sort(),
    );
    assert.equal(created.length, 0);

    // Stage: per-file preview — good converts (with a redaction), malformed refuses whole.
    const preview = await service.stageClaudeCodeSessionImport!({
      workspacePath: WORKSPACE,
      paths: [corpus.good, corpus.malformed],
    });
    assert.equal(preview.bundlesReady, 1);
    const goodRow = preview.files.find((file) => file.path === corpus.good)!;
    assert.equal(goodRow.bundleCount, 1);
    assert.equal(goodRow.sourceByteIdentical, true);
    assert.ok((goodRow.redactions ?? 0) > 0, "the token-shaped secret was redacted");
    assert.match(goodRow.title ?? "", /quokka/u);
    const badRow = preview.files.find((file) => file.path === corpus.malformed)!;
    assert.equal(badRow.bundleCount, 0);
    assert.ok(badRow.refusal, "malformed file shows its whole-file refusal");
    assert.equal(created.length, 0, "staging imports nothing");

    // Apply writes through the existing task-bundle import owner.
    const applied = await service.applyClaudeCodeSessionImport!({
      workspacePath: WORKSPACE,
      token: preview.token,
      dedupeKeys: [goodRow.dedupeKey!],
    });
    const taskId = applied.results[0]?.taskId;
    assert.ok(taskId);
    assert.equal(applied.results[0]?.error, undefined);
    assert.equal(created.length, 1);
    assert.equal(created[0]!.importedHistory?.source, "taskBundle");
    assert.equal(created[0]!.persistence, "immediate");
    assert.ok(
      !JSON.stringify(created[0]!.importedHistory).includes(SECRET),
      "the secret never reaches the created session",
    );

    // Re-open via the task service: the imported text is there.
    const reopened = await service.getTaskSnapshot({ taskId, workspacePath: WORKSPACE });
    assert.equal(reopened?.meta.taskId, taskId);
    const contents = (reopened?.messages ?? []).map((message) => message.content).join("\n");
    assert.match(contents, /quokka parser/u);
    assert.match(contents, /quokka is fixed/u);

    // Searchable through the ordinary task-list search.
    const found = await service.listTaskList({
      kind: "active",
      workspaceScopes: [{ workspacePath: WORKSPACE }],
      sortBy: "updated",
      search: "quokka",
      limit: 10,
    } as never);
    assert.ok(
      found.items.some((item) => item.taskId === taskId),
      `search finds the imported task (got ${found.items.map((item) => item.taskId).join(",")})`,
    );

    // Continue appends to the same task — no new session is created.
    await service.sendPrompt({
      taskId,
      traceId: randomUUID() as TraceId,
      content: "Now continue the quokka work.",
    });
    assert.equal(created.length, 1);
    const continued = await service.getTaskSnapshot({ taskId, workspacePath: WORKSPACE });
    const continuedContents = (continued?.messages ?? [])
      .map((message) => message.content)
      .join("\n");
    assert.match(continuedContents, /continue the quokka work/u);
    assert.match(continuedContents, /quokka is fixed/u);

    // A second stage+apply imports zero duplicates.
    const secondPreview = await service.stageClaudeCodeSessionImport!({
      workspacePath: WORKSPACE,
      paths: [corpus.good],
    });
    assert.equal(secondPreview.bundlesReady, 0);
    assert.equal(secondPreview.files[0]?.skipped, true);
    assert.equal(created.length, 1);

    // Seventh slice: the shared ledger. The onboarding Sessions step refuses to make a second
    // task for the session the wizard imported (before any scan of ~/.claude), and a fresh
    // adapter on the same data dir (a Host restart) still skips it in the wizard.
    const viaSessionsStep = await service.importClaudeSessions({ sessionIds: ["sess-quokka"] });
    assert.deepEqual(viaSessionsStep.imported, []);
    assert.deepEqual(
      viaSessionsStep.skipped.map((item) => [item.sessionId, item.reason]),
      [["sess-quokka", "already_imported"]],
    );
    assert.equal(created.length, 1, "the Sessions step created no second task");
    const restarted = createOrvletTaskServiceAdapter({
      taskIndexRepo: repo,
      getImportWorkspaceLease: () => lease,
      claudeCodeSessionImportRoots: [corpus.projects],
      orvletAgentService: { disposeAll() {} } as unknown as Options["orvletAgentService"],
      taskIndexSyncer: new Proxy({}, { get: () => disposable }) as unknown as Options["taskIndexSyncer"],
    });
    try {
      const afterRestart = await restarted.stageClaudeCodeSessionImport!({
        workspacePath: WORKSPACE,
        paths: [corpus.good],
      });
      assert.equal(afterRestart.bundlesReady, 0);
      assert.equal(afterRestart.files[0]?.skippedReason, "Already imported as a task by an earlier import.");
    } finally {
      restarted.disposeAll();
    }

    // Every source is byte-identical after the whole flow (independent hash compare).
    for (const [path, hash] of hashesBefore) assert.equal(await hashFile(path), hash, path);
  } finally {
    service.disposeAll();
    repo.close();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
});

test("apply without staging (unknown token) is refused and creates nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1623-apply-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const lease = {};
  const disposable = () => ({ dispose() {} });
  const workspaceEvents = new Emitter<OrvletWorkspaceEvent>();
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo: repo,
    getImportWorkspaceLease: () => lease,
    claudeCodeSessionImportRoots: [dir],
    orvletAgentService: {
      async createSession() {
        throw new Error("must not be called");
      },
      disposeAll() {},
    } as unknown as Options["orvletAgentService"],
    taskIndexSyncer: new Proxy(
      {},
      { get: (_t, name) => (name === "getWorkspaceEmitter" ? () => workspaceEvents : disposable) },
    ) as unknown as Options["taskIndexSyncer"],
  });
  try {
    await assert.rejects(
      async () =>
        service.applyClaudeCodeSessionImport!({
        workspacePath: WORKSPACE,
        token: randomUUID(),
          dedupeKeys: ["claude-code:nope:0000000000000000"],
        }),
      /preview expired/u,
    );
    // A non-absolute workspace is refused before any discovery reads happen.
    await assert.rejects(
      service.discoverClaudeCodeSessions!({ workspacePath: "relative/path" }),
      /open local project/u,
    );
  } finally {
    service.disposeAll();
    repo.close();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
});
