// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/external-directory-permission.test.ts
// Files outside the project (specs/tool-approvals.md): inside/outside and links out of the project,
// exempt folders, each tool's paths, Full access, a deny kept, task and project grants, the ask's
// options, the handler's second-line containment, the reviewer and the command sandbox roots.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  CollaborationMode,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService, type PermissionDecisionResult } from "../src/permission/service.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { grepToolEntry } from "../src/tool/handlers/grep.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";
import { generateImageToolEntry } from "../src/tool/handlers/generate-image.ts";
import { resolveBashSandboxEnforcement } from "../src/tool/handlers/bash-command-sandbox.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import {
  EXTERNAL_DIRECTORY_REASON_PREFIX,
  EXTERNAL_DIRECTORY_RULE_ID,
  applyExternalDirectoryPermission,
  resolveExternalDirectoryTargets,
  uncoveredExternalDirectories,
} from "../src/tool/executor/external-directory-permission.ts";

const NO_EXEMPTIONS = { readWrite: [], readOnly: [] };

interface Layout {
  base: string;
  project: string;
  outside: string;
}

async function withLayout(run: (layout: Layout) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-external-dir-")));
  const project = join(base, "project");
  const outside = join(base, "shared");
  try {
    await mkdir(join(project, "src"), { recursive: true });
    await mkdir(join(outside, "lib"), { recursive: true });
    await writeFile(join(project, "src", "a.ts"), "export const a = 1;\n");
    await writeFile(join(outside, "lib", "b.ts"), "export const b = 2;\n");
    await symlink(join(outside, "lib"), join(project, "linked"));
    await run({ base, project, outside });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function deps(layout: Layout, exemptions = NO_EXEMPTIONS) {
  return {
    fileSystemPort: new NodeFileSystemAdapter(),
    getWorkingDirectory: () => layout.project,
    getWorkspaceRoot: () => layout.project,
    getMemoryRoot: () => undefined,
    externalDirectoryExemptions: exemptions,
  };
}

test("paths inside the project never ask; outside paths and links out name their folder", async () => {
  await withLayout(async (layout) => {
    const d = deps(layout);
    assert.equal(await resolveExternalDirectoryTargets(d, "Read", { file_path: "src/a.ts" }), undefined);
    assert.equal(await resolveExternalDirectoryTargets(d, "Read", { file_path: join(layout.project, "src/a.ts") }), undefined);
    assert.deepEqual(await resolveExternalDirectoryTargets(d, "Read", { file_path: "../shared/lib/b.ts" }), {
      access: "read",
      directories: [join(layout.outside, "lib")],
    });
    // A link inside the project that points out of it counts as outside.
    assert.deepEqual(await resolveExternalDirectoryTargets(d, "Edit", { file_path: "linked/b.ts", old_string: "2", new_string: "3" }), {
      access: "write",
      directories: [join(layout.outside, "lib")],
    });
    // A folder argument names the folder itself.
    assert.deepEqual(await resolveExternalDirectoryTargets(d, "Grep", { pattern: "b", path: layout.outside }), {
      access: "read",
      directories: [layout.outside],
    });
    // A patch names each outside folder, including a new file's.
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      "-export const a = 1;",
      "+export const a = 3;",
      `*** Add File: ${join(layout.outside, "new", "c.ts")}`,
      "+x",
      "*** End Patch",
    ].join("\n");
    assert.deepEqual(await resolveExternalDirectoryTargets(d, "ApplyPatch", { patch_text: patch }), {
      access: "write",
      directories: [join(layout.outside, "new")],
    });
    // Tools that are not file tools are not inspected.
    assert.equal(await resolveExternalDirectoryTargets(d, "Bash", { command: `cat ${layout.outside}/lib/b.ts` }), undefined);
    // Exempt folders: temporary for reads and writes, Orvlet's data folder for reads only.
    const exempt = deps(layout, { readWrite: [join(layout.outside, "lib")], readOnly: [layout.outside] });
    assert.equal(await resolveExternalDirectoryTargets(exempt, "Edit", { file_path: join(layout.outside, "lib", "b.ts") }), undefined);
    assert.equal(await resolveExternalDirectoryTargets(exempt, "Read", { file_path: join(layout.outside, "x.md") }), undefined);
    assert.deepEqual(
      (await resolveExternalDirectoryTargets(exempt, "Write", { file_path: join(layout.outside, "x.md"), content: "" }))?.directories,
      [layout.outside],
    );
  });
});

test("a multi-folder project's additional folders are inside the project (specs/multi-folder-projects.md)", async () => {
  await withLayout(async (layout) => {
    const withFolders = {
      ...deps(layout),
      executionPort: {
        resolveProjectFolders: async () => ({ folders: [layout.outside] }),
      } as never,
    };
    const file = join(layout.outside, "lib", "b.ts");
    assert.equal(await resolveExternalDirectoryTargets(withFolders, "Read", { file_path: file }), undefined);
    assert.equal(
      await resolveExternalDirectoryTargets(withFolders, "Edit", { file_path: file, old_string: "2", new_string: "3" }),
      undefined,
    );
    // Without the folder the same path asks as outside the project.
    assert.deepEqual((await resolveExternalDirectoryTargets(deps(layout), "Read", { file_path: file }))?.directories, [
      join(layout.outside, "lib"),
    ]);
  });
});

function decision(overrides: Partial<PermissionDecisionResult>): PermissionDecisionResult {
  return { decision: "allow", allowed: true, escalated: false, mode: "build", ruleId: "mode.build.readOnly", riskLevel: "low", ...overrides };
}

test("allows and asks become the outside ask; a deny and Full access are kept; grants cover folders", () => {
  for (const base of [
    decision({}),
    decision({ ruleId: "mode.edit.fileEdit", mode: "edit" }),
    decision({ decision: "ask", allowed: false, escalated: true, ruleId: "mode.build.sideEffect" }),
  ]) {
    const result = applyExternalDirectoryPermission(base, ["/shared/lib"], { fullAccess: false });
    assert.equal(result.decision, "ask");
    assert.equal(result.ruleId, EXTERNAL_DIRECTORY_RULE_ID);
    assert.equal(result.reason, `${EXTERNAL_DIRECTORY_REASON_PREFIX}/shared/lib`);
    assert.equal(result.alwaysAsk, true);
  }
  const denied = decision({ decision: "deny", allowed: false, ruleId: "rule.project.deny" });
  assert.equal(applyExternalDirectoryPermission(denied, ["/shared"], { fullAccess: false }), denied);
  const full = decision({ mode: "yolo", ruleId: "mode.yolo" });
  assert.equal(applyExternalDirectoryPermission(full, ["/shared"], { fullAccess: true }), full);
  const targets = { access: "read" as const, directories: ["/shared/lib", "/other"] };
  const rules: PermissionRuleset = { version: 1, allow: [{ toolName: "ExternalDirectory", ruleContent: "/shared" }] };
  assert.deepEqual(uncoveredExternalDirectories(targets, rules, []), ["/other"]);
  assert.deepEqual(uncoveredExternalDirectories(targets, null, [{ toolName: "ExternalDirectory", ruleContent: "/other" }]), ["/shared/lib"]);
  assert.deepEqual(uncoveredExternalDirectories(targets, { version: 1, allow: [{ toolName: "Read" }] }, []), ["/shared/lib", "/other"]);
});

test("the approval reviewer never answers the outside ask", () => {
  const result = classifyApprovalReviewerHardLimit({
    toolName: "Read",
    input: { file_path: "/shared/lib/b.ts" },
    riskLevel: "low",
    optionsPolicy: "external-directory",
  });
  assert.equal(result.limited && result.category, "outside_workspace");
});

function executor(layout: Layout, mode: CollaborationMode, answer: () => PermissionBrokerResult) {
  const registry = createToolRegistry();
  for (const entry of [readToolEntry, editToolEntry, grepToolEntry, applyPatchToolEntry, generateImageToolEntry]) {
    registry.register(entry);
  }
  const requests: PermissionBrokerRequest[] = [];
  let rules: PermissionRuleset | null = null;
  const permissionService = new PermissionService();
  const instance = new ToolExecutorImpl({
    registry,
    permissionService,
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return answer();
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => rules,
      saveProjectPermission: async (input: { permission: PermissionRuleset }) => {
        rules = input.permission;
        return rules;
      },
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: layout.project,
    workspaceRoot: layout.project,
    externalDirectoryExemptions: NO_EXEMPTIONS,
    imageGenerationPort: {
      generate: async () => ({ png: new Uint8Array([137, 80, 78, 71]), width: 1, height: 1, seed: 1, steps: 1, model: "fake", seconds: 0 }),
    },
    mode,
  });
  return {
    requests,
    rules: () => rules,
    permissionService,
    run: (name: string, input: unknown) => instance.execute({ id: `call_${requests.length}_${name}`, name, input }),
  };
}

test("Read outside asks even in plan mode and Accept edits; inside reads do not; Full access does not", async () => {
  await withLayout(async (layout) => {
    const outsideFile = join(layout.outside, "lib", "b.ts");
    for (const mode of ["build", "edit", "plan"] as const) {
      const run = executor(layout, mode, () => ({ decision: "deny", reason: "Denied by the user" }));
      assert.equal((await run.run("Read", { file_path: "src/a.ts" })).success, true, mode);
      assert.equal(run.requests.length, 0, mode);
      const denied = await run.run("Read", { file_path: outsideFile });
      assert.equal(denied.success, false, mode);
      assert.equal(run.requests.length, 1, mode);
      const request = run.requests[0]!;
      assert.equal(request.optionsPolicy, "external-directory");
      assert.equal(request.ruleId, EXTERNAL_DIRECTORY_RULE_ID);
      assert.equal(request.reason, `${EXTERNAL_DIRECTORY_REASON_PREFIX}${join(layout.outside, "lib")}`);
      assert.deepEqual(request.suggestedPermissionUpdates, [
        { type: "addRules", behavior: "allow", rules: [{ toolName: "ExternalDirectory", ruleContent: join(layout.outside, "lib") }] },
      ]);
    }
    const full = executor(layout, "yolo", () => ({ decision: "deny", reason: "no" }));
    assert.equal((await full.run("Read", { file_path: outsideFile })).success, true);
    assert.equal(full.requests.length, 0);
  });
});

test("Accept edits no longer edits outside the project silently; a task grant covers later calls", async () => {
  await withLayout(async (layout) => {
    const outsideFile = join(layout.outside, "lib", "b.ts");
    let grant = true;
    const run = executor(layout, "edit", () =>
      grant
        ? {
            decision: "allow",
            reason: "Approved for this folder in this task",
            sessionPermissionUpdates: [
              { type: "addRules", behavior: "allow", rules: [{ toolName: "ExternalDirectory", ruleContent: join(layout.outside, "lib") }] },
            ],
          }
        : { decision: "deny", reason: "no" },
    );
    await run.run("Read", { file_path: outsideFile });
    assert.equal(run.requests.length, 1);
    grant = false;
    // The grant covers the folder for reads and edits in this task; Accept edits then applies.
    const edited = await run.run("Edit", { file_path: outsideFile, old_string: "2", new_string: "3" });
    assert.equal(edited.success, true, JSON.stringify(edited));
    assert.equal(run.requests.length, 1);
    assert.equal(await readFile(outsideFile, "utf8"), "export const b = 3;\n");
    // Another outside folder still asks; nothing was stored as a project rule.
    assert.equal((await run.run("Read", { file_path: join(layout.base, "elsewhere.md") })).success, false);
    assert.equal(run.requests.length, 2);
    assert.equal(run.rules(), null);
  });
});

test("Allow for this project stores an ExternalDirectory rule that later calls use", async () => {
  await withLayout(async (layout) => {
    const outsideFile = join(layout.outside, "lib", "b.ts");
    const run = executor(layout, "build", () => ({
      decision: "allow",
      reason: "Approved for this folder in this project",
      permissionUpdates: [
        { type: "addRules", behavior: "allow", rules: [{ toolName: "ExternalDirectory", ruleContent: join(layout.outside, "lib") }] },
      ],
    }));
    assert.equal((await run.run("Read", { file_path: outsideFile })).success, true);
    assert.deepEqual(run.rules()?.allow, [{ toolName: "ExternalDirectory", ruleContent: join(layout.outside, "lib") }]);
    assert.equal((await run.run("Grep", { pattern: "b", path: join(layout.outside, "lib") })).success, true);
    assert.equal(run.requests.length, 1);
  });
});

test("ApplyPatch outside the project asks and, once allowed, writes there", async () => {
  await withLayout(async (layout) => {
    const target = join(layout.outside, "lib", "b.ts");
    const patch = ["*** Begin Patch", `*** Update File: ${target}`, "@@", "-export const b = 2;", "+export const b = 4;", "*** End Patch"].join("\n");
    const denied = executor(layout, "edit", () => ({ decision: "deny", reason: "no" }));
    assert.equal((await denied.run("ApplyPatch", { patch_text: patch })).success, false);
    assert.equal(denied.requests[0]?.optionsPolicy, "external-directory");
    assert.equal(await readFile(target, "utf8"), "export const b = 2;\n");
    const once = executor(layout, "edit", () => ({ decision: "allow", reason: "Approved once" }));
    const applied = await once.run("ApplyPatch", { patch_text: patch });
    assert.equal(applied.success, true, JSON.stringify(applied));
    assert.equal(await readFile(target, "utf8"), "export const b = 4;\n");
  });
});

// GenerateImage (specs/orvlet-engine-images.md) writes a PNG under Write's permission, so a path
// through a link out of the project is refused instead of writing there.
test("GenerateImage through a link out of the project is refused and writes nothing", async () => {
  await withLayout(async (layout) => {
    assert.deepEqual(
      await resolveExternalDirectoryTargets(deps(layout), "GenerateImage", { prompt: "a cat", path: "linked/cat.png" }),
      { access: "write", directories: [join(layout.outside, "lib")] },
    );
    const denied = executor(layout, "edit", () => ({ decision: "deny", reason: "no" }));
    const result = await denied.run("GenerateImage", { prompt: "a cat", path: "linked/cat.png" });
    assert.equal(result.success, false, JSON.stringify(result));
    // A link out of the project is refused outright, without a prompt (specs/file-tools-symlink-guard.md).
    assert.equal(denied.requests.length, 0);
    await assert.rejects(readFile(join(layout.outside, "lib", "cat.png")));
    // Inside the project, Accept edits still writes without asking.
    const inside = executor(layout, "edit", () => ({ decision: "deny", reason: "no" }));
    const written = await inside.run("GenerateImage", { prompt: "a cat", path: "src/cat.png" });
    assert.equal(written.success, true, JSON.stringify(written));
    assert.equal(inside.requests.length, 0);
  });
});

test("the command sandbox gets the allowed folders in workspace-write only", () => {
  const state = (mode: "workspace-write" | "read-only") =>
    ({
      enforced: true,
      policy: { mode, network: "off", autoApprove: false, extraWritableRoots: ["/extra"] },
    }) as never;
  const context = {
    workspaceRoot: "/repo",
    externalDirectoryAccess: { unrestricted: false, directories: ["/shared/lib"] },
  };
  assert.deepEqual(resolveBashSandboxEnforcement({}, context, state("workspace-write"))?.extraWritableRoots, [
    "/extra",
    "/shared/lib",
  ]);
  assert.deepEqual(resolveBashSandboxEnforcement({}, context, state("read-only"))?.extraWritableRoots, ["/extra"]);
  assert.equal(resolveBashSandboxEnforcement({}, { workspaceRoot: "/repo" }, state("read-only"))?.extraWritableRoots?.length, 1);
});

test("a tool's readPaths declaration asks about exactly the folders it names (row 2579)", async () => {
  await withLayout(async (layout) => {
    const other = join(layout.base, "other");
    await mkdir(other, { recursive: true });
    const registry = {
      get: (name: string) =>
        name === "Survey"
          ? { readPaths: (input: unknown) => (input as { files: string[] }).files }
          : name === "Broken"
            ? { readPaths: () => { throw new Error("bad"); } }
            : undefined,
    };
    const d = { ...deps(layout), registry } as never;
    const a = [join(layout.outside, "lib", "b.ts"), join(layout.outside, "lib", "c.ts"), "src/a.ts"];
    const targetsA = await resolveExternalDirectoryTargets(d, "Survey", { files: a });
    assert.deepEqual(targetsA, { access: "read", directories: [join(layout.outside, "lib")] });
    // Inside-project declared paths never ask; a throwing declaration is ignored.
    assert.equal(await resolveExternalDirectoryTargets(d, "Survey", { files: ["src/a.ts"] }), undefined);
    assert.equal(await resolveExternalDirectoryTargets(d, "Broken", {}), undefined);
    // Approval for set A (granted folder) does not cover unrelated path B, now or in a later call.
    const grant = [{ toolName: "ExternalDirectory", ruleContent: join(layout.outside, "lib") }];
    assert.deepEqual(uncoveredExternalDirectories(targetsA, undefined, grant), []);
    const targetsB = await resolveExternalDirectoryTargets(d, "Survey", { files: [join(other, "x.ts"), ...a] });
    assert.deepEqual(uncoveredExternalDirectories(targetsB, undefined, grant), [other]);
    const later = await resolveExternalDirectoryTargets(d, "Survey", { files: [join(other, "y.ts")] });
    assert.deepEqual(uncoveredExternalDirectories(later, undefined, grant), [other]);
  });
});
