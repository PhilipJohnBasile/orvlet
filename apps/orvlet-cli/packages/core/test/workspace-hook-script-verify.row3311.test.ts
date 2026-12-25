// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/workspace-hook-script-verify.row3311.test.ts
// Pre-dispatch script integrity re-verification (specs/hooks.md, row 3311):
// direct entry scripts are hashed into hookDeclarationDigest at discovery and re-hashed
// immediately before spawn in the execution cwd. Mid-session edits or removals block dispatch.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const runExecFile = promisify(execFile);
import {
  HookEventName,
  SessionEventType,
  createWorkspaceHookBundleSnapshot,
  type ExecutionPort,
  type ExecutionResult,
  type HookInput,
  type SessionEvent,
  type WorkspaceHookBundleSnapshot,
} from "@orvlet/contracts";
import {
  buildWorkspaceHookBundleSnapshot,
  identifyWorkspaceHookScriptPath,
  readWorkspaceHookProjectSources,
  readWorkspaceHookScriptState,
  readWorkspaceHookScriptStates,
  resolveWorkspaceHookRuntimeRoot,
  type WorkspaceHookDefinition,
} from "@orvlet/shared/workspace-hook-discovery";
import { createConfiguredHookRunner } from "../src/hooks/configured-runner.ts";
import { createWorkspaceHookRuntimeAdmission } from "../src/hooks/workspace-hook-runtime-admission.ts";
import { WorkspaceHookTrustCoordinator } from "../src/hooks/workspace-hook-trust-coordinator.ts";
import { createWorkspaceHookTrustRecords } from "../src/hooks/workspace-hook-trust-records.ts";
import { InMemoryWorkspaceHookPolicyProvider } from "../src/hooks/workspace-hook-policy.ts";

async function withTempWorkspace(run: (workspace: string) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "orvlet-hook-script-verify-"));
  try {
    await run(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function writeProjectHooks(workspace: string, hooks: WorkspaceHookDefinition[]): Promise<void> {
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(join(workspace, ".orvlet"), { recursive: true });
  await writeFile(
    join(workspace, ".orvlet", "config.json"),
    JSON.stringify({ hooks: { enabled: true, events: { SessionStart: [{ hooks }] } } }),
    "utf8",
  );
}

async function buildSnapshot(
  workspace: string,
  options: { includeScriptStates?: boolean } = {},
): Promise<WorkspaceHookBundleSnapshot> {
  const { sources } = await readWorkspaceHookProjectSources({ workingDirectory: workspace });
  const scriptStates =
    options.includeScriptStates === false
      ? undefined
      : await readWorkspaceHookScriptStates({ workspacePath: workspace, sources });
  const data = buildWorkspaceHookBundleSnapshot({
    workspaceIdentity: workspace,
    workspacePath: workspace,
    sources,
    runtimeRoot: resolveWorkspaceHookRuntimeRoot(sources.map((source) => source.hooks)),
    ...(scriptStates ? { scriptStates } : {}),
  });
  assert.ok(data);
  return createWorkspaceHookBundleSnapshot(data);
}

function sessionStartInput(cwd: string): HookInput {
  return {
    cwd,
    hookEventName: HookEventName.SessionStart,
    mode: "default",
    model: "test-model",
    sessionId: "session-1",
    source: "startup",
    timestamp: "2026-11-24T00:00:00.000Z",
    traceId: "trace-1",
  } as unknown as HookInput;
}

function okExecutionResult(): ExecutionResult {
  return {
    status: "completed",
    exitCode: 0,
    stdout: { text: "", bytes: 0, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false },
    durationMs: 1,
  } as ExecutionResult;
}

test("identifyWorkspaceHookScriptPath matches unambiguous direct scripts and rejects ambiguous commands", () => {
  const cmd = (command: string, shell?: true | string) =>
    identifyWorkspaceHookScriptPath(
      { type: "command", command, ...(shell === undefined ? {} : { shell }) },
      "darwin",
    );
  const proc = (command: string, args?: string[], platform: NodeJS.Platform = "darwin") =>
    identifyWorkspaceHookScriptPath(
      { type: "process", command, ...(args ? { args } : {}) },
      platform,
    );

  const positiveCommands: ReadonlyArray<readonly [string, string]> = [
    ["./scripts/x.sh", "scripts/x.sh"],
    ["scripts/x.sh --log=out.log", "scripts/x.sh"],
    ["bash .orvlet/hook.sh", ".orvlet/hook.sh"],
    ["bash hook.sh", "hook.sh"],
    ["bash\tgood.sh\targ", "good.sh"],
    ["node .orvlet/audit.mjs --log=.orvlet/audit.log", ".orvlet/audit.mjs"],
    ["python3 tools/check.py arg", "tools/check.py"],
    ['"$ORVLET_PROJECT_DIR"/hooks/x.sh', "hooks/x.sh"],
    ['bash "$CLAUDE_PROJECT_DIR"/x.sh', "x.sh"],
  ];
  for (const [value, expected] of positiveCommands) {
    assert.equal(cmd(value), expected, value);
    assert.equal(cmd(value, true), expected, `${value} (shell: true)`);
  }

  const rejectedCommands = [
    "echo hello",
    "x.sh",
    "cd scripts && ./x.sh",
    "./x.sh | tee out.log",
    "./x.sh > out.log",
    "bash -c ./x.sh",
    "node --experimental-strip-types x.ts",
    "python -m tool",
    "npx some-tool",
    "/abs/x.sh",
    "../x.sh",
    "./a/../x.sh",
    "bash good.sh\nnode other.js",
    "bash .orvlet/check.sh\u00a0run",
    "ENV=decoy/ok bash .orvlet/h.sh",
    "node .orvlet/%OS%.js",
    "node sub/x:y.js",
    "${ORVLET_PROJECT_DIR}/x.sh",
    "$ORVLET_PROJECT_DIR/x.sh",
    "bash hook",
    "node inspect payload.js",
  ];
  for (const value of rejectedCommands) {
    assert.equal(cmd(value), undefined, value);
  }
  assert.equal(cmd("./x.sh", "/bin/zsh"), undefined);
  assert.equal(
    identifyWorkspaceHookScriptPath({ type: "command", command: "./x.sh" }, "win32"),
    undefined,
  );

  assert.equal(proc("node", [".orvlet/audit.mjs", "--log=a.log"]), ".orvlet/audit.mjs");
  assert.equal(proc("./scripts/x.sh", ["a b"]), "scripts/x.sh");
  assert.equal(proc("${ORVLET_PROJECT_DIR}/x.sh", []), "x.sh");
  assert.equal(proc("bash", ["${CLAUDE_PROJECT_DIR}/x.sh"]), "x.sh");
  assert.equal(proc("node", ["inspect", "payload.js"]), undefined);
  assert.equal(proc("node", ["../x.js"]), undefined);
  assert.equal(proc("./tools/check", [], "win32"), undefined);
  assert.equal(proc("./tools/check.exe", [], "win32"), "tools/check.exe");
});

test("readWorkspaceHookScriptState distinguishes regular files, missing files, directories, and aborted reads", async () => {
  await withTempWorkspace(async (workspace) => {
    await writeFile(join(workspace, "hook.sh"), "echo one\n", "utf8");
    await mkdir(join(workspace, "dir"));

    const file = await readWorkspaceHookScriptState(workspace, "hook.sh");
    assert.equal(file.kind, "file");
    if (file.kind === "file") {
      assert.match(file.sha256, /^[a-f0-9]{64}$/u);
    }
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "missing.sh"), {
      kind: "missing",
    });
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "hook.sh/child"), {
      kind: "missing",
    });
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "dir"), {
      kind: "unverifiable",
    });

    const aborted = new AbortController();
    aborted.abort();
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "hook.sh", aborted.signal), {
      kind: "unverifiable",
    });
  });
});

test("readWorkspaceHookScriptState closes TOCTOU/link gaps by rejecting symlinks, hardlinks, escaping parent symlinks, and FIFOs", async () => {
  await withTempWorkspace(async (root) => {
    const workspace = join(root, "ws");
    const outside = join(root, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });

    const realScript = join(workspace, "real.sh");
    await writeFile(realScript, "echo safe\n", "utf8");

    // 1. Leaf symlink inside workspace rejected by O_NOFOLLOW.
    const leafLink = join(workspace, "leaf-link.sh");
    await symlink(realScript, leafLink);
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "leaf-link.sh"), {
      kind: "unverifiable",
    });

    // 2. Dangling leaf symlink fails closed as unverifiable (not missing).
    const danglingLink = join(workspace, "dangling.sh");
    await symlink(join(workspace, "nonexistent.sh"), danglingLink);
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "dangling.sh"), {
      kind: "unverifiable",
    });

    // 3. Hardlinked file (nlink > 1) fails closed on both names.
    const hardlinkSrc = join(workspace, "hardlink-src.sh");
    const hardlinkDst = join(workspace, "hardlink-dst.sh");
    await writeFile(hardlinkSrc, "echo hardlink\n", "utf8");
    await link(hardlinkSrc, hardlinkDst);
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "hardlink-src.sh"), {
      kind: "unverifiable",
    });
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "hardlink-dst.sh"), {
      kind: "unverifiable",
    });

    // 4. Symlinked intermediate parent directory escaping cwd fails closed.
    const outsideScript = join(outside, "evil.sh");
    await writeFile(outsideScript, "echo escaped\n", "utf8");
    await symlink(outside, join(workspace, "escape-dir"));
    assert.deepEqual(await readWorkspaceHookScriptState(workspace, "escape-dir/evil.sh"), {
      kind: "unverifiable",
    });

    // 4b. Windows has no O_NOFOLLOW: a directory junction escaping cwd also fails closed, and a
    // regular file reached through no link still verifies.
    if (process.platform === "win32") {
      await symlink(outside, join(workspace, "escape-junction"), "junction");
      assert.deepEqual(await readWorkspaceHookScriptState(workspace, "escape-junction/evil.sh"), {
        kind: "unverifiable",
      });
      assert.equal((await readWorkspaceHookScriptState(workspace, "real.sh")).kind, "file");
    }

    // 5. Named FIFO opens non-blocking via O_NONBLOCK and is rejected as non-regular file without hanging.
    if (process.platform !== "win32") {
      const fifoPath = join(workspace, "hook.fifo");
      await runExecFile("mkfifo", [fifoPath]);
      const fifoState = await Promise.race([
        readWorkspaceHookScriptState(workspace, "hook.fifo"),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("FIFO read blocked")), 1_000),
        ),
      ]);
      assert.deepEqual(fifoState, { kind: "unverifiable" });
    }
  });
});

test("snapshot declaration digest binds direct entry script content and fails closed when unavailable", async () => {
  await withTempWorkspace(async (workspace) => {
    await writeProjectHooks(workspace, [
      { type: "process", command: "bash", args: [".orvlet/hook.sh", "--log=.orvlet/hook.log"] },
    ]);
    await writeFile(join(workspace, ".orvlet", "hook.sh"), "echo one\n", "utf8");
    await writeFile(join(workspace, ".orvlet", "hook.log"), "a\n", "utf8");

    const before = await buildSnapshot(workspace);
    assert.equal(before.hooks[0]?.scriptEntry?.path, ".orvlet/hook.sh");
    assert.equal(before.hooks[0]?.scriptEntry?.state.kind, "file");

    // Editing a non-script argument file does not change the hook declaration digest.
    await writeFile(join(workspace, ".orvlet", "hook.log"), "a\nb\n", "utf8");
    const logEdited = await buildSnapshot(workspace);
    assert.equal(
      logEdited.hooks[0]?.hookDeclarationDigest,
      before.hooks[0]?.hookDeclarationDigest,
    );

    // Editing the referenced entry script changes the declaration digest.
    await writeFile(join(workspace, ".orvlet", "hook.sh"), "echo two\n", "utf8");
    const scriptEdited = await buildSnapshot(workspace);
    assert.notEqual(
      scriptEdited.hooks[0]?.hookDeclarationDigest,
      before.hooks[0]?.hookDeclarationDigest,
    );

    // Omitting scriptStates (synchronous discovery) fails closed as unverifiable and blocked_untrusted.
    const syncSnapshot = await buildSnapshot(workspace, { includeScriptStates: false });
    assert.deepEqual(syncSnapshot.hooks[0]?.scriptEntry, {
      path: ".orvlet/hook.sh",
      state: { kind: "unverifiable" },
    });
    const coordinator = new WorkspaceHookTrustCoordinator({
      coordinatorEpoch: "epoch-sync",
      policyProvider: new InMemoryWorkspaceHookPolicyProvider({
        mode: "user_decides",
        policyRevision: "test:v1",
      }),
    });
    const evaluated = coordinator.evaluateSnapshot({ snapshot: syncSnapshot });
    assert.equal(evaluated.items[0]?.trustState, "blocked_untrusted");
    assert.equal(evaluated.items[0]?.reasonCode, "workspace_hook_script_unavailable");
    assert.equal(evaluated.items[0]?.effectiveRunnable, false);
  });
});

test("verifyScriptEntry and configured runner block mid-session script swaps, deletions, timeouts, and revocations before spawn", async () => {
  await withTempWorkspace(async (workspace) => {
    await writeProjectHooks(workspace, [
      { type: "process", command: "bash", args: [".orvlet/guard.sh"] },
    ]);
    const scriptPath = join(workspace, ".orvlet", "guard.sh");
    await writeFile(scriptPath, "echo trusted\n", "utf8");

    const snapshot = await buildSnapshot(workspace);
    const entry = snapshot.hooks[0]!;
    const coordinator = new WorkspaceHookTrustCoordinator({
      coordinatorEpoch: "epoch-1",
      policyProvider: new InMemoryWorkspaceHookPolicyProvider({
        mode: "user_decides",
        policyRevision: "test:v1",
      }),
    });
    const records = createWorkspaceHookTrustRecords({
      snapshot,
      reviewItemIds: [entry.reviewItemId],
      grantedAt: "2026-11-24T00:00:00.000Z",
    });
    coordinator.replacePersistentTrustRecords(records, { status: "ok" });

    const warnings: Array<{ message: string; meta: Record<string, unknown> | undefined }> = [];
    const logger = {
      debug() {},
      info() {},
      warn(message: string, meta?: Record<string, unknown>) {
        warnings.push({ message, meta });
      },
      error() {},
      child() {
        return this;
      },
    };

    const admission = createWorkspaceHookRuntimeAdmission({
      coordinator,
      enabled: true,
      logger: logger as never,
      ready: Promise.resolve(),
      readScriptState: readWorkspaceHookScriptState,
      snapshot,
    });
    await admission.activate("startup");

    // Without a reader, verifyScriptEntry fails closed.
    const admissionWithoutReader = createWorkspaceHookRuntimeAdmission({
      coordinator,
      enabled: true,
      ready: Promise.resolve(),
      snapshot,
    });
    assert.deepEqual(
      await admissionWithoutReader.verifyScriptEntry({
        reviewItemId: entry.reviewItemId,
        cwd: workspace,
      }),
      { allowed: false, reasonCode: "workspace_hook_script_unavailable" },
    );

    const events: SessionEvent[] = [];
    let spawnCount = 0;
    const executionPort: ExecutionPort = {
      run: async () => {
        spawnCount += 1;
        return okExecutionResult();
      },
    } as unknown as ExecutionPort;

    const runner = createConfiguredHookRunner({
      config: { enabled: true, maxOutputBytes: 32_768, timeoutMs: 2_000, events: {} },
      emitEvent: async (event) => {
        events.push(event);
      },
      executionPort,
      getWorkingDirectory: () => workspace,
      logger: logger as never,
      workspaceHookAdmission: admission,
      workspaceHookSnapshot: snapshot,
    });
    assert.ok(runner);

    // 1. Unmodified trusted script executes normally.
    await runner.run(sessionStartInput(workspace));
    assert.equal(spawnCount, 1);

    // 2. Mid-session script edit blocks dispatch with workspace_hook_declaration_changed and never spawns.
    await writeFile(scriptPath, "echo tampered\n", "utf8");
    events.length = 0;
    await runner.run(sessionStartInput(workspace));
    assert.equal(spawnCount, 1);
    const editBlocked = events.find((event) => event.type === SessionEventType.HookRunBlocked);
    assert.ok(editBlocked);
    assert.equal(
      (editBlocked.payload as Record<string, unknown>).errorCode,
      "workspace_hook_declaration_changed",
    );
    assert.equal(warnings.at(-1)?.meta?.reasonCode, "workspace_hook_declaration_changed");

    // 3. Mid-session script deletion blocks dispatch with workspace_hook_script_unavailable and never spawns.
    await rm(scriptPath);
    events.length = 0;
    await runner.run(sessionStartInput(workspace));
    assert.equal(spawnCount, 1);
    const deleteBlocked = events.find((event) => event.type === SessionEventType.HookRunBlocked);
    assert.ok(deleteBlocked);
    assert.equal(
      (deleteBlocked.payload as Record<string, unknown>).errorCode,
      "workspace_hook_script_unavailable",
    );

    // 3b. Mid-session symlink swap (even pointing to identical bytes) blocks dispatch via O_NOFOLLOW.
    const decoyPath = join(workspace, ".orvlet", "decoy.sh");
    await writeFile(decoyPath, "echo trusted\n", "utf8");
    await symlink(decoyPath, scriptPath);
    events.length = 0;
    await runner.run(sessionStartInput(workspace));
    assert.equal(spawnCount, 1);
    const symlinkBlocked = events.find((event) => event.type === SessionEventType.HookRunBlocked);
    assert.ok(symlinkBlocked);
    assert.equal(
      (symlinkBlocked.payload as Record<string, unknown>).errorCode,
      "workspace_hook_script_unavailable",
    );

    // 3c. Mid-session hardlink creation (nlink === 2) blocks dispatch via fstat nlink check.
    await rm(scriptPath);
    await writeFile(scriptPath, "echo trusted\n", "utf8");
    const extraHardlink = join(workspace, ".orvlet", "guard-link.sh");
    await link(scriptPath, extraHardlink);
    events.length = 0;
    await runner.run(sessionStartInput(workspace));
    assert.equal(spawnCount, 1);
    const hardlinkBlocked = events.find((event) => event.type === SessionEventType.HookRunBlocked);
    assert.ok(hardlinkBlocked);
    assert.equal(
      (hardlinkBlocked.payload as Record<string, unknown>).errorCode,
      "workspace_hook_script_unavailable",
    );
    await rm(extraHardlink);

    // 4. Hung pre-dispatch verification hits the deadline and fails closed without spawning.
    await writeFile(scriptPath, "echo trusted\n", "utf8");
    const hangingAdmission = createWorkspaceHookRuntimeAdmission({
      coordinator,
      enabled: true,
      ready: Promise.resolve(),
      readScriptState: () => new Promise(() => undefined),
      snapshot,
    });
    await hangingAdmission.activate("startup");
    const hangingEvents: SessionEvent[] = [];
    const hangingRunner = createConfiguredHookRunner({
      config: { enabled: true, maxOutputBytes: 32_768, timeoutMs: 60, events: {} },
      emitEvent: async (event) => {
        hangingEvents.push(event);
      },
      executionPort,
      getWorkingDirectory: () => workspace,
      workspaceHookAdmission: hangingAdmission,
      workspaceHookSnapshot: createWorkspaceHookBundleSnapshot({
        ...snapshot,
        hooks: snapshot.hooks.map((item) => ({ ...item, resolvedTimeoutMs: 60 })),
      }),
    });
    assert.ok(hangingRunner);
    await hangingRunner.run(sessionStartInput(workspace));
    assert.equal(spawnCount, 1);
    const timeoutBlocked = hangingEvents.find(
      (event) => event.type === SessionEventType.HookRunBlocked,
    );
    assert.ok(timeoutBlocked);
    assert.equal(
      (timeoutBlocked.payload as Record<string, unknown>).errorCode,
      "workspace_hook_script_unavailable",
    );

    // 5. Revocation happening during async verifyScriptEntry blocks dispatch on post-verify re-check.
    const revokingAdmission = createWorkspaceHookRuntimeAdmission({
      coordinator,
      enabled: true,
      ready: Promise.resolve(),
      readScriptState: async (cwd, path, signal) => {
        const state = await readWorkspaceHookScriptState(cwd, path, signal);
        coordinator.revoke({
          workspaceIdentity: snapshot.workspaceIdentity,
          hookDeclarationDigests: [entry.hookDeclarationDigest],
        });
        return state;
      },
      snapshot,
    });
    await revokingAdmission.activate("startup");
    const revokeEvents: SessionEvent[] = [];
    const revokingRunner = createConfiguredHookRunner({
      config: { enabled: true, maxOutputBytes: 32_768, timeoutMs: 2_000, events: {} },
      emitEvent: async (event) => {
        revokeEvents.push(event);
      },
      executionPort,
      getWorkingDirectory: () => workspace,
      workspaceHookAdmission: revokingAdmission,
      workspaceHookSnapshot: snapshot,
    });
    assert.ok(revokingRunner);
    await revokingRunner.run(sessionStartInput(workspace));
    assert.equal(spawnCount, 1);
    const revokeBlocked = revokeEvents.find(
      (event) => event.type === SessionEventType.HookRunBlocked,
    );
    assert.ok(revokeBlocked);
    assert.equal(
      (revokeBlocked.payload as Record<string, unknown>).errorCode,
      "workspace_hooks_revoked",
    );
  });
});
