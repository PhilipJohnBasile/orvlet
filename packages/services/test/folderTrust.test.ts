// Folder trust (specs/tool-approvals.md, "Folder trust"): the Host-side file access, the one-time
// migration of existing projects, and the environment-script gate that stays closed until the folder
// is trusted (the per-file enablement still applies on top).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  folderTrustKey,
  isFolderTrustedForAutomation,
  parseFolderTrustText,
  serializeFolderTrustFile,
  withFolderTrustMigration,
} from "@orvlet/shared/folder-trust";
import { createEnvironmentService } from "../src/environments/environmentService.js";
import { createMemoryProjectEnvironmentRecordStore } from "../src/environments/environmentTrustStore.js";
import { createFolderTrustSettingsAccess } from "../src/system/folderTrustSettings.js";

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `orvlet-folder-trust-${prefix}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("folder key: identity first, path without trailing separator; a path never stands for a remote identity", () => {
  assert.equal(folderTrustKey({ workspacePath: "/work/app/" }), "/work/app");
  assert.equal(folderTrustKey({ workspacePath: "/" }), "/");
  assert.equal(
    folderTrustKey({ workspacePath: "/work/app", workspaceIdentity: " remote:ssh:host:22:dev:/work/app " }),
    "remote:ssh:host:22:dev:/work/app",
  );
  assert.equal(folderTrustKey({}), null);
});

test("gate fails closed: no file, an unmigrated file without a decision, an undecided folder and an unreadable file trust nothing", () => {
  // specs/project-config-trust.md: a CLI-only install never sets `migrated`.
  assert.equal(isFolderTrustedForAutomation({ file: null, key: "/a" }), false);
  assert.equal(isFolderTrustedForAutomation({ file: { version: 1, folders: {} }, key: "/a" }), false);
  // An explicit decision recorded by `orvlet trust` (no `migrated` flag) is honored.
  const cliOnly = { version: 1 as const, folders: { "/a": { decision: "trusted" as const, decidedAt: 1, source: "cli" } } };
  assert.equal(isFolderTrustedForAutomation({ file: cliOnly, key: "/a" }), true);
  assert.equal(isFolderTrustedForAutomation({ file: cliOnly, key: "/b" }), false);
  const migrated = withFolderTrustMigration({ version: 1, folders: {} }, ["/a"], 1);
  assert.equal(isFolderTrustedForAutomation({ file: migrated, key: "/a" }), true);
  assert.equal(isFolderTrustedForAutomation({ file: migrated, key: "/b" }), false);
  assert.equal(isFolderTrustedForAutomation({ file: null, readError: true, key: "/a" }), false);
});

test("migration trusts existing projects once and never overrides a decision", async (t) => {
  const dir = await tempDir(t, "migrate");
  const access = createFolderTrustSettingsAccess({
    settingsPath: join(dir, "cli", "folder-trust.json"),
    now: () => 1000,
  });
  let view = await access.get({ workspacePath: "/existing" });
  assert.equal(view.migrated, false);
  assert.equal(view.automationAllowed, false, "fails closed before the migration");

  view = await access.set({ action: "migrate", existingKeys: ["/existing", "remote:ssh:h:22:u:/srv"] });
  assert.equal(view.migrated, true);
  assert.equal((await access.get({ workspacePath: "/existing/" })).state, "trusted");
  assert.equal(
    (await access.get({ workspacePath: "/srv", workspaceIdentity: "remote:ssh:h:22:u:/srv" })).state,
    "trusted",
  );
  // A local folder with the same path as the remote one is a different workspace.
  assert.equal((await access.get({ workspacePath: "/srv" })).state, "unknown");
  assert.equal((await access.get({ workspacePath: "/srv" })).automationAllowed, false);

  await access.set({
    action: "decide",
    workspacePath: "/existing",
    decision: "untrusted",
    source: "settings",
  });
  await access.set({ action: "migrate", existingKeys: ["/existing"] });
  assert.equal((await access.get({ workspacePath: "/existing" })).state, "untrusted");

  const text = await readFile(join(dir, "cli", "folder-trust.json"), "utf8");
  assert.deepEqual(JSON.parse(text).folders["/existing"], {
    decision: "untrusted",
    decidedAt: 1000,
    source: "settings",
  });
  if (process.platform !== "win32") {
    assert.equal((await stat(join(dir, "cli", "folder-trust.json"))).mode & 0o777, 0o600);
  }
});

test("an unreadable file trusts nothing and is never overwritten", async (t) => {
  const dir = await tempDir(t, "corrupt");
  const filePath = join(dir, "folder-trust.json");
  await writeFile(filePath, "{ not json");
  const access = createFolderTrustSettingsAccess({ settingsPath: filePath });
  const view = await access.get({ workspacePath: "/a" });
  assert.equal(view.automationAllowed, false);
  assert.ok(view.error);
  await assert.rejects(
    access.set({ action: "decide", workspacePath: "/a", decision: "trusted", source: "prompt" }),
    /Fix or remove/,
  );
  assert.equal(await readFile(filePath, "utf8"), "{ not json");
});

test("environment scripts stay blocked until the folder is trusted, and then still need enablement", async (t) => {
  const dir = await tempDir(t, "env");
  const root = join(dir, "project");
  await mkdir(join(root, ".orvlet"), { recursive: true });
  await writeFile(
    join(root, ".orvlet", "environment.toml"),
    `version = 1\n[setup]\nscript = "echo setup"\n[[actions]]\nname = "Hello"\ncommand = "echo hello"\n`,
  );
  const folderTrust = createFolderTrustSettingsAccess({
    settingsPath: join(dir, "folder-trust.json"),
  });
  await folderTrust.set({ action: "migrate", existingKeys: [] });
  const service = createEnvironmentService({
    records: createMemoryProjectEnvironmentRecordStore(),
    folderTrust,
  });
  t.after(() => service.disposeAllAndWait());
  const ref = { workspacePath: root };

  let state = await service.getProjectEnvironment(ref);
  assert.equal(state.folderTrusted, false);
  const hash = state.file.status === "ok" ? state.file.contentHash : "";
  // Enabling the file does not trust the folder.
  state = await service.enableProjectEnvironment({ ...ref, contentHash: hash });
  assert.equal(state.trust, "trusted");
  assert.equal(state.folderTrusted, false);
  await assert.rejects(service.runAction({ ...ref, actionId: "hello" }), /Trust this folder/);
  await assert.rejects(service.runSetup(ref), /Trust this folder/);
  assert.deepEqual(
    await service.runWorktreeSetup({ project: ref, worktreePath: join(dir, "project") }),
    { status: "untrusted", trust: "trusted" },
  );

  await folderTrust.set({ action: "decide", ...ref, decision: "untrusted", source: "prompt" });
  await assert.rejects(service.runAction({ ...ref, actionId: "hello" }), /Trust this folder/);

  await folderTrust.set({ action: "decide", ...ref, decision: "trusted", source: "prompt" });
  state = await service.getProjectEnvironment(ref);
  assert.equal(state.folderTrusted, true);
  const run = await service.runAction({ ...ref, actionId: "hello" });
  assert.equal((await service.waitForRun(run.runId, 10_000))?.status, "succeeded");

  // A trusted folder still needs the file's own enablement.
  await service.disableProjectEnvironment(ref);
  await assert.rejects(service.runAction({ ...ref, actionId: "hello" }), /Enable this project/);
});

test("an entry with a source this version does not know is ignored, not the whole file", () => {
  const parsed = parseFolderTrustText(
    JSON.stringify({
      version: 1,
      migrated: true,
      folders: {
        "/work/known": { decision: "trusted", decidedAt: 1, source: "prompt" },
        "/work/newer": { decision: "trusted", decidedAt: 2, source: "some-future-source" },
      },
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  // Other folders keep their decisions.
  assert.equal(isFolderTrustedForAutomation({ file: parsed.file, key: "/work/known" }), true);
  // The unknown entry is conservative: it does not trust its folder.
  assert.equal(isFolderTrustedForAutomation({ file: parsed.file, key: "/work/newer" }), false);
  // A rewrite by this version keeps the newer entry for the Orvlet that wrote it.
  assert.match(serializeFolderTrustFile(parsed.file), /some-future-source/u);
  // Malformed entries still make the file unreadable (trust nothing).
  const bad = parseFolderTrustText(
    JSON.stringify({ version: 1, folders: { "/w": { decision: "maybe", decidedAt: 1, source: "prompt" } } }),
  );
  assert.equal(bad.ok, false);
});
