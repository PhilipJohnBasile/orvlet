// Submodules against a real parent repository and a real local submodule repository
// (specs/git-submodule-lifecycle.md). The file protocol is allowed only in the test's Git config.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment, useFixtureGlobalConfig, writeRepoFile } from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

test("list, init, update, drift, pointer review, staging, sync, dirty refusal and unknown paths", async () => {
  const dir = await makeTempDir("orvlet-submodules-");
  const service = createGitService();
  try {
    // Git refuses file:// submodule clones by default; only this test's global config allows it.
    await useFixtureGlobalConfig(dir.path, "[protocol \"file\"]\n\tallow = always\n");
    const library = await initRepo(join(dir.path, "library"));
    const first = await commitFiles(library, "library v1", { "lib.txt": "1\n" });
    const parent = await initRepo(join(dir.path, "parent"));
    await commitFiles(parent, "parent base", { "app.txt": "app\n" });
    await git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/lib");
    await git(parent, "commit", "-q", "-m", "add library");

    let list = await service.listSubmodules({ workspacePath: parent });
    assert.equal(list.submodules.length, 1);
    const entry = list.submodules[0]!;
    assert.equal(entry.path, "vendor/lib");
    assert.equal(entry.url, library);
    assert.equal(entry.status, "clean");
    assert.equal(entry.headPointer, first);
    assert.equal(entry.checkedOutCommit, first);

    // A fresh clone has the submodule uninitialized.
    const clone = join(dir.path, "clone");
    await git(dir.path, "clone", "-q", parent, clone);
    await git(clone, "config", "protocol.file.allow", "always");
    list = await service.listSubmodules({ workspacePath: clone });
    assert.equal(list.submodules[0]!.status, "uninitialized");
    assert.equal(list.submodules[0]!.checkedOutCommit, null);
    list = await service.runSubmoduleAction({ workspacePath: clone, path: "vendor/lib", action: "init" });
    list = await service.runSubmoduleAction({ workspacePath: clone, path: "vendor/lib", action: "update" });
    assert.equal(list.submodules[0]!.status, "clean");
    assert.equal(list.submodules[0]!.checkedOutCommit, first);

    // Commit inside the submodule: pointer drift, reviewed and staged.
    const inner = join(parent, "vendor", "lib");
    const second = await commitFiles(inner, "library v2", { "lib.txt": "2\n" });
    list = await service.listSubmodules({ workspacePath: parent });
    assert.equal(list.submodules[0]!.status, "pointer-drift");
    const review = await service.reviewSubmodulePointer({ workspacePath: parent, path: "vendor/lib" });
    assert.equal(review.oldPointer, first);
    assert.equal(review.newPointer, second);
    assert.deepEqual(review.added.map((commit) => commit.subject), ["library v2"]);
    assert.deepEqual(review.removed, []);
    await assert.rejects(
      service.runSubmoduleAction({ workspacePath: parent, path: "vendor/lib", action: "stage-pointer" }),
      /Confirm/u,
    );
    list = await service.runSubmoduleAction({ workspacePath: parent, path: "vendor/lib", action: "stage-pointer", confirmed: true });
    assert.equal(list.submodules[0]!.status, "staged-pointer");
    assert.equal(list.submodules[0]!.indexPointer, second);
    assert.equal(await git(parent, "diff", "--cached", "--name-only"), "vendor/lib");

    // Local changes inside the submodule block Update.
    await writeRepoFile(inner, "lib.txt", "dirty\n");
    list = await service.listSubmodules({ workspacePath: parent });
    assert.equal(list.submodules[0]!.hasLocalChanges, true);
    await assert.rejects(
      service.runSubmoduleAction({ workspacePath: parent, path: "vendor/lib", action: "update" }),
      /uncommitted changes/u,
    );

    // Sync copies a changed .gitmodules URL into the configuration.
    await git(parent, "config", "--file", ".gitmodules", "submodule.vendor/lib.url", join(dir.path, "moved"));
    await service.runSubmoduleAction({ workspacePath: parent, path: "vendor/lib", action: "sync" });
    assert.equal(await git(parent, "config", "submodule.vendor/lib.url"), join(dir.path, "moved"));

    await assert.rejects(service.runSubmoduleAction({ workspacePath: parent, path: "app.txt", action: "init" }), /not a submodule/u);
    await git(parent, "config", "--file", ".gitmodules", "submodule.vendor/lib.url", "ext::sh -c touch% /tmp/pwned");
    await assert.rejects(service.runSubmoduleAction({ workspacePath: parent, path: "vendor/lib", action: "sync" }), /ext::/u);
  } finally {
    await dir.cleanup();
  }
});
