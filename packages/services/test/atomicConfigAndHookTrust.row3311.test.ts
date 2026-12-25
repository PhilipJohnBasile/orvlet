// Run with: pnpm exec tsx --test packages/services/test/atomicConfigAndHookTrust.row3311.test.ts
// Fail-closed atomic JSON config writes and managed worktree hook trust inheritance (specs/hooks.md, row 3311).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  resolveManagedWorktreeRoot,
  resolveManagedWorktreeSourcePath,
  resolveWorkspaceHookTrustIdentity,
  type WorkspaceHookTrustIdentityFs,
} from "@orvlet/shared/managed-worktree";
import {
  JsonObjectFileUnreadableError,
  readJsonObjectFileForUpdate,
  updateJsonObjectFile,
} from "../src/fs/atomicFileUtils.js";
import { createHooksService } from "../src/hooks/hooksService.js";
import { createSkillsService } from "../src/skills/skillsService.js";

const runExecFile = promisify(execFile);

const nodeTrustFs: WorkspaceHookTrustIdentityFs = {
  readFile: (path) => readFile(path, "utf8"),
  realpath: (path) => realpath(path),
  stat: async (path) => {
    const info = await stat(path).catch(() => null);
    return info ? { isFile: info.isFile(), isDirectory: info.isDirectory() } : null;
  },
};

async function withTempDir(prefix: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withIsolatedHome<T>(homeDir: string, run: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  process.env.HOME = homeDir;
  try {
    return await run();
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
  }
}

async function initGitRepo(dir: string): Promise<void> {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Orvlet Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Orvlet Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  await runExecFile("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  await runExecFile("git", ["config", "commit.gpgsign", "false"], { cwd: dir, env });
  await writeFile(join(dir, "README.md"), "hello\n", "utf8");
  await runExecFile("git", ["add", "."], { cwd: dir, env });
  await runExecFile("git", ["commit", "-q", "-m", "initial"], { cwd: dir, env });
}

test("readJsonObjectFileForUpdate and updateJsonObjectFile fail closed on corrupt/non-object/unreadable files and write atomically", async () => {
  await withTempDir("orvlet-atomic-json-", async (dir) => {
    const missing = join(dir, "nested", "config.json");
    assert.deepEqual(await readJsonObjectFileForUpdate(missing), {});

    await updateJsonObjectFile(missing, (current) => ({ ...current, mcp: { servers: { a: {} } } }));
    assert.deepEqual(JSON.parse(await readFile(missing, "utf8")), { mcp: { servers: { a: {} } } });
    const info = await stat(missing);
    assert.equal(info.nlink, 1);
    const siblings = await readdir(join(dir, "nested"));
    assert.deepEqual(siblings, ["config.json"]);

    // Corrupt JSON fails closed, preserves raw bytes, and writes a 0600 .corrupt.<ts>.bak safety copy.
    const corruptRaw = "{ invalid json";
    await writeFile(missing, corruptRaw, "utf8");
    let corruptError: unknown;
    await assert.rejects(
      () => updateJsonObjectFile(missing, () => ({ wiped: true })),
      (error: unknown) => {
        corruptError = error;
        return error instanceof JsonObjectFileUnreadableError && error.filePath === missing;
      },
    );
    assert.equal(await readFile(missing, "utf8"), corruptRaw);
    assert.ok(corruptError instanceof JsonObjectFileUnreadableError);
    assert.ok(corruptError.backupPath);
    assert.match(corruptError.backupPath, /\.corrupt\.\d+(?:-[0-9a-f]+)?\.bak$/u);
    assert.equal(await readFile(corruptError.backupPath, "utf8"), corruptRaw);
    if (process.platform !== "win32") {
      const backupStat = await stat(corruptError.backupPath);
      assert.equal(backupStat.mode & 0o777, 0o600);
    }

    // Non-object JSON roots fail closed without overwriting and preserve a safety backup.
    for (const nonObject of ["[]", "null", '"text"', "42"]) {
      await writeFile(missing, nonObject, "utf8");
      let nonObjError: unknown;
      await assert.rejects(
        () => readJsonObjectFileForUpdate(missing),
        (error: unknown) => {
          nonObjError = error;
          return error instanceof JsonObjectFileUnreadableError;
        },
      );
      assert.equal(await readFile(missing, "utf8"), nonObject);
      assert.ok(nonObjError instanceof JsonObjectFileUnreadableError && nonObjError.backupPath);
      assert.equal(await readFile(nonObjError.backupPath, "utf8"), nonObject);
    }

    // Non-ENOENT read failure (directory path -> EISDIR) fails closed with no backup created.
    const asDir = join(dir, "is-a-directory");
    await mkdir(asDir);
    await assert.rejects(
      () => readJsonObjectFileForUpdate(asDir),
      (error: unknown) =>
        error instanceof JsonObjectFileUnreadableError &&
        error.filePath === asDir &&
        error.backupPath === undefined,
    );

    // Concurrent updates on the same normalized path serialize through the per-path queue (zero lost keys).
    const concurrentPath = join(dir, "concurrent", "config.json");
    const concurrentAltPath = join(dir, "concurrent", ".", "config.json");
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        updateJsonObjectFile(index % 2 === 0 ? concurrentPath : concurrentAltPath, (current) => ({
          ...current,
          [`key_${index}`]: index,
        })),
      ),
    );
    const merged = JSON.parse(await readFile(concurrentPath, "utf8")) as Record<string, unknown>;
    for (let index = 0; index < 12; index += 1) {
      assert.equal(merged[`key_${index}`], index);
    }
  });
});

test("hooksService.saveHooks preserves unrelated settings and fails closed on corrupt config.json", async () => {
  await withTempDir("orvlet-hooks-atomic-", async (root) => {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await mkdir(join(workspace, ".orvlet"), { recursive: true });

    const userConfigPath = join(home, ".orvlet", "cli", "config.json");
    const projectConfigPath = join(workspace, ".orvlet", "config.json");
    await writeFile(
      userConfigPath,
      JSON.stringify({ mcp: { servers: { audit: { command: "echo" } } }, plugins: { enabled: true } }),
      "utf8",
    );
    await writeFile(projectConfigPath, JSON.stringify({ model: { default: "local" } }), "utf8");

    await withIsolatedHome(home, async () => {
      const service = createHooksService({ dataBaseDir: home });
      await service.saveHooks({
        workspacePath: workspace,
        hooks: [
          {
            id: "u1",
            event: "SessionStart",
            type: "command",
            command: "echo user",
            enabled: true,
            editable: true,
            location: { source: "orvlet", scope: "user", directoryPath: join(home, ".orvlet", "cli") },
          },
          {
            id: "p1",
            event: "PreToolUse",
            type: "command",
            command: "echo project",
            enabled: true,
            editable: true,
            location: {
              source: "orvlet",
              scope: "project",
              directoryPath: join(workspace, ".orvlet"),
              projectPath: workspace,
            },
          },
        ],
      });

      const savedUser = JSON.parse(await readFile(userConfigPath, "utf8")) as Record<string, unknown>;
      assert.deepEqual(savedUser.mcp, { servers: { audit: { command: "echo" } } });
      assert.deepEqual(savedUser.plugins, { enabled: true });
      assert.ok(savedUser.hooks);

      const savedProject = JSON.parse(await readFile(projectConfigPath, "utf8")) as Record<string, unknown>;
      assert.deepEqual(savedProject.model, { default: "local" });
      assert.ok(savedProject.hooks);

      // Corrupt user config must NOT be wiped by saveHooks.
      const broken = "{ broken user config";
      await writeFile(userConfigPath, broken, "utf8");
      await assert.rejects(
        () => service.saveHooks({ workspacePath: workspace, hooks: [] }),
        (error: unknown) => error instanceof JsonObjectFileUnreadableError,
      );
      assert.equal(await readFile(userConfigPath, "utf8"), broken);
    });
  });
});

test("skillsService.setEnabled preserves unrelated settings and fails closed when config.json is corrupt", async () => {
  await withTempDir("orvlet-skills-atomic-", async (root) => {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    const skillDir = join(workspace, ".orvlet", "skills", "demo-skill");
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill\n---\nBody\n",
      "utf8",
    );

    const cliConfigPath = join(home, ".orvlet", "cli", "config.json");
    await writeFile(
      cliConfigPath,
      JSON.stringify({
        mcp: { servers: { keepMe: { command: "true" } } },
        hooks: { enabled: true },
        skills: { includeBundled: false },
      }),
      "utf8",
    );

    await withIsolatedHome(home, async () => {
      const skillsService = createSkillsService({ isDesktopRuntime: true });
      const listed = await skillsService.list({ workspacePath: workspace });
      const demo = listed.skills.find((item) => item.name === "demo-skill");
      assert.ok(demo);

      await skillsService.setEnabled({
        workspacePath: workspace,
        skillId: demo.id,
        enabled: false,
      });
      const updated = JSON.parse(await readFile(cliConfigPath, "utf8")) as {
        mcp?: unknown;
        hooks?: unknown;
        skills?: Record<string, unknown>;
      };
      assert.deepEqual(updated.mcp, { servers: { keepMe: { command: "true" } } });
      assert.deepEqual(updated.hooks, { enabled: true });
      assert.equal(updated.skills?.includeBundled, false);
      assert.deepEqual(updated.skills?.[demo.path.replaceAll("\\", "/")], { enable: false });

      // Concurrent hooksService.saveHooks + skillsService.setEnabled on shared ~/.orvlet/cli/config.json serialize cleanly.
      const secondSkillDir = join(workspace, ".orvlet", "skills", "second-skill");
      await mkdir(secondSkillDir, { recursive: true });
      await writeFile(
        join(secondSkillDir, "SKILL.md"),
        "---\nname: second-skill\ndescription: Second skill\n---\nBody\n",
        "utf8",
      );
      const listedAgain = await skillsService.list({ workspacePath: workspace });
      const second = listedAgain.skills.find((item) => item.name === "second-skill");
      assert.ok(second);

      const hooksService = createHooksService({ dataBaseDir: home });
      await Promise.all([
        hooksService.saveHooks({
          workspacePath: workspace,
          hooks: [
            {
              id: "concurrent-hook",
              event: "SessionStart",
              type: "command",
              command: "echo concurrent",
              enabled: true,
              editable: true,
              location: { source: "orvlet", scope: "user", directoryPath: join(home, ".orvlet", "cli") },
            },
          ],
        }),
        skillsService.setEnabled({
          workspacePath: workspace,
          skillId: demo.id,
          enabled: true,
        }),
        skillsService.setEnabled({
          workspacePath: workspace,
          skillId: second.id,
          enabled: false,
        }),
      ]);
      const afterConcurrent = JSON.parse(await readFile(cliConfigPath, "utf8")) as {
        mcp?: unknown;
        hooks?: { events?: { SessionStart?: unknown[] } };
        skills?: Record<string, unknown>;
      };
      assert.deepEqual(afterConcurrent.mcp, { servers: { keepMe: { command: "true" } } });
      assert.ok((afterConcurrent.hooks?.events?.SessionStart?.length ?? 0) === 1);
      assert.equal(afterConcurrent.skills?.includeBundled, false);
      assert.equal(afterConcurrent.skills?.[demo.path.replaceAll("\\", "/")], undefined);
      assert.deepEqual(afterConcurrent.skills?.[second.path.replaceAll("\\", "/")], { enable: false });

      // Corrupt CLI config must fail closed, preserve a backup, and leave original intact on disk.
      const corrupt = "{ not valid json";
      await writeFile(cliConfigPath, corrupt, "utf8");
      await assert.rejects(
        () =>
          skillsService.setEnabled({
            workspacePath: workspace,
            skillId: demo.id,
            enabled: false,
          }),
        (error: unknown) => error instanceof JsonObjectFileUnreadableError && Boolean(error.backupPath),
      );
      assert.equal(await readFile(cliConfigPath, "utf8"), corrupt);
    });
  });
});

test("managed worktree trust identity verifies bidirectional .git/commondir links and isolates remote identities", async () => {
  await withTempDir("orvlet-worktree-trust-", async (root) => {
    const dataBaseDir = join(root, "data");
    const sourceRepo = join(root, "source-repo");
    await mkdir(sourceRepo, { recursive: true });
    await initGitRepo(sourceRepo);

    const commonDir = await realpath(join(sourceRepo, ".git"));
    const repoHash = createHash("sha256").update(commonDir).digest("hex").slice(0, 16);
    const managedWorktreeRoot = join(resolveManagedWorktreeRoot(dataBaseDir), repoHash, "task-1");
    await mkdir(join(resolveManagedWorktreeRoot(dataBaseDir), repoHash), { recursive: true });
    await runExecFile("git", ["worktree", "add", "-b", "orvlet/task-1", "--", managedWorktreeRoot, "HEAD"], {
      cwd: sourceRepo,
    });

    // 1. Valid managed worktree root and nested subdirectory map back to source repo.
    const nested = join(managedWorktreeRoot, "packages", "sub");
    await mkdir(nested, { recursive: true });
    assert.equal(
      await resolveManagedWorktreeSourcePath(managedWorktreeRoot, dataBaseDir, nodeTrustFs),
      sourceRepo,
    );
    assert.equal(
      await resolveManagedWorktreeSourcePath(nested, dataBaseDir, nodeTrustFs),
      join(sourceRepo, "packages", "sub"),
    );
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        { workspacePath: managedWorktreeRoot, dataBaseDir },
        nodeTrustFs,
      ),
      sourceRepo,
    );

    // 2. Spoofed managed directory pointing at source repo's admin dir without a matching backlink fails closed.
    const spoofedWorktree = join(resolveManagedWorktreeRoot(dataBaseDir), repoHash, "spoofed-task");
    await mkdir(spoofedWorktree, { recursive: true });
    await writeFile(
      join(spoofedWorktree, ".git"),
      `gitdir: ${join(commonDir, "worktrees", "task-1")}\n`,
      "utf8",
    );
    assert.equal(
      await resolveManagedWorktreeSourcePath(spoofedWorktree, dataBaseDir, nodeTrustFs),
      null,
    );
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        { workspacePath: spoofedWorktree, dataBaseDir },
        nodeTrustFs,
      ),
      spoofedWorktree,
    );

    // 2b. Spoofed managed directory whose `.git` is a symlink to a real managed worktree's `.git` file fails closed.
    const symlinkSpoofedWorktree = join(
      resolveManagedWorktreeRoot(dataBaseDir),
      repoHash,
      "symlink-spoofed",
    );
    await mkdir(symlinkSpoofedWorktree, { recursive: true });
    await symlink(join(managedWorktreeRoot, ".git"), join(symlinkSpoofedWorktree, ".git"));
    assert.equal(
      await resolveManagedWorktreeSourcePath(symlinkSpoofedWorktree, dataBaseDir, nodeTrustFs),
      null,
    );
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        { workspacePath: symlinkSpoofedWorktree, dataBaseDir },
        nodeTrustFs,
      ),
      symlinkSpoofedWorktree,
    );

    // 2c. Distinct non-remote workspaceIdentity differing from workspacePath never merges into local trust.
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        {
          workspacePath: managedWorktreeRoot,
          workspaceIdentity: "isolated:workspace:42",
          dataBaseDir,
        },
        nodeTrustFs,
      ),
      "isolated:workspace:42",
    );

    // 3. External unmanaged git worktree outside `.orvlet/worktrees` does NOT inherit trust.
    const externalWorktree = join(root, "external-worktree");
    await runExecFile("git", ["worktree", "add", "-b", "external-wt", "--", externalWorktree, "HEAD"], {
      cwd: sourceRepo,
    });
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        { workspacePath: externalWorktree, dataBaseDir },
        nodeTrustFs,
      ),
      externalWorktree,
    );

    // 4. Remote workspace identities NEVER resolve local `.git` and stay scoped to remote host + execution path.
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        {
          workspacePath: managedWorktreeRoot,
          workspaceIdentity: `remote:ssh:devbox.example:22:alice:${managedWorktreeRoot}`,
          dataBaseDir,
        },
        nodeTrustFs,
      ),
      `remote:ssh:devbox.example:22:alice:${managedWorktreeRoot}`,
    );
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        {
          workspacePath: "/untrusted/dir",
          workspaceIdentity: "remote:ssh:devbox.example:22:alice:/trusted/dir",
          dataBaseDir,
        },
        nodeTrustFs,
      ),
      "remote:ssh:devbox.example:22:alice:/untrusted/dir",
    );
    assert.equal(
      await resolveWorkspaceHookTrustIdentity(
        {
          workspacePath: managedWorktreeRoot,
          workspaceIdentity: "remote:opaque-unparsed",
          dataBaseDir,
        },
        nodeTrustFs,
      ),
      "remote:opaque-unparsed",
    );

    // 5. End-to-end hooksService.loadHooks: managed worktree inherits source repo trust and binds script digests.
    await mkdir(join(sourceRepo, ".orvlet"), { recursive: true });
    await writeFile(join(sourceRepo, ".orvlet", "check.sh"), "echo ok\n", "utf8");
    await writeFile(
      join(sourceRepo, ".orvlet", "config.json"),
      JSON.stringify({
        hooks: {
          enabled: true,
          events: {
            SessionStart: [
              {
                hooks: [
                  { type: "process", command: "bash", args: [".orvlet/check.sh"] },
                  { type: "process", command: "bash", args: [".orvlet/missing.sh"] },
                ],
              },
            ],
          },
        },
      }),
      "utf8",
    );
    await mkdir(join(managedWorktreeRoot, ".orvlet"), { recursive: true });
    await writeFile(join(managedWorktreeRoot, ".orvlet", "check.sh"), "echo ok\n", "utf8");
    await writeFile(
      join(managedWorktreeRoot, ".orvlet", "config.json"),
      await readFile(join(sourceRepo, ".orvlet", "config.json"), "utf8"),
      "utf8",
    );

    await withIsolatedHome(dataBaseDir, async () => {
      const hooksService = createHooksService({ dataBaseDir });
      const initial = await hooksService.loadHooks({ workspacePath: sourceRepo });
      const checkHook = initial.workspaceHookSnapshot?.hooks[0];
      const missingHook = initial.workspaceHookSnapshot?.hooks[1];
      assert.equal(checkHook?.scriptEntry?.state.kind, "file");
      assert.equal(missingHook?.scriptEntry?.state.kind, "missing");

      // Missing script reports blocked_untrusted + scriptUnavailable.
      const missingUiHook = initial.hooks.find((item) => item.id === missingHook?.reviewItemId);
      assert.equal(missingUiHook?.workspaceHook?.trustState, "blocked_untrusted");
      assert.equal(missingUiHook?.workspaceHook?.scriptUnavailable, true);

      // Persist trust for the source repo's verified hook digest.
      await mkdir(join(dataBaseDir, ".orvlet", "security"), { recursive: true });
      await writeFile(
        join(dataBaseDir, ".orvlet", "security", "workspace-hook-trust-v1.json"),
        JSON.stringify({
          schemaVersion: 1,
          records: [
            {
              workspaceIdentity: sourceRepo,
              hookDeclarationDigest: checkHook!.hookDeclarationDigest,
              digestAlgorithm: "sha256",
              decision: "trusted",
              grantedAt: "2026-11-24T00:00:00.000Z",
              bundleDigestAtGrant: initial.workspaceHookSnapshot!.bundleDigest,
              eventAtGrant: "SessionStart",
              displayCommandAtGrant: "bash .orvlet/check.sh",
              sourcePathAtGrant: ".orvlet/config.json",
              sourceDiscoveryOrderAtGrant: 0,
              matcherAtGrant: null,
              matcherIndexAtGrant: 0,
              hookIndexAtGrant: 0,
            },
          ],
        }),
        "utf8",
      );

      // Managed worktree inherits persistent trust from sourceRepo while keeping its own external workspaceIdentity.
      const loadLinked = async () => {
        const result = await hooksService.loadHooks({ workspacePath: managedWorktreeRoot });
        return result.hooks.find(item => item.id === checkHook!.reviewItemId)?.workspaceHook?.trustState;
      };
      assert.equal(await loadLinked(), "pending_trust", "missing folder decisions never grant inheritance");
      await mkdir(join(dataBaseDir, ".orvlet/cli"), { recursive: true });
      const file = join(dataBaseDir, ".orvlet/cli/folder-trust.json");
      const approved = { decision: "trusted", source: "settings", decidedAt: 1 };
      const folders = { [sourceRepo]: approved, [managedWorktreeRoot]: approved };
      await writeFile(file, JSON.stringify({ version: 1, folders }));
      const fromWorktree = await hooksService.loadHooks({ workspacePath: managedWorktreeRoot });
      const inheritedHook = fromWorktree.hooks.find((item) => item.id === checkHook!.reviewItemId);
      assert.equal(inheritedHook?.workspaceHook?.trustState, "trusted_persistent");
      assert.equal(inheritedHook?.workspaceHook?.workspaceIdentity, managedWorktreeRoot);

      // Remote workspace sharing the same path string NEVER inherits local trust.
      const fromRemote = await hooksService.loadHooks({
        workspacePath: managedWorktreeRoot,
        workspaceIdentity: `remote:ssh:devbox.example:22:alice:${managedWorktreeRoot}`,
      });
      const remoteHook = fromRemote.hooks.find((item) => item.id === checkHook!.reviewItemId);
      assert.equal(remoteHook?.workspaceHook?.trustState, "pending_trust");
      for (const key of [sourceRepo, managedWorktreeRoot]) {
        const revoked = { ...folders, [key]: { ...approved, decision: "untrusted" } };
        await writeFile(file, JSON.stringify({ version: 1, folders: revoked }));
        assert.equal(await loadLinked(), "pending_trust");
      }
      await writeFile(file, "{");
      assert.equal(await loadLinked(), "pending_trust");
    });
  });
});
