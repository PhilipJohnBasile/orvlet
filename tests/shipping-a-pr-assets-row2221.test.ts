// Run with: pnpm exec tsx --test tests/shipping-a-pr-assets-row2221.test.ts
// specs/shipping-a-pr-skill.md (row 2221): review-assets ref plus targeted PR body edit, no real remote.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { SKILL_DIR, git, makeFakeGh, makeRepoWithBareRemote } from "./shipping-a-pr-fixtures.ts";

const exec = promisify(execFile);
const SCRIPT = join(SKILL_DIR, "scripts", "pr-assets.mjs");
const REPO = "acme/widgets";
const BODY = "## Summary\n\nChanges the toolbar.\n\n- [x] reviewer note added by a human\n\n## Testing\n\n`pnpm test` passed.\n";

function setup() {
  const repo = makeRepoWithBareRemote();
  git(repo.work, "checkout", "-b", "feature");
  writeFileSync(join(repo.work, "ui.txt"), "ui\n");
  git(repo.work, "add", "ui.txt");
  git(repo.work, "commit", "-m", "feature");
  git(repo.work, "push", "-u", "origin", "feature");
  const gh = makeFakeGh({ views: [{ number: 7 }], checks: [[]], body: BODY, repo: REPO });
  const png = (name: string, bytes: string) => {
    const path = join(repo.root, name);
    writeFileSync(path, Buffer.from(bytes));
    return path;
  };
  return { ...repo, gh, png };
}

async function ship(s: ReturnType<typeof setup>, scenario: string, before: string, after: string) {
  try {
    const { stdout } = await exec("node", [SCRIPT, "--pr", "7", "--scenario", scenario, "--before", before, "--after", after, "--gh", s.gh.bin], { cwd: s.work, env: s.gh.env });
    return { code: 0, out: JSON.parse(stdout) };
  } catch (error) {
    const failure = error as { code: number; stderr: string };
    return { code: failure.code, out: { error: failure.stderr } };
  }
}

test("row 2221: first run pushes an orphan ref, leaves the tree alone and patches only the screenshot block", async () => {
  const s = setup();
  const head = git(s.work, "rev-parse", "HEAD");
  const branchRemote = git(s.remote, "rev-parse", "refs/heads/feature");
  const { code, out } = await ship(s, "Toolbar layout", s.png("b.png", "before-pixels"), s.png("a.png", "after-pixels"));
  assert.equal(code, 0);
  assert.equal(out.orphan, true);
  assert.deepEqual(out.paths, ["pr-7/toolbar-layout/before.png", "pr-7/toolbar-layout/after.png"]);

  assert.equal(git(s.remote, "rev-parse", "refs/heads/review-assets"), out.commit);
  assert.equal(git(s.remote, "rev-list", "--parents", "-n", "1", out.commit), out.commit, "commit has no parents");
  assert.throws(() => git(s.remote, "merge-base", out.commit, "refs/heads/main"), "no history shared with main");
  assert.equal(git(s.remote, "show", `${out.commit}:pr-7/toolbar-layout/after.png`), "after-pixels");
  assert.equal(git(s.work, "rev-parse", "HEAD"), head);
  assert.equal(git(s.work, "status", "--porcelain"), "");
  assert.equal(git(s.remote, "rev-parse", "refs/heads/feature"), branchRemote, "PR branch is untouched");
  assert.equal(git(s.remote, "diff", "--name-only", "refs/heads/main", "refs/heads/feature"), "ui.txt", "no images in the PR diff");

  const body = s.gh.state().body as string;
  assert.ok(body.startsWith(BODY), "existing body kept byte for byte");
  assert.equal(out.bodyEdited, true);
  assert.ok(body.includes(`https://github.com/${REPO}/blob/${out.commit}/pr-7/toolbar-layout/before.png?raw=true`));
  assert.ok(body.includes(`https://github.com/${REPO}/blob/${out.commit}/pr-7/toolbar-layout/after.png?raw=true`));
  assert.doesNotMatch(body, /review-assets\/|blob\/review-assets/u, "never a branch-name URL");
  assert.deepEqual(s.gh.calls().filter((c) => c[0] === "pr" && c[1] === "edit").length, 1);
});

test("row 2221: rerun replaces only its block, a new scenario appends, earlier commits stay reachable", async () => {
  const s = setup();
  const first = await ship(s, "Toolbar layout", s.png("b.png", "b1"), s.png("a.png", "a1"));
  const other = await ship(s, "Settings page", s.png("b2.png", "b2"), s.png("a2.png", "a2"));
  assert.equal(other.out.orphan, false, "ref already existed, so it grows");
  assert.equal(git(s.remote, "merge-base", "--is-ancestor", first.out.commit, other.out.commit) ?? "", "");
  assert.equal(git(s.remote, "show", `${other.out.commit}:pr-7/toolbar-layout/before.png`), "b1", "earlier assets stay");

  const humanEdit = (s.gh.state().body as string).replace("Changes the toolbar.", "Changes the toolbar. (edited by a reviewer)");
  writeFileSync(join(s.gh.dir, "state.json"), JSON.stringify({ ...s.gh.state(), views: [{ number: 7 }], checks: [[]], repo: REPO, body: humanEdit }));
  const redo = await ship(s, "Toolbar layout", s.png("b3.png", "b3"), s.png("a3.png", "a3"));
  const body = s.gh.state().body as string;
  assert.ok(body.includes("(edited by a reviewer)"), "text edited since is preserved");
  assert.equal(body.split("orvlet-review-assets:toolbar-layout:start").length, 2, "one block for the scenario");
  assert.ok(body.includes(redo.out.commit));
  assert.ok(body.includes(other.out.commit), "other scenario block untouched");
  assert.ok(!body.includes(first.out.commit), "old pinned URL for this scenario replaced");
  assert.equal(git(s.remote, "show", `${first.out.commit}:pr-7/toolbar-layout/after.png`), "a1", "old commit still resolves");
});

test("row 2221: identical capture and body means no body edit", async () => {
  const s = setup();
  const before = s.png("b.png", "b");
  const after = s.png("a.png", "a");
  await ship(s, "Same", before, after);
  const edits = () => s.gh.calls().filter((c) => c[0] === "pr" && c[1] === "edit").length;
  assert.equal(edits(), 1);
  const again = await ship(s, "Same", before, after);
  assert.equal(again.out.bodyEdited, false);
  assert.equal(edits(), 1);
  assert.equal(git(s.remote, "rev-list", "--count", "refs/heads/review-assets"), "1", "no empty commit is added");
});

test("row 2221: missing or non-image input fails before anything is pushed", async () => {
  const s = setup();
  const missing = await ship(s, "x", join(s.root, "nope.png"), s.png("a.png", "a"));
  assert.notEqual(missing.code, 0);
  const notImage = await ship(s, "x", s.png("b.txt", "b"), s.png("a.png", "a"));
  assert.notEqual(notImage.code, 0);
  assert.equal(git(s.remote, "branch", "--list", "review-assets"), "");
  assert.equal(s.gh.calls().length, 0);
});

test("row 2221: screenshots.md carries the procedure", () => {
  const doc = readFileSync(join(SKILL_DIR, "screenshots.md"), "utf8");
  for (const phrase of ["same screen", "orphan", "byte for byte", "commit-pinned", "review-assets"]) assert.ok(doc.toLowerCase().includes(phrase.toLowerCase()), phrase);
  assert.match(readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8"), /screenshots\.md/u);
});
