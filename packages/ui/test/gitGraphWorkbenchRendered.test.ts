import assert from "node:assert/strict";
import test from "node:test";
import { mountGitGraph } from "./gitGraphDomHarness.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { createGitBranchStackStore } from "../../services/src/git/branchStackStore.js";
import {
  commitFiles,
  git,
  initRepo,
  log,
  makeTempDir,
  useFixtureGitEnvironment,
} from "../../services/test/fixtures/gitRepoFixture.js";

// The mounted Git Graph dialog against the real Git service and real temporary repositories
// (specs/git-graph-filter.md, specs/visual-interactive-rebase.md, specs/git-undo-journal.md).

test("Git Graph filters, solos a branch, shows divergence, rebases from a commit and undoes it", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-git-graph-ui-");
  const repo = await initRepo(`${temp.path}/repo`);
  const remote = `${temp.path}/remote.git`;
  const other = `${temp.path}/other`;
  await commitFiles(repo, "base commit", { "a.txt": "a\n" }, { author: "Alice" });
  await git(repo, "switch", "-q", "-c", "feature");
  await commitFiles(repo, "feature work", { "feature.txt": "f\n" }, { author: "Carol" });
  await git(repo, "switch", "-q", "main");
  await commitFiles(repo, "fix bug", { "b.txt": "b\n" }, { author: "Bob" });
  await git(temp.path, "init", "-q", "--bare", "-b", "main", remote);
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-q", "-u", "origin", "main");
  await git(temp.path, "clone", "-q", remote, other);
  await commitFiles(other, "upstream change", { "u.txt": "u\n" }, { author: "Dana" });
  await git(other, "push", "-q", "origin", "main");
  await git(repo, "fetch", "-q", "origin");
  await commitFiles(repo, "local one", { "c.txt": "1\n" }, { author: "Alice" });
  await commitFiles(repo, "local two", { "d.txt": "2\n" }, { author: "Alice" });

  const ui = await mountGitGraph(
    createGitService({
      branchStackStore: createGitBranchStackStore(() => `${temp.path}/host-data`),
    }),
    repo,
  );
  const { body, text, settle, click, setValue, input, graphSubjects, confirmNext } = ui;
  try {
    await settle(() => graphSubjects().includes("local two"), "graph");
    assert.ok(graphSubjects().includes("feature work"));

    // Author filter (row 1153): Git applies it; only Bob's commit is listed.
    await setValue(input("Author"), "Bob");
    await click("Apply filters");
    await settle(() => graphSubjects().join("|") === "fix bug", "author filter");
    assert.ok(body().querySelector('[data-testid="git-graph-filtered"]'));

    // Message filter combined with a path filter.
    await click("Clear filters");
    await settle(() => graphSubjects().includes("local two"), "cleared");
    await setValue(input("Message"), "local");
    await setValue(input("Path"), "d.txt");
    await click("Apply filters");
    await settle(() => graphSubjects().join("|") === "local two", "message and path filter");

    // Branch solo (row 1315): only the feature branch's history.
    await click("Clear filters");
    await settle(() => graphSubjects().includes("local two"), "cleared again");
    await click("Solo branches");
    await settle(() => Boolean(body().querySelector('[aria-label="Solo feature"]')), "solo list");
    await ui.clickElement(body().querySelector('[aria-label="Solo feature"]')!);
    await click("Apply filters");
    await settle(() => graphSubjects().join("|") === "feature work|base commit", "solo feature");

    // Divergence (row 1311): 2 ahead, 1 behind origin/main with the real local remote.
    await click("Divergence");
    await settle(
      () =>
        /main is 2 ahead and 1 behind origin\/main/u.test(
          body().querySelector('[data-testid="git-divergence-summary"]')?.textContent ?? "",
        ),
      "divergence",
    );
    assert.match(text(), /upstream change/u);

    // Rebase from a commit (rows 1034/1149): drop "local one" through the mounted editor.
    await click("Commit graph");
    await click("Clear filters");
    await settle(() => graphSubjects().includes("fix bug"), "graph again");
    const fixRow = [...body().querySelectorAll("section button")].find((entry) =>
      entry.textContent?.includes("fix bug"),
    ) as HTMLButtonElement;
    await ui.clickElement(fixRow);
    await click("Rebase onto this commit");
    await settle(() => Boolean(body().querySelector('[aria-label="Rebase plan"]')), "rebase plan");
    const row = [...body().querySelectorAll("li")].find((entry) => entry.textContent?.includes("local one"))!;
    await ui.chooseSelect(row.querySelector("button[role='combobox']")!, "Drop");
    await settle(() => /1 dropped/u.test(text()), "rebase preview");
    await click("Start rebase");
    await confirmNext("git-rebase-start-confirm");
    await settle(() => /Rebase finished/u.test(text()), "rebase finished");
    assert.deepEqual(await log(repo), ["local two", "fix bug", "base commit"]);

    // Undo journal (row 1036): undo the rebase from the journal.
    await click("Undo");
    await settle(() => Boolean(body().querySelector('[data-undo-kind="rebase"]')), "journal");
    await click("Undo this");
    await confirmNext("git-undo-confirm");
    await settle(
      () => /The previous tip is saved as refs\/orvlet\/backups\//u.test(text()),
      "undone",
    );
    assert.deepEqual(await log(repo), ["local two", "local one", "fix bug", "base commit"]);

    // Dependent branch stacks (row 1427): add an explicit parent, review the commits, then confirm
    // a real Host restack. The service uses only the fixture repo and this test's private data root.
    await click("Branch stacks");
    await settle(
      () => Boolean(body().querySelector('[data-testid="git-branch-stacks-pane"]')),
      "branch stacks view",
    );
    await settle(
      () => Boolean(body().querySelector('button[aria-label="Parent branch for feature"]')),
      "feature parent selector",
    );
    await ui.chooseSelect(body().querySelector('button[aria-label="Parent branch for feature"]')!, "main");
    await settle(
      () =>
        body().querySelector('button[aria-label="Parent branch for feature"]')?.textContent?.includes("main"),
      "saved parent link",
    );
    await settle(
      () => body().querySelector('button[aria-label="Parent to restack"]')?.textContent?.includes("main"),
      "select parent root",
    );
    // main moved after feature branched, so the saved base is not main's head.
    await settle(
      () => Boolean(body().querySelector('[data-stack-parent-moved="feature"]')),
      "parent moved marker",
    );
    await click("Preview restack");
    await settle(
      () => Boolean(body().querySelector('[data-testid="git-branch-stack-preview"]')),
      "stack preview",
    );
    assert.match(
      body().querySelector('[data-testid="git-branch-stack-preview"]')?.textContent ?? "",
      /feature work/u,
    );
    await click("Restack 1 branches");
    await confirmNext("git-branch-stack-start-confirm");
    await settle(
      () =>
        body()
          .querySelector('[data-testid="git-branch-stack-operation"]')
          ?.getAttribute("data-status") === "completed",
      "stack restack completed",
    );
    await settle(
      () => !body().querySelector('[data-stack-parent-moved="feature"]'),
      "parent moved marker cleared after restack",
    );
    assert.equal(await git(repo, "merge-base", "--is-ancestor", "main", "feature"), "");
    assert.equal((await log(repo, "feature"))[0], "feature work");
    assert.doesNotMatch(
      await git(repo, "worktree", "list", "--porcelain"),
      /host-data/u,
      "the clean temporary operation worktree was removed",
    );
  } finally {
    await ui.unmount();
    await new Promise((resolve) => setTimeout(resolve, 100));
    restoreEnv();
    await temp.cleanup();
  }
});
