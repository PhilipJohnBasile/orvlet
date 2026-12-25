// specs/hooks.md, row 3311. Use a real Git backlink and the per-user store in a disposable home.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createDefaultFileWorkspaceHookTrustStore } from "@orvlet/adapters/storage";
import { createWorkspaceHookBundleSnapshot, type Logger, type SessionId } from "@orvlet/contracts";
import { createWorkspaceHookTrustRecords, InMemoryWorkspaceHookPolicyProvider } from "@orvlet/core";
import {
  buildWorkspaceHookBundleSnapshot, readWorkspaceHookProjectSources,
  readWorkspaceHookScriptStates, resolveWorkspaceHookRuntimeRoot,
} from "@orvlet/shared/workspace-hook-discovery";
import { FolderTrustWorkspaceHookPolicyProvider } from "../src/app/folder-trust-hook-policy.ts";
import { inspectWorkspaceHookTrust } from "../src/workspace-hook-trust-cli.ts";
import { resolveHookInheritance } from "../src/app/workspace-hook-inheritance.ts";
import { createWorkspaceHookRuntimeSecurity } from "../src/app/workspace-hook-trust.ts";

async function snapshotFor(workspacePath: string) {
  const { sources } = await readWorkspaceHookProjectSources({ workingDirectory: workspacePath });
  const runtimeRoot = resolveWorkspaceHookRuntimeRoot(sources.map(source => source.hooks));
  const snapshot = createWorkspaceHookBundleSnapshot(buildWorkspaceHookBundleSnapshot({
    sources, workspacePath, workspaceIdentity: workspacePath, runtimeRoot,
    scriptStates: await readWorkspaceHookScriptStates({ workspacePath, sources }),
  }));
  return { snapshot, runtimeRoot };
}

test("only the verified checkout may borrow a live source grant, including for inline commands", async t => {
  const homeDir = await realpath(await mkdtemp(join(tmpdir(), "hook-inherit-")));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const oldHome = process.env.HOME;
  const oldBase = process.env.ORVLET_DATA_BASE_DIR;
  process.env.HOME = process.env.ORVLET_DATA_BASE_DIR = homeDir;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldBase === undefined) delete process.env.ORVLET_DATA_BASE_DIR;
    else process.env.ORVLET_DATA_BASE_DIR = oldBase;
  });
  const repo = join(homeDir, "repo");
  await mkdir(join(repo, ".orvlet"), { recursive: true });
  const git = (...args: string[]) => promisify(execFile)("git", [
    "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", ...args,
  ], { cwd: repo, env: { HOME: homeDir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }, timeout: 15_000 });
  await writeFile(join(repo, ".orvlet/config.json"), JSON.stringify({
    hooks: { enabled: true, events: { SessionStart: [{ hooks: [
      { type: "command", command: "echo fixture" },
      { type: "command", command: "sh .orvlet/mark.sh" },
    ] }] } },
  }));
  await writeFile(join(repo, ".orvlet/mark.sh"), "echo approved\n");
  await git("init", "-b", "main");
  await git("add", ".orvlet");
  await git("commit", "-m", "Fixture");
  const common = join(repo, ".git");
  const bucket = createHash("sha256").update(common).digest("hex").slice(0, 16);
  const base = join(homeDir, ".orvlet/worktrees");
  const checkout = join(base, bucket, "child");
  await git("worktree", "add", "-b", "child", checkout, "HEAD");
  const wrongBucket = join(base, "0000000000000000", "other");
  await git("worktree", "add", "-b", "other", wrongBucket, "HEAD");
  assert.equal(await resolveHookInheritance(wrongBucket, wrongBucket, homeDir), undefined);
  assert.equal(await resolveHookInheritance(checkout, "remote:ssh://box/path", homeDir), undefined);
  assert.equal(await resolveHookInheritance(checkout, "different-owner", homeDir), undefined);
  const inheritance = await resolveHookInheritance(checkout, checkout, homeDir);
  assert.equal(inheritance?.sourceIdentity, repo);
  const store = await createDefaultFileWorkspaceHookTrustStore({ homeDir });
  const { snapshot: source } = await snapshotFor(repo);
  const grants = createWorkspaceHookTrustRecords({
    snapshot: source, reviewItemIds: source.hooks.map(h => h.reviewItemId), grantedAt: new Date().toISOString(),
  });
  await store.grant(grants);
  const { snapshot, runtimeRoot } = await snapshotFor(checkout);
  assert.equal(snapshot.workspaceIdentity, checkout);
  assert.equal(snapshot.hooks.length, 2);
  const policy = new InMemoryWorkspaceHookPolicyProvider({ mode: "user_decides", policyRevision: "1" });
  const filePath = join(homeDir, ".orvlet/cli/folder-trust.json");
  const folders = new FolderTrustWorkspaceHookPolicyProvider(policy, { filePath });
  await mkdir(join(homeDir, ".orvlet/cli"), { recursive: true });
  const setFolders = (deny?: string) => writeFile(filePath, JSON.stringify({
    version: 1, migrated: true, folders: Object.fromEntries([repo, checkout].map(key => [key, {
      decision: key === deny ? "untrusted" : "trusted", decidedAt: 42, source: "settings",
    }])),
  }));
  await setFolders();
  await folders.refresh();
  const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as Logger;
  const security = createWorkspaceHookRuntimeSecurity({
    snapshot, runtimeRoot, logger, homeDir, policyProvider: folders, workingDirectory: checkout,
    userConfigPath: join(homeDir, ".orvlet/cli/config.json"), workspaceHookTrustEnabled: true,
    sessionId: "session-1" as SessionId, inheritance,
  });
  assert.ok(security);
  const { admission } = security;
  await admission.activate("startup");
  const entry = snapshot.hooks[0]!;
  const verify = (cwd: string, i = 0) => admission.verifyScriptEntry({ cwd, reviewItemId: snapshot.hooks[i]!.reviewItemId });
  for (const hook of snapshot.hooks) assert.ok(admission.evaluateDispatch(hook).allowed);
  assert.ok((await verify(checkout)).allowed);
  assert.ok((await verify(checkout, 1)).allowed);
  assert.equal((await verify(repo)).allowed, false);
  for (const identity of [repo, checkout]) {
    policy.setWorkspacePolicy(identity, { mode: "deny", policyRevision: "deny", reason: "Policy test" });
    assert.equal(admission.evaluateDispatch(entry).allowed, false);
    policy.clearWorkspacePolicy(identity);
    assert.ok(admission.evaluateDispatch(entry).allowed);
  }
  for (const identity of [repo, checkout]) {
    await setFolders(identity);
    assert.equal((await verify(checkout)).allowed, false, "open sessions honor a changed folder decision");
    assert.equal((await verify(checkout, 1)).allowed, false);
    assert.equal(admission.evaluateDispatch(entry).allowed, false);
    await setFolders();
    await folders.refresh();
    assert.ok((await verify(checkout, 1)).allowed);
  }
  await writeFile(filePath, "{");
  assert.equal((await verify(checkout)).allowed, false, "a corrupt folder decision blocks dispatch");
  const inspect = async () => (await inspectWorkspaceHookTrust({ workspacePath: checkout })).items.map(i => i.trustState);
  assert.deepEqual(await inspect(), ["pending_trust", "pending_trust"]);
  await setFolders();
  await folders.refresh();
  assert.deepEqual(await inspect(), ["trusted_persistent", "trusted_persistent"]);
  await setFolders(repo);
  assert.deepEqual(await inspect(), ["pending_trust", "pending_trust"]);
  await setFolders();
  const backlink = join(common, "worktrees/child/gitdir");
  const saved = await readFile(backlink);
  await writeFile(backlink, join(repo, ".git"));
  assert.equal((await verify(checkout)).allowed, false);
  await writeFile(backlink, saved);
  await writeFile(join(checkout, ".orvlet/mark.sh"), "echo changed\n");
  assert.equal((await verify(checkout, 1)).allowed, false);
  const actual = await store.load();
  assert.equal(actual.records.length, 2);
  assert.ok(actual.records.every(record => record.workspaceIdentity === repo));
  await store.revoke({ workspaceIdentity: repo, hookDeclarationDigests: [entry.hookDeclarationDigest] });
  assert.equal((await verify(checkout)).allowed, false, "revoke blocks dispatch before session reload");
  const alias = join(homeDir, "alias");
  await symlink(repo, alias, "dir");
  const viaAlias = await snapshotFor(alias);
  await store.grant(createWorkspaceHookTrustRecords({
    snapshot: viaAlias.snapshot, reviewItemIds: [viaAlias.snapshot.hooks[0]!.reviewItemId],
    grantedAt: new Date().toISOString(),
  }));
  await security.reloadTrust();
  assert.equal(admission.evaluateDispatch(entry).allowed, false, "the alias cannot replace an explicit source revocation");
  assert.equal((await inspect())[0], "pending_trust");
  const own = await inspectWorkspaceHookTrust({ workspacePath: alias });
  assert.equal(own.items[0]?.trustState, "trusted_persistent");
  const local = createWorkspaceHookRuntimeSecurity({
    snapshot: source, runtimeRoot, logger, homeDir, policyProvider: folders, workingDirectory: repo,
    userConfigPath: join(homeDir, ".orvlet/cli/config.json"), workspaceHookTrustEnabled: true,
    sessionId: "session-2" as SessionId,
  });
  assert.ok(local);
  await local.admission.activate("startup");
  const direct = source.hooks[1]!;
  assert.ok(local.admission.evaluateDispatch(direct).allowed);
  const verifyDirect = () => local.admission.verifyScriptEntry({ cwd: repo, reviewItemId: direct.reviewItemId });
  assert.equal((await verifyDirect()).allowed, true);
  const ownRecord = grants.find(g => g.hookDeclarationDigest === direct.hookDeclarationDigest)!;
  await store.revoke({ workspaceIdentity: repo, hookDeclarationDigests: [direct.hookDeclarationDigest] });
  assert.equal((await verifyDirect()).allowed, false, "another writer revoked the direct grant on disk");
  await store.grant([ownRecord]);
  assert.equal((await verifyDirect()).allowed, true, "only the exact approved grant can run again");
  const liveFile = join(homeDir, ".orvlet/security/workspace-hook-trust-v1.json");
  const original = await readFile(liveFile, "utf8");
  await writeFile(liveFile, "{");
  assert.equal((await verifyDirect()).allowed, false, "a broken store cannot authorize dispatch");
  assert.equal(await readFile(liveFile, "utf8"), "{", "the dispatch check never repairs a broken store");
  await writeFile(liveFile, original);
  await setFolders(repo);
  const decision = await local.admission.verifyScriptEntry({ cwd: repo, reviewItemId: direct.reviewItemId });
  assert.equal(decision.allowed, false, "direct project runs recheck their folder too");
});
