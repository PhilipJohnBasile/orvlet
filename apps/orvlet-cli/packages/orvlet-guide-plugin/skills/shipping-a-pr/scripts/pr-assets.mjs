#!/usr/bin/env node
// specs/shipping-a-pr-skill.md "Screenshots": publish before/after images to an orphan review-assets
// ref without touching the work tree or the PR branch, then patch only the screenshot block of the PR body.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const IMAGE_TYPES = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

async function exec(bin, args, { cwd, env, input } = {}) {
  const child = run(bin, args, { cwd, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  if (input !== undefined) child.child.stdin.end(input);
  return (await child).stdout.trim();
}

export function slug(text) {
  const value = text.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  if (!value) throw new Error("scenario name has no usable characters");
  return value;
}

export function pinnedUrl(repo, sha, path) {
  return `https://github.com/${repo}/blob/${sha}/${path.split("/").map(encodeURIComponent).join("/")}?raw=true`;
}

export function screenshotBlock(name, before, after) {
  const id = slug(name);
  return [
    `<!-- orvlet-review-assets:${id}:start -->`,
    `**${name}**`,
    "",
    "| Before | After |",
    "| --- | --- |",
    `| ![Before: ${name}](${before}) | ![After: ${name}](${after}) |`,
    `<!-- orvlet-review-assets:${id}:end -->`,
  ].join("\n");
}

// Replace only this scenario's block when it exists; otherwise append. Every other byte is preserved.
export function patchBody(body, name, block) {
  const id = slug(name);
  const start = `<!-- orvlet-review-assets:${id}:start -->`;
  const end = `<!-- orvlet-review-assets:${id}:end -->`;
  const from = body.indexOf(start);
  const to = body.indexOf(end);
  if (from !== -1 && to > from) return body.slice(0, from) + block + body.slice(to + end.length);
  const separator = body === "" ? "" : body.endsWith("\n\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n";
  return `${body}${separator}${block}\n`;
}

async function publish({ cwd, remote, ref, files, message }) {
  const gitDir = await exec("git", ["rev-parse", "--absolute-git-dir"], { cwd });
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-review-assets-"));
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const known = await exec("git", ["ls-remote", remote, `refs/heads/${ref}`], { cwd });
      let parent = null;
      if (known) {
        await exec("git", ["fetch", "--no-tags", remote, `+refs/heads/${ref}:refs/orvlet/review-assets/${ref}`], { cwd });
        parent = await exec("git", ["rev-parse", `refs/orvlet/review-assets/${ref}`], { cwd });
        await exec("git", ["read-tree", parent], { cwd, env });
      } else if (existsSync(env.GIT_INDEX_FILE)) await rm(env.GIT_INDEX_FILE);
      for (const file of files) {
        const blob = await exec("git", ["hash-object", "-w", "--", file.source], { cwd });
        await exec("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},${file.path}`], { cwd, env });
      }
      const tree = await exec("git", ["write-tree"], { cwd, env });
      if (parent && (await exec("git", ["rev-parse", `${parent}^{tree}`], { cwd })) === tree) return { commit: parent, orphan: false, gitDir, unchanged: true };
      const commit = await exec("git", ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], {
        cwd,
        env: { GIT_AUTHOR_NAME: "Orvlet", GIT_AUTHOR_EMAIL: "orvlet@localhost", GIT_COMMITTER_NAME: "Orvlet", GIT_COMMITTER_EMAIL: "orvlet@localhost" },
      });
      try {
        await exec("git", ["push", remote, `${commit}:refs/heads/${ref}`], { cwd });
        return { commit, orphan: parent === null, gitDir };
      } catch (error) {
        if (attempt === 1) throw error;
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  throw new Error("unreachable");
}

export async function shipAssets({ cwd, pr, scenario, before, after, remote = "origin", ref = "review-assets", repo, gh = "gh" }) {
  for (const file of [before, after]) {
    if (!existsSync(file)) throw new Error(`missing image: ${file}`);
    if (!IMAGE_TYPES.has(extname(file).toLowerCase())) throw new Error(`not an image type: ${file}`);
  }
  if (basename(before) === basename(after) && before === after) throw new Error("before and after are the same file");
  const id = slug(scenario);
  const dir = `pr-${pr}/${id}`;
  const files = [
    { source: before, path: `${dir}/before${extname(before).toLowerCase()}` },
    { source: after, path: `${dir}/after${extname(after).toLowerCase()}` },
  ];
  const published = await publish({ cwd, remote, ref, files, message: `Review assets for PR ${pr}: ${scenario}` });
  const nameWithOwner = repo ?? JSON.parse(await exec(gh, ["repo", "view", "--json", "nameWithOwner"], { cwd })).nameWithOwner;
  const urls = { before: pinnedUrl(nameWithOwner, published.commit, files[0].path), after: pinnedUrl(nameWithOwner, published.commit, files[1].path) };
  const current = JSON.parse(await exec(gh, ["pr", "view", String(pr), "--json", "body"], { cwd })).body ?? "";
  const next = patchBody(current, scenario, screenshotBlock(scenario, urls.before, urls.after));
  let edited = false;
  if (next !== current) {
    const scratch = await mkdtemp(join(tmpdir(), "orvlet-pr-body-"));
    try {
      const bodyFile = join(scratch, "body.md");
      await writeFile(bodyFile, next);
      await exec(gh, ["pr", "edit", String(pr), "--body-file", bodyFile], { cwd });
      edited = true;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  return { ref, commit: published.commit, orphan: published.orphan, paths: files.map((file) => file.path), urls, bodyEdited: edited };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const need = (name) => value(name) ?? (() => { throw new Error(`${name} is required`); })();
  try {
    const result = await shipAssets({ cwd: process.cwd(), pr: need("--pr"), scenario: need("--scenario"), before: need("--before"), after: need("--after"), remote: value("--remote"), ref: value("--ref"), repo: value("--repo"), gh: value("--gh") });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
