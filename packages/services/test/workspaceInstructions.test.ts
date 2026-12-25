import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS } from "@orvlet/shared";
import { createEnvironmentWorkspaceInstructionContributor } from "../src/environments/environmentWorkspaceInstructions.js";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";
import {
  composeWorkspaceInstructions,
  type WorkspaceInstructionContributor,
} from "../src/workspace-instructions/workspaceInstructions.js";

function recordingLogger() {
  const warnings: Array<{ message: string; data: unknown }> = [];
  return {
    warnings,
    logger: {
      warn: (_trace: unknown, message: string, data?: unknown) => {
        warnings.push({ message, data });
      },
    } as never,
  };
}

function contributor(
  id: string,
  contribute: WorkspaceInstructionContributor["contribute"],
  title = id,
): WorkspaceInstructionContributor {
  return { id, title, contribute };
}

const scope = { sessionId: "s1", workspacePath: "/work/app" };

test("contributors compose in list order under headings; blank output is skipped", async () => {
  const { logger } = recordingLogger();
  const composed = await composeWorkspaceInstructions(
    [
      contributor("slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return "First\r\nline\u0007";
      }, "First source"),
      contributor("empty", async () => "   "),
      contributor("none", async () => null),
      contributor("fast", async () => "Second", "Second source"),
    ],
    scope,
    { logger },
  );
  assert.equal(composed, "## First source\nFirst\nline\n\n## Second source\nSecond");
  assert.equal(await composeWorkspaceInstructions([], scope, { logger }), undefined);
});

test("a failing or hanging contributor is logged without its message and skipped", async () => {
  const { logger, warnings } = recordingLogger();
  const composed = await composeWorkspaceInstructions(
    [
      contributor("broken", async () => {
        throw new TypeError("failed reading /Users/someone/private/file");
      }),
      contributor("sync-throw", (() => {
        throw new Error("boom");
      }) as never),
      contributor("hangs", () => new Promise<string>(() => {})),
      contributor("ok", async () => "Still here", "Kept"),
    ],
    scope,
    { logger, contributorTimeoutMs: 50 },
  );
  assert.equal(composed, "## Kept\nStill here");
  assert.deepEqual(
    warnings.map((warning) => warning.data),
    [
      { contributorId: "broken", errorName: "TypeError" },
      { contributorId: "sync-throw", errorName: "Error" },
      { contributorId: "hangs", errorName: "TimeoutError" },
    ],
  );
  assert.doesNotMatch(JSON.stringify(warnings), /private/);
});

test("the composition is bounded and marks truncation", async () => {
  const { logger } = recordingLogger();
  const composed = await composeWorkspaceInstructions(
    [
      contributor("a", async () => "a".repeat(100), "A"),
      contributor("b", async () => "b".repeat(ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS), "B"),
      contributor("c", async () => "never reached", "C"),
    ],
    scope,
    { logger },
  );
  assert.ok(composed);
  assert.ok(composed.length <= ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS);
  assert.match(composed, /^## A\na{100}\n\n## B\nb+\n\[truncated\]$/u);
  assert.doesNotMatch(composed, /never reached/);
});

test("the environment contributor adds the auto-verify hint only for a local project with a running dev server", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-workspace-instructions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runningUrls = new Map<string, string>();
  const environments = createEnvironmentService({
    records: createMemoryProjectEnvironmentRecordStore(),
    folderTrust: { isAutomationAllowed: async () => true },
    devServers: { findRunningUrl: (key: string) => runningUrls.get(key) ?? null } as never,
  });
  t.after(() => environments.disposeAllAndWait());
  const contributors = [createEnvironmentWorkspaceInstructionContributor(environments)];
  const { logger, warnings } = recordingLogger();
  const localScope = { sessionId: "s1", workspacePath: root };
  const compose = (target: typeof localScope & { workspaceIdentity?: string; remoteSessionId?: string }) =>
    composeWorkspaceInstructions(contributors, target, { logger });

  // Auto-verify turned off, even with a running server.
  runningUrls.set(root, "http://localhost:5173/");
  await environments.setAutoVerify({ workspacePath: root, enabled: false });
  assert.equal(await compose(localScope), undefined);

  // Auto-verify on but no running server.
  await environments.setAutoVerify({ workspacePath: root, enabled: true });
  runningUrls.clear();
  assert.equal(await compose(localScope), undefined);

  // Auto-verify on and a running server URL.
  runningUrls.set(root, "http://localhost:5173/");
  const composed = await compose(localScope);
  assert.match(composed ?? "", /^## Project environment\nA dev server for this project is running at http:\/\/localhost:5173\//u);
  assert.match(composed ?? "", /Browser Use/);

  // The identity rule: a local identity keys the record, so the path-keyed record does not apply.
  assert.equal(await compose({ ...localScope, workspaceIdentity: " local-id " }), undefined);

  // Remote identities and remote sessions contribute nothing, even though the path matches.
  assert.equal(
    await compose({ ...localScope, workspaceIdentity: "remote:ssh:host:/work/app" }),
    undefined,
  );
  assert.equal(await compose({ ...localScope, remoteSessionId: "remote-session" }), undefined);
  assert.deepEqual(warnings, []);
});
