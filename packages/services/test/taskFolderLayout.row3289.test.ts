// Run with: pnpm exec tsx --test packages/services/test/taskFolderLayout.row3289.test.ts
// Row 3289: a project's custom worktreeLayout runs only after the owning Host approved exactly it
// (specs/multi-folder-projects.md, "Configuring and approving a custom worktreeLayout"). Real repositories.
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isOrvletWriteProtectedPath } from "@orvlet/shared/secret-file-paths";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createTaskFolderStore } from "../src/workspace/taskFolderStore.js";
import { createTaskFolderHostAccess } from "../src/workspace/taskFolderHostAccess.js";

const gitProvider = createGitCommandProvider();
const exists = (path: string) => access(path).then(() => true, () => false);
async function git(cwd: string, args: string[]) {
  const res = await gitProvider.run({ cwd, args, trust: "internal-write" });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
}
const layoutFile = (marker: string) => JSON.stringify({
  create: { executable: "/bin/sh", args: ["-c", `printf ran > "$ORVLET_WORKTREE_ROOT/${marker}"`] },
  remove: { executable: "/bin/sh", args: ["-c", `printf removed > "$ORVLET_PROJECT_ROOT/../${marker}-removed"`] },
});

test("a custom worktree layout runs only after the Host approved exactly it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-task-folder-layout-")));
  try {
    const project = join(root, "project");
    await mkdir(join(project, ".orvlet"), { recursive: true });
    await git(project, ["init", "-b", "main"]);
    await git(project, ["config", "user.email", "t@example.test"]);
    await git(project, ["config", "user.name", "T"]);
    await writeFile(join(project, "README.md"), "# p\n");
    await git(project, ["add", "README.md"]);
    await git(project, ["commit", "-m", "base"]);
    await writeFile(join(project, ".orvlet", "worktree-layout.json"), layoutFile("layout-ran"));
    const host = createTaskFolderHostAccess({
      store: createTaskFolderStore({ filePath: join(root, "store", "task-folders.json") }),
      gitCommandProvider: gitProvider,
      worktreesRootDir: join(root, "worktrees"),
      layoutApprovalsFile: join(root, "store", "layout-approvals.json"),
      layoutApprovalAuthority: "local-host",
    });
    const target = { workspacePath: project };

    const before = await host.getTaskFolders(target);
    assert.ok(before.layout && !("error" in before.layout));
    assert.equal(before.layout.approved, false);
    const first = await host.createTaskFolder({ ...target, taskId: "one", branch: "task-folder/one" });
    assert.equal(first.layout?.executed, false);
    assert.match(first.layout?.message ?? "", /not approved/u);
    assert.equal(await exists(join(first.rootPath, "layout-ran")), false, "nothing ran before approval");

    await assert.rejects(host.approveTaskFolderLayout({ ...target, commandHash: before.layout.commandHash }), /confirmation/u);
    await assert.rejects(host.approveTaskFolderLayout({ ...target, commandHash: "0".repeat(64), confirm: true }), /changed/u);
    const approved = await host.approveTaskFolderLayout({ ...target, commandHash: before.layout.commandHash, confirm: true });
    assert.ok(approved.layout && !("error" in approved.layout) && approved.layout.approved);
    const second = await host.createTaskFolder({ ...target, taskId: "two", branch: "task-folder/two" });
    assert.equal(second.layout?.executed, true);
    assert.equal(await exists(join(second.rootPath, "layout-ran")), true, "the approved command ran");

    // A changed file no longer matches its approval.
    await writeFile(join(project, ".orvlet", "worktree-layout.json"), layoutFile("layout-changed"));
    const changed = await host.getTaskFolders(target);
    assert.ok(changed.layout && !("error" in changed.layout) && changed.layout.approved === false);
    const third = await host.createTaskFolder({ ...target, taskId: "three", branch: "task-folder/three" });
    assert.equal(third.layout?.executed, false);
    assert.equal(await exists(join(third.rootPath, "layout-changed")), false);

    // The project file cannot approve itself.
    await writeFile(join(project, ".orvlet", "worktree-layout.json"), JSON.stringify({ ...JSON.parse(layoutFile("x")), approval: { approved: true, commandHash: "0".repeat(64) } }));
    const self = await host.getTaskFolders(target);
    assert.ok(self.layout && "error" in self.layout && /cannot approve itself/u.test(self.layout.error));

    // Revoke.
    await writeFile(join(project, ".orvlet", "worktree-layout.json"), layoutFile("layout-ran"));
    const restored = await host.getTaskFolders(target);
    assert.ok(restored.layout && !("error" in restored.layout) && restored.layout.approved, "the original commands match the stored approval again");
    const revoked = await host.revokeTaskFolderLayout(target);
    assert.ok(revoked.layout && !("error" in revoked.layout) && revoked.layout.approved === false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a Host serving a window on another machine refuses layout approval but still creates task folders", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-task-folder-layout-remote-")));
  try {
    const project = join(root, "project");
    await mkdir(join(project, ".orvlet"), { recursive: true });
    await git(project, ["init", "-b", "main"]);
    await git(project, ["config", "user.email", "t@example.test"]);
    await git(project, ["config", "user.name", "T"]);
    await writeFile(join(project, "README.md"), "# p\n");
    await git(project, ["add", "README.md"]);
    await git(project, ["commit", "-m", "base"]);
    await writeFile(join(project, ".orvlet", "worktree-layout.json"), layoutFile("layout-ran"));
    const approvalsFile = join(root, "store", "layout-approvals.json");
    const host = createTaskFolderHostAccess({
      store: createTaskFolderStore({ filePath: join(root, "store", "task-folders.json") }),
      gitCommandProvider: gitProvider,
      worktreesRootDir: join(root, "worktrees"),
      layoutApprovalsFile: approvalsFile,
      layoutApprovalAuthority: "remote-host",
    });
    const target = { workspacePath: project };
    const view = await host.getTaskFolders(target);
    assert.ok(view.layout && !("error" in view.layout));
    await assert.rejects(
      host.approveTaskFolderLayout({ ...target, commandHash: view.layout.commandHash, confirm: true }),
      /approved on the machine it runs on/u,
    );
    assert.equal(await exists(approvalsFile), false, "no approval was stored");
    const created = await host.createTaskFolder({ ...target, taskId: "one", branch: "task-folder/one" });
    assert.equal(created.layout?.executed, false, "the unapproved layout did not run");
    assert.equal(await exists(join(created.rootPath, "layout-ran")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("linked or malformed layout and approval files cannot grant approval or be overwritten", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-layout-links-")));
  try {
    const project = join(root, "project");
    const target = { workspacePath: project };
    const layout = join(project, ".orvlet", "worktree-layout.json");
    const approvals = join(root, "store", "approvals.json");
    const external = join(root, "outside.json");
    await mkdir(join(project, ".orvlet"), { recursive: true });
    await mkdir(join(root, "store"));
    const host = createTaskFolderHostAccess({
      store: createTaskFolderStore({ filePath: join(root, "store", "task-folders.json") }),
      layoutApprovalsFile: approvals,
      layoutApprovalAuthority: "local-host",
    });
    await writeFile(external, layoutFile("outside"));
    await symlink(external, layout);
    const linked = await host.getTaskFolders(target);
    assert.ok(linked.layout && "error" in linked.layout);
    await rm(layout);
    await writeFile(layout, layoutFile("inside"));
    const view = await host.getTaskFolders(target);
    assert.ok(view.layout && !("error" in view.layout) && !view.layout.approved);
    const commandHash = view.layout.commandHash;
    const forged = JSON.stringify({ version: 1, approvals: { [view.projectKey]: { commandHash, approvedAt: new Date().toISOString() } } });
    await writeFile(external, forged);
    await symlink(external, approvals);
    const suspect = await host.getTaskFolders(target);
    assert.ok(suspect.layout && !("error" in suspect.layout) && !suspect.layout.approved);
    const approve = () => host.approveTaskFolderLayout({ ...target, commandHash, confirm: true });
    await assert.rejects(approve(), /unreadable/u);
    assert.equal(await realpath(approvals), external);
    assert.equal(await readFile(external, "utf8"), forged);
    await rm(approvals);
    await writeFile(approvals, "{");
    await assert.rejects(approve(), /unreadable/u);
    assert.equal(await readFile(approvals, "utf8"), "{");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent file writes cannot replace the manifest, saved approvals or their temporary files", () => {
  for (const leaf of ["task-folders.json", "task-folder-layout-approvals.json"]) {
    assert.ok(isOrvletWriteProtectedPath(`/home/owner/.orvlet/v2/${leaf}`));
    assert.ok(isOrvletWriteProtectedPath(`/data/v2/.${leaf}.tmp`, ["/data"]));
    assert.equal(isOrvletWriteProtectedPath(`/home/owner/project/${leaf}`), false);
  }
});
