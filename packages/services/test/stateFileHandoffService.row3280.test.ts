import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createStateFileHandoffService,
  StateFileHandoffPathError,
  StateFileHandoffService,
  type FreshSessionContinuationLaunchRequest,
} from "../src/session/stateFileHandoffService.ts";
import { STATE_FILE_HANDOFF_COMMAND } from "@orvlet/shared/state-file-handoff";

test("StateFileHandoffService writes 0600 editable brief, reads user edits, and launches linked fresh continuation", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-handoff-3280-"));
  const launches: FreshSessionContinuationLaunchRequest[] = [];
  assert.equal(STATE_FILE_HANDOFF_COMMAND, "/handoff-file");
  const service = createStateFileHandoffService({
    launcher: {
      async launchFreshContinuation(request) {
        launches.push(request);
        return { continuationTaskId: "task-fresh-002" };
      },
    },
  });

  try {
    const written = await service.writeBrief({
      draft: {
        sourceTaskId: "task-orig-001",
        workspacePath: workspace,
        createdAt: "2026-11-21T03:00:00.000Z",
        trigger: "slash-command",
        goal: "Ship compact prompt profiles and Markdown state-file handoff.",
        verifiedTestResults: ["systemPromptProfiles.row3280.test.ts: 4/4 passed"],
        editedFiles: ["packages/shared/src/system-prompt-profiles.ts"],
        blockers: ["Pending UI component test"],
        nextStep: "Implement SystemPromptProfileSelector.tsx and run UI tests.",
      },
    });

    const mode = (await stat(written.filePath)).mode & 0o777;
    assert.equal(mode, 0o600);

    // Simulate the user inspecting and editing the Markdown handoff file on disk.
    const raw = await readFile(written.filePath, "utf8");
    const edited = raw
      .replace(
        "- systemPromptProfiles.row3280.test.ts: 4/4 passed",
        "- systemPromptProfiles.row3280.test.ts: 4/4 passed\n- stateFileHandoff.row3280.test.ts: 4/4 passed",
      )
      .replace("Pending UI component test", "None remaining")
      .replace(
        "Implement SystemPromptProfileSelector.tsx and run UI tests.",
        "Run full pnpm typecheck, lint, and architecture check.",
      );
    await writeFile(written.filePath, edited, "utf8");

    const continuation = await service.handoffToFreshSession({
      workspacePath: workspace,
      existingFilePath: written.filePath,
      userNote: "Do not re-run already passing shared tests unless edited.",
    });

    assert.equal(continuation.freshContext, true);
    assert.equal(continuation.launched, true);
    assert.equal(continuation.continuationTaskId, "task-fresh-002");
    assert.equal(launches.length, 1);
    assert.equal(launches[0]!.sourceTaskId, "task-orig-001");
    assert.equal(launches[0]!.handoffFilePath, written.filePath);
    assert.deepEqual(launches[0]!.brief.verifiedTestResults, [
      "systemPromptProfiles.row3280.test.ts: 4/4 passed",
      "stateFileHandoff.row3280.test.ts: 4/4 passed",
    ]);
    assert.equal(
      launches[0]!.brief.nextStep,
      "Run full pnpm typecheck, lint, and architecture check.",
    );
    assert.match(continuation.continuationPrompt, /stateFileHandoff\.row3280\.test\.ts: 4\/4 passed/);
    assert.match(continuation.continuationPrompt, /None remaining/);
    assert.match(continuation.continuationPrompt, /Do not re-run already passing shared tests/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("StateFileHandoffService enforces workspace confinement, symlink rejection, and workspaceIdentity separation", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-handoff-confine-"));
  const outside = await mkdtemp(join(tmpdir(), "orvlet-handoff-outside-"));
  const service = new StateFileHandoffService();

  try {
    await assert.rejects(
      () =>
        service.writeBrief({
          draft: {
            sourceTaskId: "task-escape",
            workspacePath: workspace,
            goal: "Attempt traversal",
            nextStep: "Should fail",
          },
          relativeFilePath: "../escape.md",
        }),
      (error: unknown) => error instanceof StateFileHandoffPathError && error.code === "outside-root",
    );

    await assert.rejects(
      () =>
        service.writeBrief({
          draft: {
            sourceTaskId: "task-ext",
            workspacePath: workspace,
            goal: "Wrong extension",
            nextStep: "Should fail",
          },
          relativeFilePath: ".orvlet/handoffs/not-markdown.txt",
        }),
      (error: unknown) => error instanceof StateFileHandoffPathError && error.code === "invalid-path",
    );

    const linkPath = join(workspace, "escaped-link");
    await symlink(outside, linkPath);
    await assert.rejects(
      () =>
        service.writeBrief({
          draft: {
            sourceTaskId: "task-symlink",
            workspacePath: workspace,
            goal: "Symlink escape",
            nextStep: "Should fail",
          },
          relativeFilePath: "escaped-link/brief.md",
        }),
      (error: unknown) =>
        error instanceof StateFileHandoffPathError && error.code === "symlink-rejected",
    );

    // Remote workspaceIdentity must never be merged with local workspace sharing the same path.
    const remoteWritten = await service.writeBrief({
      draft: {
        sourceTaskId: "task-remote-1",
        workspacePath: workspace,
        workspaceIdentity: `remote:ssh:builder:${workspace}`,
        goal: "Remote workspace work",
        nextStep: "Resume on remote workspace only",
      },
    });
    await assert.rejects(
      () =>
        service.readBrief({
          filePath: remoteWritten.filePath,
          storageRoot: workspace,
          expectedWorkspaceKey: workspace,
        }),
      (error: unknown) => error instanceof StateFileHandoffPathError && error.code === "outside-root",
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("maybeHandoffOnThreshold only writes and launches when opt-in mode is enabled and threshold is met", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-handoff-threshold-"));
  const service = new StateFileHandoffService();

  try {
    const skipped = await service.maybeHandoffOnThreshold({
      enabled: true,
      contextUsagePercent: 60,
      thresholdPercent: 75,
      workspacePath: workspace,
      draft: {
        sourceTaskId: "task-t1",
        workspacePath: workspace,
        goal: "Work in progress",
        nextStep: "Continue",
      },
    });
    assert.equal(skipped.evaluation.shouldTrigger, false);
    assert.equal(skipped.continuation, null);

    const triggered = await service.maybeHandoffOnThreshold({
      enabled: true,
      contextUsagePercent: 81.2,
      thresholdPercent: 75,
      workspacePath: workspace,
      draft: {
        sourceTaskId: "task-t1",
        workspacePath: workspace,
        goal: "Work in progress",
        verifiedTestResults: ["unit tests green"],
        editedFiles: ["src/index.ts"],
        blockers: [],
        nextStep: "Run integration verification",
      },
    });
    assert.equal(triggered.evaluation.shouldTrigger, true);
    assert.ok(triggered.continuation);
    assert.equal(triggered.continuation!.brief.trigger, "context-threshold");
    assert.equal(triggered.continuation!.brief.contextUsagePercent, 81.2);
    assert.match(triggered.continuation!.continuationPrompt, /unit tests green/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
