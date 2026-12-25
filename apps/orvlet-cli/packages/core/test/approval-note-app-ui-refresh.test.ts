// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/approval-note-app-ui-refresh.test.ts
// specs/app-ui-refresh-2026-10.md §9: a note typed with an approval reaches the model with the tool
// result, through the real permission flow; a plan approval note reaches the model with the plan.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  PermissionBrokerRequest,
  PermissionBrokerResult,
  SessionEvent,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { approvalNoteOf } from "../src/tool/executor/permission-flow.ts";

async function withProject(run: (project: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-approval-note-")));
  try {
    await run(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function executor(project: string, answer: PermissionBrokerResult) {
  const tools = createToolRegistry();
  tools.register(writeToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const events: SessionEvent[] = [];
  const instance = new ToolExecutorImpl({
    registry: tools,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return answer;
      },
    },
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: project,
    workspaceRoot: project,
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode: "build",
  });
  return { requests, events, run: (id: string, input: unknown) => instance.execute({ id, name: "Write", input } as never) };
}

test("a note typed with an approval is shown to the model with the tool result", async () => {
  await withProject(async (project) => {
    const file = join(project, "notes.txt");
    const run = executor(project, { decision: "allow", reason: "Approved once", approvalNote: "  only touch notes.txt  " });
    const result = await run.run("call_note", { file_path: file, content: "hello\n" });
    assert.equal(result.success, true);
    assert.equal(run.requests.length, 1);
    assert.equal(await readFile(file, "utf8"), "hello\n");
    assert.match(String(result.modelContent), /The user approved this tool call and added a note: only touch notes\.txt/u);
  });
});

test("an approval without a note adds nothing, and a refusal never carries a note", async () => {
  await withProject(async (project) => {
    const plain = executor(project, { decision: "allow", reason: "Approved once" });
    const result = await plain.run("call_plain", { file_path: join(project, "a.txt"), content: "x\n" });
    assert.equal(result.success, true);
    assert.doesNotMatch(String(result.modelContent), /added a note/u);

    const denied = executor(project, { decision: "deny", reason: "No", approvalNote: "ignored" });
    const refused = await denied.run("call_deny", { file_path: join(project, "b.txt"), content: "x\n" });
    assert.equal(refused.success, false);
    assert.doesNotMatch(JSON.stringify(refused), /added a note/u);
  });
});

test("the note is bounded and only allow decisions have one", () => {
  assert.equal(approvalNoteOf({ decision: "allow", approvalNote: "  a  " }), "a");
  assert.equal(approvalNoteOf({ decision: "allow", approvalNote: "   " }), undefined);
  assert.equal(approvalNoteOf({ decision: "allow" }), undefined);
  assert.equal(approvalNoteOf({ decision: "deny", approvalNote: "a" }), undefined);
  assert.equal(approvalNoteOf({ decision: "allow", approvalNote: "x".repeat(900) })?.length, 500);
});

import { exitPlanModeToolEntry } from "../src/tool/handlers/plan-mode.ts";

test("an approved plan shows the user's note to the model, and only the broker can set it", async () => {
  const output = {
    plan: "1. Update the parser",
    approved: true,
    previousMode: "plan",
    mode: "build",
    approvalNote: "keep the API stable",
  };
  assert.match(
    String(exitPlanModeToolEntry.formatModelContent?.(output)),
    /The user approved with this note: keep the API stable/u,
  );
  assert.doesNotMatch(
    String(exitPlanModeToolEntry.formatModelContent?.({ ...output, approvalNote: undefined })),
    /with this note/u,
  );
  const handled = (await exitPlanModeToolEntry.handler(
    { plan: "1. Update the parser", approvalNote: "  keep the API stable  " },
    {
      toolCallId: "call_1",
      sessionId: "session",
      abortSignal: new AbortController().signal,
      sessionModePort: {
        getMode: () => "plan",
        isPlanEnabled: () => true,
        getPrePlanMode: () => "build",
        enterPlanMode: async () => ({ mode: "plan", previousMode: "build" }),
        exitPlanMode: async () => ({ mode: "build", previousMode: "plan" }),
      },
      sessionStore: { updateTodos: async () => {} },
    } as never,
  )) as { approvalNote?: string };
  assert.equal(handled.approvalNote, "keep the API stable");
});
