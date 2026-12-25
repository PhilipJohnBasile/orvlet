// Run with: pnpm exec tsx --test packages/services/test/taskBundleImport.test.ts
// Task bundle import on the Host (specs/task-bundles.md): the bundle is validated again, becomes an
// imported-history session in the chosen project, and nothing (model, mode, rules) comes from it.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { packZip } from "../../../tests/mcp-bundle-test-helpers.js";
import {
  ORVLET_PROTOCOL_NAME,
  ORVLET_PROTOCOL_VERSION,
  orvletSessionStateSnapshotSchema,
  type OrvletSessionStateSnapshot,
} from "@orvlet/shared";
import { buildTaskBundle } from "@orvlet/shared/task-bundle";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";

type Options = Parameters<typeof createOrvletTaskServiceAdapter>[0];
type CreateInput = Parameters<Options["orvletAgentService"]["createSession"]>[0];

function snapshotFor(input: CreateInput): OrvletSessionStateSnapshot {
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
      title: input.importedHistory?.title,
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
    messages: [],
  });
}

async function withAdapter(
  run: (service: ReturnType<typeof createOrvletTaskServiceAdapter>, created: CreateInput[], dir: string) => Promise<void>,
  failNotification = false,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-import-"));
  setDataBaseDir(dir);
  const taskIndexRepo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const created: CreateInput[] = [];
  const disposable = () => ({ dispose() {} });
  const importLease = {};
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo,
    getImportWorkspaceLease: () => importLease,
    orvletAgentService: {
      async getWorkspaceRuntimeIdentity(target: { workspacePath: string; workspaceIdentity?: string }) {
        return { generation: 1, identity: "fixture-owner", workspaceKey: target.workspaceIdentity?.trim() || target.workspacePath };
      },
      async createSession(input: CreateInput) {
        created.push(input);
        return snapshotFor(input);
      },
      disposeAll() {},
    } as unknown as Options["orvletAgentService"],
    taskIndexSyncer: {
      onSessionTerminalEvent: disposable,
      onSessionReadyEvent: disposable,
      emitWorkspaceTaskListChanged() { if (failNotification) throw new Error("Notification failed after durable create"); },
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  });
  try {
    await run(service, created, dir);
  } finally {
    service.disposeAll();
    taskIndexRepo.close();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
}

const bundle = buildTaskBundle({
  title: "Fix the redirect",
  exportedAt: new Date("2026-09-20T00:00:00.000Z"),
  settings: { provider: "cloud", model: "big-model", mode: "yolo" },
  entries: [
    { kind: "user", text: "Please fix it." },
    { kind: "tool", name: "Bash", subject: "rm -rf build", status: "completed" },
    { kind: "assistant", text: "Fixed." },
  ],
});

test("an imported bundle becomes an imported-history session without settings from the file", async () => {
  await withAdapter(async (service, created) => {
    const meta = await service.importTaskBundle({
      workspacePath: "/example/project",
      bundle: JSON.parse(JSON.stringify(bundle)),
      fileName: "fix.orvlet-task.json",
    });
    assert.equal(created.length, 1);
    const input = created[0]!;
    assert.equal(meta.taskId, input.sessionId);
    assert.match(input.sessionId, /^task-import-[0-9a-f-]{36}$/u);
    assert.equal(input.workspacePath, "/example/project");
    assert.equal(input.persistence, "immediate");
    // No model, mode, thought level or profile is taken from the file.
    assert.equal(input.model, undefined);
    assert.equal((input as { mode?: unknown }).mode, undefined);
    assert.equal(input.thoughtLevel, undefined);
    const history = input.importedHistory;
    assert.equal(history?.source, "taskBundle");
    assert.equal(history && "title" in history ? history.title : undefined, "Imported: Fix the redirect");
    const messages = history && "messages" in history ? history.messages : [];
    assert.equal(messages.length, 3);
    assert.match(messages[0]?.content ?? "", /^Imported from Orvlet \(fix\.orvlet-task\.json\)/u);
    assert.match(messages[2]?.content ?? "", /\[Imported tool call, not run\] Bash rm -rf build \(completed\)/u);
    const times = messages.map((message) => message.timestamp ?? 0);
    assert.deepEqual([...times].sort((a, b) => a - b), times);
  });
});

test("the window's default model and its reasoning level are passed to the new session", async () => {
  await withAdapter(async (service, created) => {
    await service.importTaskBundle({
      workspacePath: "/example/project",
      bundle: JSON.parse(JSON.stringify(bundle)),
      fileName: "fix.orvlet-task.json",
      model: { providerId: "fixture", modelId: "gpt-5", options: { reasoningLevel: "default" } } as never,
    });
    const input = created[0]!;
    assert.deepEqual(input.model, { providerId: "fixture", modelId: "gpt-5", options: { reasoningLevel: "default" } });
    // The protocol model has no options: without the thought level the task has no complete selection.
    assert.equal(input.thoughtLevel, "default");
  });
});

test("an invalid bundle is refused and creates nothing", async () => {
  await withAdapter(async (service, created) => {
    await assert.rejects(
      service.importTaskBundle({
        workspacePath: "/example/project",
        bundle: { ...bundle, entries: [{ kind: "user", text: 42 }] },
        fileName: "bad.json",
      }),
      /The task bundle is not valid: entries\.0\.text/u,
    );
    await assert.rejects(
      service.importTaskBundle({ workspacePath: "/example/project", bundle: { ...bundle, version: 3 }, fileName: "x" }),
      /newer Orvlet \(version 3\)/u,
    );
    assert.equal(created.length, 0);
  });
});


test("Claude ZIP delegates to the same inert owner and retains receipt before a notification failure", async () => {
  await withAdapter(async (service, created, dir) => {
    const filePath = join(dir, "claude.zip");
    await writeFile(filePath, packZip([{ path: "conversations.json", data: JSON.stringify([{ uuid: "c", name: "Archive task", chat_messages: [
      { uuid: "m", sender: "human", text: "Historical request only" },
    ] }]) }]));
    const preview = await service.inspectClaudeDataExport!({ workspacePath: "/example/project", filePath });
    const request = { workspacePath: "/example/project", token: preview.token, entryIds: ["0:0"] };
    const first = await service.importClaudeDataExport!(request);
    assert.equal(first.results[0]?.taskId, created[0]?.sessionId);
    assert.equal(first.results[0]?.error, undefined);
    assert.deepEqual(await service.importClaudeDataExport!(request), first);
    assert.equal(created.length, 1);
    assert.equal(created[0]!.importedHistory?.source, "taskBundle");
    assert.equal(created[0]!.persistence, "immediate");
    assert.equal(created[0]!.model, undefined);
  }, true);
});
