// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test tests/remote-settings-sync.test.ts
// (the SSH test also needs `pnpm --filter @orvlet/server build:remote`).
// Sync settings to a remote host (specs/remote-settings-sync.md):
// 1. The patch: only allowlisted settings, nested settings merged so the remote's machine-local
//    fields survive, a loopback SearXNG URL, the worktrees folder and saved-key metadata left out.
// 2. End to end over SSH: an unprivileged sshd on 127.0.0.1 serves a scratch remote home; the real
//    Orvlet remote server (the stdio Host bundle) runs there, reached with the desktop's own SSH
//    backend and RPC client (connectRemote, host key confirmed). This Mac's settings come from a real
//    settings service in another scratch home; the sync goes through the remote Host's
//    `setting.update`, and the remote host's setting.json is read back over SSH.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { buildRemoteSettingsPatch, syncSettingsToRemoteHost } from "../packages/shared/src/remote-settings-sync.ts";
import { SshKnownHosts } from "../packages/shared/src/node.ts";
import { sshdAvailable, startTestSshd, withoutSshAgent } from "./support/unprivilegedSshd.ts";

const exec = promisify(execFile);
const serverBundle = join(import.meta.dirname, "../packages/server/dist/remote/orvlet-server.cjs");

test("submodule sync copies the global mode and preserves only the destination Host's project overrides", () => {
  const remoteProjects = { "/srv/app": { mode: "recursive" }, "remote:ssh:other:/srv/app": { mode: "top-level" } };
  const local = { gitWorkflow: { submoduleInitForNewWorktrees: {
    mode: "skip", projects: { "/srv/app": { mode: "skip" }, "remote:ssh:host:/srv/app": { mode: "skip" } },
  } } } as never;
  const remote = { gitWorkflow: { worktreeRootDirectory: "/srv/worktrees", submoduleInitForNewWorktrees: {
    mode: "recursive", projects: remoteProjects,
  } } } as never;
  const { patch, changes } = buildRemoteSettingsPatch(local, remote, ["gitWorktrees"]);
  assert.deepEqual(patch.gitWorkflow?.submoduleInitForNewWorktrees, { mode: "skip", projects: remoteProjects });
  assert.equal(patch.gitWorkflow?.worktreeRootDirectory, "/srv/worktrees");
  assert.equal(JSON.stringify(patch).includes("remote:ssh:host:/srv/app"), false);
  assert.equal(changes.length, 1);
  assert.deepEqual(buildRemoteSettingsPatch(local, { gitWorkflow: patch.gitWorkflow } as never, ["gitWorktrees"]).patch, {});
  const empty = buildRemoteSettingsPatch(local, {} as never, ["gitWorktrees"]).patch;
  assert.deepEqual(empty.gitWorkflow?.submoduleInitForNewWorktrees, { mode: "skip" });
  const unset = buildRemoteSettingsPatch({} as never, remote, ["gitWorktrees"]);
  assert.deepEqual(unset.patch, {});
});

test("the patch copies only portable settings and keeps the remote's machine-local fields", () => {
  const local = {
    memoryEnabled: true,
    autoCompactThresholdPercent: 70,
    dynamicWorkflowsEnabled: false,
    recentProjects: ["/Users/me/secret-project"],
    computerUseEnabled: true,
    webSearch: { backend: "searxng", searxngUrl: "http://127.0.0.1:8888/", useProviderSearch: false, savedKeys: ["brave"] },
    gitWorkflow: { worktreeBranchPrefix: "me/", worktreeRootDirectory: "/Users/me/wt", fetchBeforeCreatingWorktree: true },
    promptInjection: { onDetection: "warn" },
    outputStyle: { defaultStyleId: "concise" },
  } as never;
  const remote = {
    memoryEnabled: false,
    autoCompactThresholdPercent: 70,
    webSearch: { backend: "brave", searxngUrl: "https://search.internal/", savedKeys: ["brave"] },
    gitWorkflow: { worktreeRootDirectory: "/home/me/worktrees" },
  } as never;
  const { patch, changes } = buildRemoteSettingsPatch(local, remote);
  const sent = patch as Record<string, unknown>;
  assert.equal(sent.memoryEnabled, true);
  assert.equal(sent.dynamicWorkflowsEnabled, false);
  assert.equal("autoCompactThresholdPercent" in sent, false, "an equal value is not sent");
  assert.equal("recentProjects" in sent, false, "paths are machine-local");
  assert.equal("computerUseEnabled" in sent, false, "this Mac's desktop features are machine-local");
  // Web search: the backend choice goes; the loopback URL does not, and the remote keeps its own URL
  // and saved-key list.
  assert.deepEqual(sent.webSearch, { backend: "searxng", searxngUrl: "https://search.internal/", savedKeys: ["brave"], useProviderSearch: false });
  // Git: everything but this Mac's worktrees folder; the remote keeps its own folder.
  assert.deepEqual(sent.gitWorkflow, { worktreeRootDirectory: "/home/me/wt".replace("me/wt", "me/worktrees"), worktreeBranchPrefix: "me/", fetchBeforeCreatingWorktree: true });
  assert.deepEqual(sent.promptInjection, { onDetection: "warn" });
  assert.deepEqual(sent.outputStyle, { defaultStyleId: "concise" });
  assert.deepEqual(
    changes.map((change) => change.key).sort(),
    [
      "dynamicWorkflowsEnabled",
      "gitWorkflow.fetchBeforeCreatingWorktree",
      "gitWorkflow.worktreeBranchPrefix",
      "memoryEnabled",
      "outputStyle.defaultStyleId",
      "promptInjection.onDetection",
      "webSearch.backend",
      "webSearch.useProviderSearch",
    ],
  );
  // Only the chosen groups are sent.
  const onlyAgent = buildRemoteSettingsPatch(local, remote, ["agentBehavior"]);
  assert.deepEqual(Object.keys(onlyAgent.patch).sort(), ["dynamicWorkflowsEnabled", "memoryEnabled"]);
});

const enabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable;

test(
  "settings sync reaches the remote Host over SSH and lands in the remote host's settings",
  { skip: !enabled ? "set ORVLET_TEST_SSHD=1 (needs /usr/sbin/sshd)" : !existsSync(serverBundle) ? "build the remote server bundle first" : false, timeout: 120_000 },
  async () => {
    const sshd = await startTestSshd();
    const localHome = await realpath(await mkdtemp(join(process.env.ORVLET_TEST_SSHD_DIR?.trim() || tmpdir(), "local-home-")));
    const priorHome = process.env.HOME;
    const priorPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;
    try {
      // The remote host's server install: its node and the stdio Host bundle (what deploy puts there).
      const serverDir = join(sshd.home, ".orvlet", "server");
      await mkdir(serverDir, { recursive: true });
      await symlink(process.execPath, join(serverDir, "node"));
      await symlink(serverBundle, join(serverDir, "orvlet-server.cjs"));
      // The remote host's own settings: a SearXNG on its network and its own worktrees folder.
      await mkdir(join(sshd.home, ".orvlet", "v2"), { recursive: true });
      await writeFile(
        join(sshd.home, ".orvlet", "v2", "setting.json"),
        JSON.stringify({
          memoryEnabled: false,
          webSearch: { backend: "brave", searxngUrl: "https://search.internal/" },
          gitWorkflow: { worktreeRootDirectory: "/srv/worktrees" },
        }),
      );

      // This Mac's settings, through the real settings service in its own scratch home.
      process.env.HOME = localHome;
      process.env.ORVLET_MANAGED_POLICY_FILE = join(localHome, "managed-settings.json");
      const { createSettingService } = await import("../packages/services/src/node.ts");
      const localSettings = createSettingService();
      await localSettings.update({
        memoryEnabled: true,
        autoCompactThresholdPercent: 60,
        webSearch: { backend: "searxng", searxngUrl: "http://127.0.0.1:8888/", useProviderSearch: false },
        gitWorkflow: { worktreeBranchPrefix: "team/", worktreeRootDirectory: "/Users/me/wt" },
      } as never);

      await withoutSshAgent(async () => {
        const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
        const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
        const knownHosts = new SshKnownHosts({ orvletStorePath: join(sshd.dir, "orvlet-known_hosts"), readOnlyFiles: [] });
        const backend = await createRemoteBackend(
          {
            kind: "ssh",
            host: "127.0.0.1",
            port: sshd.port,
            username: userInfo().username,
            privateKeyPath: sshd.clientKey,
            confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint: await sshd.fingerprint() }],
          },
          { hostKeys: { knownHosts } },
        );
        const connection = await connectRemote(backend, { skipDeploy: true, handshakeTimeout: 60_000 });
        try {
          const changes = await syncSettingsToRemoteHost({
            local: localSettings,
            remote: connection.services.settingService,
          });
          const keys = changes.map((change) => change.key);
          for (const key of ["autoCompactThresholdPercent", "gitWorkflow.worktreeBranchPrefix", "memoryEnabled", "webSearch.backend", "webSearch.useProviderSearch"]) {
            assert.ok(keys.includes(key), `${key} in ${keys.join(", ")}`);
          }
          // Settings with defaults may differ too (the remote file never set them); nothing machine-local is sent.
          assert.ok(!keys.some((key) => /recentProjects|worktreeRootDirectory|searxngUrl|savedKeys/u.test(key)), keys.join(", "));
          // The remote Host reads its settings back through the same RPC.
          const after = (await connection.services.settingService.get()) as Record<string, unknown>;
          assert.equal(after.memoryEnabled, true);
          assert.equal(after.autoCompactThresholdPercent, 60);
        } finally {
          await connection.disposeAndWait({ timeoutMs: 10_000 }).catch(() => connection.dispose());
        }
      });

      // The remote host's setting.json, read over SSH as the remote user.
      const { stdout } = await exec("ssh", [
        "-p", String(sshd.port),
        "-i", sshd.clientKey,
        "-o", "IdentitiesOnly=yes",
        "-o", "StrictHostKeyChecking=no",
        "-o", `UserKnownHostsFile=${join(sshd.dir, "ssh-known_hosts")}`,
        `${userInfo().username}@127.0.0.1`,
        "cat \"$HOME/.orvlet/v2/setting.json\"",
      ], { env: { ...process.env, SSH_AUTH_SOCK: "" } });
      const remoteFile = JSON.parse(stdout) as Record<string, any>;
      assert.equal(remoteFile.memoryEnabled, true);
      assert.equal(remoteFile.autoCompactThresholdPercent, 60);
      assert.equal(remoteFile.webSearch.backend, "searxng");
      assert.equal(remoteFile.webSearch.searxngUrl, "https://search.internal/", "the remote keeps its own SearXNG URL");
      assert.equal(remoteFile.gitWorkflow.worktreeBranchPrefix, "team/");
      assert.equal(remoteFile.gitWorkflow.worktreeRootDirectory, "/srv/worktrees", "the remote keeps its own worktrees folder");
      assert.equal(remoteFile.recentProjects?.includes?.("/Users/me/wt") ?? false, false);
    } finally {
      if (priorHome === undefined) delete process.env.HOME;
      else process.env.HOME = priorHome;
      if (priorPolicy === undefined) delete process.env.ORVLET_MANAGED_POLICY_FILE;
      else process.env.ORVLET_MANAGED_POLICY_FILE = priorPolicy;
      await sshd.stop();
      await rm(localHome, { recursive: true, force: true });
    }
  },
);

for (const legacy of [false, true]) {
  test(`explicit legacy submodule ${legacy} overrides a destination modern mode without copying projects`, () => {
    const projects = { "/srv/keep": { mode: "top-level" } };
    const remote = { gitWorkflow: { submoduleInitForNewWorktrees: { mode: legacy ? "skip" : "recursive", projects } } } as never;
    const local = { gitWorkflow: { initSubmodulesForNewWorktrees: legacy } } as never;
    const { patch } = buildRemoteSettingsPatch(local, remote, ["gitWorktrees"]);
    assert.deepEqual(patch.gitWorkflow?.submoduleInitForNewWorktrees, { mode: legacy ? "recursive" : "skip", projects });
    const absent = buildRemoteSettingsPatch({ gitWorkflow: {} } as never, remote, ["gitWorktrees"]);
    assert.deepEqual(absent.patch, {});
  });
}
