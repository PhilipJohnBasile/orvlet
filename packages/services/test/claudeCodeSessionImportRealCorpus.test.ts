// Run with: pnpm exec tsx scripts/conversation-import-real-corpus-row1623.ts
// (or directly with ORVLET_REAL_CORPUS_PROJECTS set to a fixture projects root).
// Row 1623 fourth slice (specs/conversation-import-wizard.md): the same discover -> stage ->
// apply -> open -> continue pipeline as claudeCodeSessionImportApply.test.ts, but over ONE
// real Claude Code session file that the runner copied into an isolated fixture home.
// Privacy: this test asserts and records counts, sizes, hashes and timings only. It never
// reads message text or titles into an assertion, a log line, or the receipt fragment.
// Without ORVLET_REAL_CORPUS_PROJECTS the test skips itself; a skip is not a pass.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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
import { stageClaudeCodeSessionFiles } from "../src/orvlet-agent/claudeCodeSessionDiscovery.js";

const WORKSPACE = "/example/project";
const fixtureProjects = process.env.ORVLET_REAL_CORPUS_PROJECTS;
const receiptPath = process.env.ORVLET_REAL_CORPUS_RECEIPT;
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

const hashFile = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

/** Converter warning sentences are fixed product vocabulary; map them to fixed count keys. */
const NOT_CARRIED_KEYS: Record<string, string> = {
  "Non-message records omitted": "nonMessageRecords",
  "Reasoning blocks omitted": "reasoningBlocks",
  "Tool results omitted; nothing was replayed": "toolResults",
  "Unsupported content blocks omitted": "unsupportedBlocks",
};

function countNotCarried(warnings: readonly string[]) {
  const counts: Record<string, number> = {
    nonMessageRecords: 0,
    reasoningBlocks: 0,
    toolResults: 0,
    unsupportedBlocks: 0,
    otherWarnings: 0,
  };
  let total = 0;
  for (const warning of warnings) {
    const match = /^(?<label>.*): (?<count>\d+)\.$/u.exec(warning);
    const count = match ? Number(match.groups!.count) : 0;
    const key = match ? NOT_CARRIED_KEYS[match.groups!.label!] : undefined;
    counts[key ?? "otherWarnings"]! += key ? count : 1;
    total += key ? count : 1;
  }
  return { counts, total };
}

test(
  "real corpus copy: discover -> stage -> apply -> open -> continue, counts only",
  {
    skip: fixtureProjects
      ? false
      : "ORVLET_REAL_CORPUS_PROJECTS is not set; run scripts/conversation-import-real-corpus-row1623.ts",
  },
  async () => {
    assert.ok(fixtureProjects && isAbsolute(fixtureProjects), "fixture root must be absolute");
    const timingsMs: Record<string, number> = {};
    const phase = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try {
        return await run();
      } finally {
        timingsMs[name] = Math.round(performance.now() - started);
      }
    };
    const storeDir = await mkdtemp(join(tmpdir(), "orvlet-row1623-real-store-"));
    setDataBaseDir(storeDir);
    const repo = new TaskIndexRepo(join(storeDir, "tasks.sqlite"));
    const lease = {};
    const created: CreateInput[] = [];
    const sessions = new Map<string, OrvletSessionStateSnapshot>();
    const disposable = () => ({ dispose() {} });
    const workspaceEvents = new Emitter<OrvletWorkspaceEvent>();
    const service = createOrvletTaskServiceAdapter({
      taskIndexRepo: repo,
      getImportWorkspaceLease: () => lease,
      claudeCodeSessionImportRoots: [fixtureProjects],
      orvletAgentService: {
        async createSession(input: CreateInput) {
          created.push(input);
          const snapshot = snapshotFor(input);
          sessions.set(input.sessionId, snapshot);
          return snapshot;
        },
        async resumeSession(input: { sessionId: string }) {
          const snapshot = sessions.get(input.sessionId);
          if (!snapshot) throw new Error("Session not found");
          return snapshot;
        },
        async readSession(input: { sessionId: string }) {
          const snapshot = sessions.get(input.sessionId);
          if (!snapshot) throw new Error("Session not found");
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
          sessions.set(input.envelope.sessionId, orvletSessionStateSnapshotSchema.parse(next));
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
      // Discover inside the fixture home (stat-only) and pick the smallest copy.
      const discovery = await phase("discover", () =>
        service.discoverClaudeCodeSessions!({ workspacePath: WORKSPACE }),
      );
      assert.ok(discovery.sessions.length >= 1, "fixture home holds at least one copy");
      const chosen = [...discovery.sessions].sort((a, b) => a.sizeBytes - b.sizeBytes)[0]!;
      assert.equal(created.length, 0);
      const copySha256Before = await phase("hashCopyBefore", () => hashFile(chosen.path));

      // Direct staging of the copy yields the bundle whose counts the receipt reports.
      const staged = await phase("stageDirect", () => stageClaudeCodeSessionFiles([chosen.path]));
      assert.equal(staged.plan.toImport.length, 1, "the copied session converts to one bundle");
      assert.equal(staged.files[0]!.sourceByteIdentical, true);
      assert.equal(staged.files[0]!.sha256Before, copySha256Before);
      const bundle = staged.plan.toImport[0]!.bundle;
      const carried = {
        user: bundle.entries.filter((entry) => entry.kind === "user").length,
        assistant: bundle.entries.filter((entry) => entry.kind === "assistant").length,
        tool: bundle.entries.filter((entry) => entry.kind === "tool").length,
        other: bundle.entries.filter(
          (entry) => entry.kind !== "user" && entry.kind !== "assistant" && entry.kind !== "tool",
        ).length,
      };
      const notCarried = countNotCarried(staged.plan.toImport[0]!.warnings);
      assert.equal(created.length, 0, "staging imports nothing");

      // Wizard preview of the same copy must agree on every count.
      const preview = await phase("stagePreview", () =>
        service.stageClaudeCodeSessionImport!({
          workspacePath: WORKSPACE,
          paths: [chosen.path],
        }),
      );
      assert.equal(preview.bundlesReady, 1);
      const row = preview.files[0]!;
      assert.equal(row.bundleCount, 1);
      assert.equal(row.sourceByteIdentical, true);
      assert.equal(row.entries, bundle.entries.length);
      assert.equal(row.redactions, bundle.redaction.count);
      assert.ok(row.dedupeKey, "preview carries a dedupe key for apply");
      assert.equal(created.length, 0, "preview imports nothing");

      // Apply writes through the existing task-bundle import owner.
      const applied = await phase("apply", () =>
        service.applyClaudeCodeSessionImport!({
          workspacePath: WORKSPACE,
          token: preview.token,
          dedupeKeys: [row.dedupeKey!],
        }),
      );
      const taskId = applied.results[0]?.taskId;
      assert.ok(taskId, "apply created a task");
      assert.equal(applied.results[0]?.error, undefined);
      assert.equal(created.length, 1);
      assert.equal(created[0]!.importedHistory?.source, "taskBundle");
      assert.equal(created[0]!.persistence, "immediate");
      const history = created[0]!.importedHistory;
      const importMessages = history && "messages" in history ? history.messages : [];
      const expectedMessages = importMessages.length;
      assert.ok(expectedMessages >= 2, "notice plus at least one imported message");

      // Re-open as a native task: the message count matches the import boundary exactly.
      const reopened = await phase("open", () =>
        service.getTaskSnapshot({ taskId, workspacePath: WORKSPACE }),
      );
      assert.ok(reopened, "imported task re-opens");
      assert.equal(reopened.messages.length, expectedMessages);

      // Listed through the ordinary task list (presence only; no content search term).
      const listed = await phase("list", () =>
        service.listTaskList({
          kind: "active",
          workspaceScopes: [{ workspacePath: WORKSPACE }],
          sortBy: "updated",
          limit: 10,
        } as never),
      );
      assert.ok(
        listed.items.some((item) => item.taskId === taskId),
        "task list contains the imported task",
      );

      // Continue with a synthetic prompt at the fake boundary: same task, one more message.
      await phase("continue", () =>
        service.sendPrompt({
          taskId,
          traceId: randomUUID() as TraceId,
          content: "Continuing the imported session (real-corpus nativeness check).",
        }),
      );
      assert.equal(created.length, 1, "continue creates no new session");
      const continued = await service.getTaskSnapshot({ taskId, workspacePath: WORKSPACE });
      assert.equal(continued?.messages.length, expectedMessages + 1);

      // A second stage of the same copy imports zero duplicates.
      const secondPreview = await phase("stageSecond", () =>
        service.stageClaudeCodeSessionImport!({
          workspacePath: WORKSPACE,
          paths: [chosen.path],
        }),
      );
      assert.equal(secondPreview.bundlesReady, 0);
      assert.equal(secondPreview.files[0]?.skipped, true);
      assert.equal(created.length, 1, "second stage created no task");

      // The copy is byte-identical after the whole flow (independent hash compare).
      const copySha256After = await phase("hashCopyAfter", () => hashFile(chosen.path));
      assert.equal(copySha256After, copySha256Before);

      if (receiptPath) {
        const fragment = {
          fixture: {
            discoveredFiles: discovery.sessions.length,
            missingRoots: discovery.missingRoots.length,
            chosenSizeBytes: chosen.sizeBytes,
            copySha256Before,
            copySha256After,
            copyByteIdentical: copySha256After === copySha256Before,
            stageSha256Before: staged.files[0]!.sha256Before,
            stageSha256After: staged.files[0]!.sha256After,
            stageSourceByteIdentical: staged.files[0]!.sourceByteIdentical,
          },
          staging: {
            bundlesReady: staged.plan.toImport.length,
            entriesTotal: bundle.entries.length,
            carried,
            fileChanges: bundle.fileChanges.length,
            attachmentsCarried: 0,
            redactions: bundle.redaction.count,
            notCarried: notCarried.counts,
            notCarriedTotal: notCarried.total,
            refusals: staged.plan.refused.length,
            skippedKeys: staged.plan.skippedKeys.length,
          },
          preview: {
            bundlesReady: preview.bundlesReady,
            files: preview.files.length,
            refusals: preview.files.filter((file) => file.refusal !== undefined).length,
            skippedFiles: preview.files.filter((file) => file.skipped === true).length,
            sourceByteIdenticalFiles: preview.files.filter((file) => file.sourceByteIdentical)
              .length,
          },
          apply: {
            results: applied.results.length,
            tasksCreated: applied.results.filter((result) => result.taskId !== undefined).length,
            resultsWithError: applied.results.filter((result) => result.error !== undefined).length,
            sessionsCreatedAtBoundary: created.length,
            importMessages: expectedMessages,
            importUserMessages: importMessages.filter((message) => message.role === "user").length,
            importAssistantMessages: importMessages.filter(
              (message) => message.role === "assistant",
            ).length,
          },
          open: {
            messages: reopened.messages.length,
            expectedMessages,
            matchesExpected: reopened.messages.length === expectedMessages,
            listedTasks: listed.items.length,
            importedTaskListed: listed.items.filter((item) => item.taskId === taskId).length,
          },
          continue: {
            sessionsCreatedAtBoundary: created.length,
            messagesAfter: continued?.messages.length ?? 0,
            appended: (continued?.messages.length ?? 0) - expectedMessages,
          },
          secondStage: {
            bundlesReady: secondPreview.bundlesReady,
            skippedFiles: secondPreview.files.filter((file) => file.skipped === true).length,
            tasksCreatedTotal: created.length,
            newTasks: created.length - 1,
          },
          timingsMs,
        };
        await mkdir(dirname(receiptPath), { recursive: true });
        await writeFile(receiptPath, `${JSON.stringify(fragment, null, 2)}\n`);
      }
    } finally {
      service.disposeAll();
      repo.close();
      setDataBaseDir(null);
      await rm(storeDir, { recursive: true, force: true });
    }
  },
);
