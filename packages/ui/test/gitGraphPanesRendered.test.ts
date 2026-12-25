// Git Graph views against the real Git service: hunk picking and cherry-pick dry run from a commit
// action, the project's pull requests through a fake `gh` on PATH (the real GitHub is never
// called), and the submodule and Git LFS views on real repositories.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { mountGitGraph } from "./gitGraphDomHarness.js";
import { createGitService } from "../../services/src/git/gitService.js";
import { gitGraphGitHubFixture } from "./gitGraphGitHubFixture.js";
import {
  commitFiles,
  git,
  initRepo,
  log,
  makeTempDir,
  useFixtureGitEnvironment,
} from "../../services/test/fixtures/gitRepoFixture.js";

const TEN = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);

test("Pick hunks and the cherry-pick dry run start from a commit in the graph", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-git-graph-panes-");
  const repo = await initRepo(`${temp.path}/repo`);
  await commitFiles(repo, "base", { "a.txt": `${TEN.join("\n")}\n` });
  await git(repo, "switch", "-q", "-c", "feature");
  const edited = [...TEN];
  edited[0] = "line 1 changed";
  edited[9] = "line 10 changed";
  await commitFiles(repo, "edit both ends", { "a.txt": `${edited.join("\n")}\n` });
  await commitFiles(repo, "add notes", { "notes.txt": "notes\n" });
  await git(repo, "switch", "-q", "main");
  const identity = "ssh:fixture";
  const service = createGitService();
  const checked = new Proxy(service, {
    get(target, method: keyof typeof service) {
      const original = target[method];
      if (typeof original !== "function") return original;
      return (request: { workspaceIdentity?: string }) => {
        assert.equal(request.workspaceIdentity, identity, String(method));
        return Reflect.apply(original, target, [request]);
      };
    },
  });
  const ui = await mountGitGraph(checked, repo, identity);
  const { body, text, settle, click, clickElement, confirmNext } = ui;
  const row = (subject: string) =>
    [...body().querySelectorAll("section button")].find((entry) => entry.textContent?.includes(subject)) as HTMLButtonElement;
  try {
    await settle(() => ui.graphSubjects().includes("edit both ends"), "graph");

    // Pick only the first hunk of "edit both ends" into a new commit on main.
    await clickElement(row("edit both ends"));
    const action = (label: string) =>
      [...body().querySelectorAll('[aria-label="Commit actions"] button')].find((entry) => entry.textContent === label)!;
    await settle(() => Boolean(action("Pick hunks")), "commit actions");
    await clickElement(action("Pick hunks"));
    await settle(() => Boolean(body().querySelector('[aria-label="Pick a.txt hunk at line 1"]')), "hunks");
    assert.ok(body().querySelector('[aria-label="Pick a.txt hunk at line 7"]'), "the second hunk is listed");
    await clickElement(body().querySelector('[aria-label="Pick a.txt hunk at line 1"]')!);
    await click("Commit 1 selected hunk");
    await confirmNext("git-hunk-pick-confirm");
    await settle(() => /Created [0-9a-f]{7} with 1 hunk\./u.test(text()), "picked");
    const content = await readFile(join(repo, "a.txt"), "utf8");
    assert.match(content, /^line 1 changed\n/u);
    assert.match(content, /\nline 10\n$/u);

    // Preview a cherry-pick of "add notes" in memory, then apply it.
    await click("Commit graph");
    await settle(() => ui.graphSubjects().includes("add notes"), "graph again");
    await clickElement(row("add notes"));
    await settle(() => Boolean(action("Preview cherry-pick")), "commit actions again");
    await clickElement(action("Preview cherry-pick"));
    await settle(() => (ui.input("Commits to cherry-pick")?.value ?? "").length === 40, "commit filled in");
    const before = await git(repo, "rev-parse", "HEAD");
    await click("Preview cherry-pick");
    await settle(() => body().querySelector('[data-testid="git-cherry-pick-result"]')?.getAttribute("data-status") === "clean", "clean preview");
    assert.equal(await git(repo, "rev-parse", "HEAD"), before, "the dry run does not move HEAD");
    await clickElement(
      [...body().querySelectorAll('section[aria-label="Cherry-pick preview"] button')].find((entry) => entry.textContent === "Cherry-pick")!,
    );
    await confirmNext("git-cherry-pick-confirm");
    await settle(() => /Cherry-picked 1 commit/u.test(text()), "cherry-pick notice");
    assert.equal((await log(repo))[0], "add notes");
    assert.match(await git(repo, "for-each-ref", "--format=%(refname)", "refs/orvlet/backups/"), /refs\/orvlet\/backups\/cherry-pick-/u);
  } finally {
    await ui.unmount();
    restoreEnv();
    await temp.cleanup();
  }
});

const FAKE_GH = `#!/bin/sh
echo "gh $*" >> "$FAKE_GH_DIR/calls.log"
case "$1" in
  auth) if [ "$2" = "status" ]; then echo "Logged in to github.com account fixture"; exit 0; fi
        if [ "$2" = "token" ]; then echo "fixture-only"; exit 0; fi ;;
  --version) echo "gh version 2.0.0 (fake)"; exit 0 ;;
  pr) if [ "$2" = "list" ]; then
        case "$*" in
          *--state=merged*) cat "$FAKE_GH_DIR/merged.json" ;;
          *) cat "$FAKE_GH_DIR/open.json" ;;
        esac
        exit 0
      fi ;;
esac
echo "unexpected: $*" >&2; exit 2
`;

function ghPr(number: number, title: string, state: string) {
  return {
    number,
    title,
    state,
    isDraft: false,
    url: `https://github.com/acme/widgets/pull/${number}`,
    baseRefName: "main",
    headRefName: `topic-${number}`,
    headRefOid: "a".repeat(40),
    author: { login: "dev" },
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    updatedAt: "2026-09-01T10:00:00Z",
  };
}

test("the Pull requests view lists the project's pull requests through gh and switches state", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-git-graph-prs-");
  const repo = await initRepo(`${temp.path}/repo`);
  await commitFiles(repo, "base", { "a.txt": "a\n" });
  await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
  const bin = join(temp.path, "bin");
  const ghDir = join(temp.path, "gh");
  await mkdir(bin);
  await mkdir(ghDir);
  await writeFile(join(bin, "gh"), FAKE_GH);
  await chmod(join(bin, "gh"), 0o755);
  await writeFile(join(ghDir, "open.json"), JSON.stringify([ghPr(12, "Add the parser", "OPEN"), ghPr(9, "Fix the docs", "OPEN")]));
  await writeFile(join(ghDir, "merged.json"), JSON.stringify([ghPr(3, "Initial import", "MERGED")]));
  const { githubService, forgeService } = gitGraphGitHubFixture(bin, ghDir);
  const ui = await mountGitGraph(createGitService({ githubService, forgeService }), repo);
  const { body, text, settle, click } = ui;
  try {
    await click("Pull requests");
    await settle(() => body().querySelectorAll("[data-pull-request]").length === 2, "open list");
    assert.match(text(), /#12Add the parser/u);
    assert.match(text(), /review required/u);
    assert.equal([...body().querySelectorAll("button")].filter((entry) => entry.textContent === "Check out…").length, 2);
    await click("Merged");
    await settle(() => body().querySelector('[data-pull-request="3"]') !== null, "merged list");
    assert.equal(body().querySelectorAll("[data-pull-request]").length, 1);
    const calls = (await readFile(join(ghDir, "calls.log"), "utf8")).trim().split("\n");
    for (const call of calls) assert.match(call, /^gh (--version|auth status --hostname github\.com|auth token --hostname github\.com( --user \S+)?|pr list --repo=github\.com\/acme\/widgets --state=(open|merged) --limit=100 --json=\S+)$/u);
  } finally {
    await ui.unmount();
    restoreEnv();
    await temp.cleanup();
  }
});

test("the Submodules and LFS views show the repository's real submodule and tracked patterns", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-git-graph-sub-");
  const library = await initRepo(`${temp.path}/library`);
  await commitFiles(library, "library", { "lib.txt": "lib\n" });
  const repo = await initRepo(`${temp.path}/repo`);
  await commitFiles(repo, "base", { "a.txt": "a\n", ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n" });
  await git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/library");
  await git(repo, "commit", "-q", "-m", "add submodule");
  const ui = await mountGitGraph(createGitService(), repo);
  const { settle, click, text } = ui;
  try {
    await click("Submodules");
    await settle(() => /vendor\/library/u.test(text()), "submodule listed");
    await click("LFS");
    await settle(() => /\*\.bin/u.test(text()), "tracked pattern listed");
  } finally {
    await ui.unmount();
    restoreEnv();
    await temp.cleanup();
  }
});

test("Split changes proposes commits with the model, lets the user move a file and creates the commits", async () => {
  const restoreEnv = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-git-graph-split-");
  const repo = await initRepo(`${temp.path}/repo`);
  await commitFiles(repo, "initial", { "a.ts": "a\n", "README.md": "# r\n" });
  await writeFile(join(repo, "a.ts"), "a2\n");
  await writeFile(join(repo, "b.ts"), "b\n");
  await writeFile(join(repo, "README.md"), "# r2\n");
  const { GitCommitMessageGenerator } = await import("../../services/src/git/gitCommitMessageGenerator.js");
  const answer = JSON.stringify({
    commits: [
      { message: "feat: change a and b", files: ["a.ts", "b.ts"] },
      { message: "docs: update the readme", files: ["README.md"] },
    ],
  });
  const generator = new GitCommitMessageGenerator({
    currentModelProvider: { readCurrentModel: async () => ({ providerId: "scripted", modelId: "m" }) },
    textGenerator: { generateText: async (params) => ({ text: answer, selection: params.selection }) },
  });
  const ui = await mountGitGraph(createGitService({ commitMessageGenerator: generator }), repo);
  const { body, text, settle, click, clickElement, chooseSelect, confirmNext } = ui;
  try {
    await click("Split changes");
    await click("Propose commits");
    await settle(() => body().querySelectorAll("[data-split-commit]").length === 2, "plan");
    // Move b.ts into the docs commit, then create the commits.
    await chooseSelect(body().querySelector('[aria-label="Commit for b.ts"]')!, "Commit 2");
    await settle(() => (body().querySelector('[data-split-commit="1"]')?.textContent ?? "").includes("b.ts"), "moved");
    await clickElement([...body().querySelectorAll("button")].find((entry) => entry.textContent === "Create 2 commits")!);
    await confirmNext("git-commit-split-confirm");
    await settle(() => body().querySelector('[data-testid="git-commit-split-result"]')?.getAttribute("data-status") === "committed", `result ${text()}`);
    assert.deepEqual(await log(repo), ["docs: update the readme", "feat: change a and b", "initial"]);
    assert.deepEqual((await git(repo, "show", "--name-only", "--format=", "HEAD")).split("\n").sort(), ["README.md", "b.ts"]);
    assert.equal(await git(repo, "status", "--porcelain"), "");
  } finally {
    await ui.unmount();
    restoreEnv();
    await temp.cleanup();
  }
});

test("branch switch assistance reads changes and Git identity from the selected workspace", async () => {
  const { buildGitBranchSwitchAssistState } = await import("../src/git-branch-switcher/switchAssist.js");
  const scope = { workspacePath: "/same", workspaceIdentity: "remote:ssh:fixture:/same" };
  const requests: unknown[] = [];
  await buildGitBranchSwitchAssistState({
    ...scope,
    gitService: {
      getChanges: async (request: unknown) => { requests.push(request); return []; },
      getIdentity: async (request: unknown) => { requests.push(request); return null; },
    } as never,
    result: { branchName: "feature", summary: { branchName: "main" }, issues: [{ code: "tracked-changes-would-be-overwritten" }] } as never,
  });
  assert.deepEqual(requests, [{ ...scope, sourceId: "unstaged" }, { ...scope, sourceId: "staged" }, scope]);
});
