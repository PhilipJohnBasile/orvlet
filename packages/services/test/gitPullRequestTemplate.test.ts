// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { generatePullRequestDescription } from "../src/git/gitPullRequestDescription.js";
import { buildGithubCompareUrl, PULL_REQUEST_TEMPLATE_PATHS, readPullRequestTemplate } from "../src/git/gitPullRequestTemplate.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout;

test("repository template is read from HEAD and shapes the prompt", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-prt-")));
  try {
    await git(dir, "init", "-q", "-b", "main");
    await git(dir, "config", "user.name", "Test");
    await git(dir, "config", "user.email", "test@example.invalid");
    await git(dir, "config", "commit.gpgsign", "false");
    await writeFile(join(dir, "a.txt"), "a\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-q", "-m", "initial");
    const provider = createGitCommandProvider();
    assert.equal(await readPullRequestTemplate(provider, dir), null);

    await git(dir, "switch", "-q", "-c", "feature");
    await mkdir(join(dir, ".github"));
    await writeFile(join(dir, ".github", "pull_request_template.md"), "## Summary\n\n- [ ] Tests run\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-q", "-m", "Add template");
    const template = await readPullRequestTemplate(provider, dir);
    assert.equal(template?.path, ".github/pull_request_template.md");

    const prompts: string[] = [];
    const model = {
      resolveCurrentModel: async () => ({ providerId: "local", modelId: "fake" }),
      complete: async ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        return "Title: T\n\n## Summary\n- [ ] Tests run";
      },
    };
    const used = await generatePullRequestDescription({ git: provider, model, request: { workspacePath: dir } });
    assert.equal(used.templatePath, ".github/pull_request_template.md");
    assert.ok(prompts[0]?.includes("<<<TEMPLATE"));
    assert.ok(prompts[0]?.includes("- [ ] Tests run"));
    assert.ok(prompts[0]?.includes("tick a checklist item"));

    const skipped = await generatePullRequestDescription({
      git: provider,
      model,
      request: { workspacePath: dir, useTemplate: false },
    });
    assert.equal(skipped.templatePath, null);
    assert.ok(!prompts[1]?.includes("<<<TEMPLATE"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("row3305: .forgejo/ and .gitea/ PR templates resolve in priority order and ignore committed symlinks", async () => {
  assert.deepEqual(PULL_REQUEST_TEMPLATE_PATHS.slice(0, 6), [
    ".forgejo/PULL_REQUEST_TEMPLATE.md",
    ".forgejo/pull_request_template.md",
    ".gitea/PULL_REQUEST_TEMPLATE.md",
    ".gitea/pull_request_template.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".github/pull_request_template.md",
  ]);

  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-prt-forgejo-")));
  try {
    await git(dir, "init", "-q", "-b", "main");
    await git(dir, "config", "user.name", "Test");
    await git(dir, "config", "user.email", "test@example.invalid");
    await git(dir, "config", "commit.gpgsign", "false");
    const provider = createGitCommandProvider();

    await mkdir(join(dir, ".github"), { recursive: true });
    await mkdir(join(dir, ".gitea"), { recursive: true });
    await writeFile(join(dir, ".github", "PULL_REQUEST_TEMPLATE.md"), "## GitHub Template\n");
    await writeFile(join(dir, ".gitea", "pull_request_template.md"), "## Gitea Template\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-q", "-m", "gitea + github");

    const giteaMatch = await readPullRequestTemplate(provider, dir);
    assert.equal(giteaMatch?.path, ".gitea/pull_request_template.md");
    assert.equal(giteaMatch?.text, "## Gitea Template");

    // A committed symlink at .forgejo/PULL_REQUEST_TEMPLATE.md (mode 120000) must NOT be followed!
    await mkdir(join(dir, ".forgejo"), { recursive: true });
    await writeFile(join(dir, "secret.txt"), "DO NOT INCLUDE\n");
    await symlink("../secret.txt", join(dir, ".forgejo", "PULL_REQUEST_TEMPLATE.md"));
    await git(dir, "add", ".");
    await git(dir, "commit", "-q", "-m", "add symlink template");

    const afterSymlink = await readPullRequestTemplate(provider, dir);
    assert.equal(afterSymlink?.path, ".gitea/pull_request_template.md");

    // Replacing with a real regular blob in .forgejo/ takes top priority.
    await rm(join(dir, ".forgejo", "PULL_REQUEST_TEMPLATE.md"));
    await writeFile(join(dir, ".forgejo", "PULL_REQUEST_TEMPLATE.md"), "## Forgejo Template\n");
    await git(dir, "add", ".");
    await git(dir, "commit", "-q", "-m", "real forgejo template");

    const forgejoMatch = await readPullRequestTemplate(provider, dir);
    assert.equal(forgejoMatch?.path, ".forgejo/PULL_REQUEST_TEMPLATE.md");
    assert.equal(forgejoMatch?.text, "## Forgejo Template");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compare URL is prefilled for GitHub remotes only", () => {
  const input = { baseRef: "main", headRef: "feat/x", title: "A & B", body: "Body\nline" };
  for (const remoteUrl of ["https://github.com/o/r.git", "git@github.com:o/r.git", "ssh://git@github.com/o/r"]) {
    const url = buildGithubCompareUrl({ ...input, remoteUrl });
    assert.equal(url, "https://github.com/o/r/compare/main...feat%2Fx?expand=1&title=A%20%26%20B&body=Body%0Aline");
  }
  assert.equal(buildGithubCompareUrl({ ...input, remoteUrl: "https://example.com/o/r.git" }), null);
});
