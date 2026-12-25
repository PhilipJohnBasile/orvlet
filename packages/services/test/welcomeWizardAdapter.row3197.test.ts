// Run with: pnpm exec tsx --test packages/services/test/welcomeWizardAdapter.row3197.test.ts
// Row 3197 (specs/onboarding.md, "Welcome wizard"): the real Host adapter, not a fake port, runs
// discovery + import from Host-chosen synthetic agent roots through the existing task-bundle
// owner. The created sessions are imported-history tasks with the welcome wizard's 200-message cap.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ORVLET_PROTOCOL_NAME,
  ORVLET_PROTOCOL_VERSION,
  orvletSessionStateSnapshotSchema,
  type OrvletSessionStateSnapshot,
} from "@orvlet/shared";
import { WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION } from "@orvlet/shared/welcome-wizard";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";

type Options = Parameters<typeof createOrvletTaskServiceAdapter>[0];
type CreateInput = Parameters<Options["orvletAgentService"]["createSession"]>[0];

const line = (value: unknown) => JSON.stringify(value);

function claudeSession(sessionId: string, cwd: string, count: number): string {
  return `${[
    line({ type: "session-owner", sessionId }),
    ...Array.from({ length: count }, (_, index) =>
      line({
        type: index % 2 === 0 ? "user" : "assistant",
        sessionId,
        cwd,
        timestamp: new Date(Date.UTC(2026, 10, 6, 12, 0, index)).toISOString(),
        message: { role: index % 2 === 0 ? "user" : "assistant", content: `Message ${index}` },
      }),
    ),
    "",
  ].join("\n")}`;
}

function codexSession(sessionId: string, cwd: string): string {
  return `${[
    line({
      timestamp: "2026-11-05T09:00:00Z",
      type: "session_meta",
      payload: { id: sessionId, cwd, originator: "codex_cli_rs" },
    }),
    line({
      timestamp: "2026-11-05T09:00:01Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Codex hello" }],
      },
    }),
    "",
  ].join("\n")}`;
}

function piSession(sessionId: string, cwd: string): string {
  return `${[
    line({ type: "session", version: 3, id: sessionId, timestamp: "2026-11-05T08:00:00Z", cwd }),
    line({
      type: "message",
      timestamp: "2026-11-05T08:00:01Z",
      message: { role: "user", content: [{ type: "text", text: "Pi hello" }] },
    }),
    "",
  ].join("\n")}`;
}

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

test("the real adapter discovers and imports welcome projects through the task-bundle owner", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-welcome-adapter-"));
  const dir = join(root, "data");
  await mkdir(dir, { recursive: true });
  const project = join(root, "projects", "app");
  await mkdir(project, { recursive: true });
  const claudeRoot = join(root, "claude", "projects");
  await mkdir(join(claudeRoot, "-app"), { recursive: true });
  await writeFile(
    join(claudeRoot, "-app", "claude-app.jsonl"),
    claudeSession("claude-app", project, WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION + 5),
  );
  const codexRoot = join(root, "codex", "sessions");
  await mkdir(codexRoot, { recursive: true });
  await writeFile(join(codexRoot, "rollout-codex-app.jsonl"), codexSession("codex-app", project));
  const piRoot = join(root, "pi", "sessions");
  await mkdir(piRoot, { recursive: true });
  await writeFile(join(piRoot, "pi-app.jsonl"), piSession("pi-app", project));

  setDataBaseDir(dir);
  const taskIndexRepo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const created: CreateInput[] = [];
  const disposable = () => ({ dispose() {} });
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo,
    getImportWorkspaceLease: () => ({}),
    claudeCodeSessionImportRoots: [claudeRoot],
    conversationImportSourceRoots: { codex: [codexRoot], pi: [piRoot] },
    orvletAgentService: {
      async getWorkspaceRuntimeIdentity(target: { workspacePath: string; workspaceIdentity?: string }) {
        return {
          generation: 1,
          identity: "welcome-fixture",
          workspaceKey: target.workspaceIdentity?.trim() || target.workspacePath,
        };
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
      emitWorkspaceTaskListChanged() {},
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  });
  try {
    const discovery = await service.discoverWelcomeProjects!();
    assert.deepEqual(discovery.projects.map((entry) => entry.workspacePath), [project]);
    assert.equal(discovery.projects[0]?.sessionCount, 3);
    assert.deepEqual(
      discovery.projects[0]?.sources.map((source) => source.source).sort(),
      ["claude-code", "codex", "pi"],
    );

    const result = await service.importWelcomeProjects!({ workspacePaths: [project] });
    assert.equal(result.importedCount, 3);
    assert.equal(result.refusedCount, 0);
    assert.equal(created.length, 3, "the real import owner created one task per session");
    const long = created.find((input) => input.importedHistory?.title?.includes("Message 0"));
    assert.ok(long, "the long Claude Code session imported");
    const history = long.importedHistory as { messages: Array<{ content: string }> };
    const importedMessages = history.messages.filter((message) =>
      /^(Message \d+|Codex hello|Pi hello)/u.test(message.content),
    );
    assert.ok(
      importedMessages.length <= WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION,
      "the adapter route keeps the 200-message cap",
    );
  } finally {
    service.disposeAll();
    taskIndexRepo.close();
    setDataBaseDir(null);
    await rm(root, { recursive: true, force: true });
  }
});
