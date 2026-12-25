// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/multi-folder-containment.test.ts
// Multi-folder projects (specs/multi-folder-projects.md): the agent's containment checks accept
// every folder of the project and still refuse paths outside all of them: ApplyPatch (the
// multi-file containment gate), the Bash working-folder policy, the approval reviewer's
// outside-the-workspace hard limit and the environment prompt.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExecutionPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { buildEnvInfoSection } from "../src/context/sections/env-info.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";
import { decideBashCwdPolicy } from "../src/tool/handlers/bash-cwd-policy.ts";
import type { ReadFileStateMap, ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-multi-folder-")));
  const primary = join(base, "app");
  const extra = join(base, "lib");
  const outside = join(base, "other");
  for (const dir of [primary, extra, outside]) await mkdir(dir, { recursive: true });
  await writeFile(join(extra, "lib.txt"), "one\n");
  return { base, primary, extra, outside, cleanup: () => rm(base, { recursive: true, force: true }) };
}

function context(primary: string, folders: string[]): ToolExecutionContext {
  const readFileState: ReadFileStateMap = new Map();
  const executionPort = {
    resolveProjectFolders: async () => ({ folders, ignored: [] }),
  } as unknown as ExecutionPort;
  return {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort,
    readFileState,
    workingDirectory: primary,
    workspaceRoot: primary,
    sessionId: "session" as never,
  };
}

async function applyPatch(text: string, ctx: ToolExecutionContext) {
  return (await applyPatchToolEntry.handler({ patch_text: text }, ctx)) as Record<string, unknown> | ToolHandlerFailure;
}

function failureMessage(value: unknown): string | undefined {
  return typeof value === "object" && value !== null && (value as { result?: unknown }).result === false
    ? String((value as ToolHandlerFailure).message)
    : undefined;
}

test("ApplyPatch changes a file in an additional folder and refuses one outside every folder", async () => {
  const { primary, extra, outside, cleanup } = await fixture();
  try {
    const inside = await applyPatch(patch(`*** Add File: ${join(extra, "added.txt")}`, "+ok"), context(primary, [extra]));
    assert.equal(failureMessage(inside), undefined, JSON.stringify(inside));
    assert.equal(await readFile(join(extra, "added.txt"), "utf8"), "ok\n");

    const refused = await applyPatch(patch(`*** Add File: ${join(outside, "x.txt")}`, "+no"), context(primary, [extra]));
    assert.match(failureMessage(refused) ?? "", /outside the project folders/u);
    await assert.rejects(readFile(join(outside, "x.txt")));

    // Without the folder in the project, the same path is outside the workspace.
    const single = await applyPatch(patch(`*** Add File: ${join(extra, "single.txt")}`, "+no"), context(primary, []));
    assert.match(failureMessage(single) ?? "", /outside the workspace/u);
  } finally {
    await cleanup();
  }
});

test("ApplyPatch refuses a link inside an additional folder that points outside every folder", async () => {
  const { primary, extra, outside, cleanup } = await fixture();
  try {
    await symlink(outside, join(extra, "escape"));
    const output = await applyPatch(patch(`*** Add File: ${join(extra, "escape", "x.txt")}`, "+no"), context(primary, [extra]));
    assert.match(failureMessage(output) ?? "", /it resolves to/u);
    await assert.rejects(readFile(join(outside, "x.txt")));
  } finally {
    await cleanup();
  }
});

test("Bash keeps a cd into an additional folder and resets a cd outside every folder", async () => {
  const { primary, extra, outside, cleanup } = await fixture();
  try {
    const base = { status: "completed" as const, exitCode: 0, workspaceRoot: primary, projectFolders: [extra] };
    // The policy compares /private/var and /var spellings as one; it reports the /var spelling.
    const kept = decideBashCwdPolicy({ ...base, resolvedCwd: join(extra, ".") });
    assert.equal(kept.stderrSuffix, undefined);
    assert.match(kept.nextWorkingDirectory ?? "", /\/lib$/u);
    const reset = decideBashCwdPolicy({ ...base, resolvedCwd: outside });
    assert.match(reset.nextWorkingDirectory ?? "", /\/app$/u);
    assert.match(reset.stderrSuffix ?? "", /Shell cwd was reset/u);
    assert.match(decideBashCwdPolicy({ ...base, projectFolders: [], resolvedCwd: extra }).nextWorkingDirectory ?? "", /\/app$/u);
  } finally {
    await cleanup();
  }
});

test("the approval reviewer treats additional folders as inside the project, nothing else", () => {
  const facts = (path: string, additionalWorkspaceRoots?: string[]) => ({
    toolName: "Write",
    input: { file_path: path, content: "x" },
    riskLevel: "medium",
    workspaceRoot: "/work/app",
    ...(additionalWorkspaceRoots ? { additionalWorkspaceRoots } : {}),
  });
  assert.equal(classifyApprovalReviewerHardLimit(facts("/work/lib/a.ts", ["/work/lib"])).limited, false);
  const outside = classifyApprovalReviewerHardLimit(facts("/work/other/a.ts", ["/work/lib"]));
  assert.equal(outside.limited && outside.category, "outside_workspace");
  const prefix = classifyApprovalReviewerHardLimit(facts("/work/library/a.ts", ["/work/lib"]));
  assert.equal(prefix.limited && prefix.category, "outside_workspace", "a name prefix is not inside");
  const dots = classifyApprovalReviewerHardLimit(facts("/work/lib/../other/a.ts", ["/work/lib"]));
  assert.equal(dots.limited && dots.category, "outside_workspace");
  const single = classifyApprovalReviewerHardLimit(facts("/work/lib/a.ts"));
  assert.equal(single.limited && single.category, "outside_workspace");
});

test("the environment prompt names the additional folders", () => {
  const section = buildEnvInfoSection({
    cwd: "/work/app",
    additionalDirectories: ["/work/lib", "/work/docs"],
    platform: "darwin",
    shell: "zsh",
    osVersion: "darwin",
    nodeVersion: "v24",
  });
  assert.match(section.content, /Primary working directory: \/work\/app/u);
  assert.match(section.content, /Additional project folders:\n {2}- \/work\/lib\n {2}- \/work\/docs/u);
  const single = buildEnvInfoSection({ cwd: "/work/app", platform: "darwin", shell: "zsh", osVersion: "d", nodeVersion: "v" });
  assert.doesNotMatch(single.content, /Additional project folders/u);
});
