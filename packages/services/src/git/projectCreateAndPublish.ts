// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// New project from nothing and publishing a local repository (row 3038, specs/project-create-and-publish.md).
// Runs on the Host that owns the folder, with argument arrays. Creating a hosted repository is a write on the
// person's own hosting account: it happens only with `confirmed: true` and the person's own `gh` sign-in.
import { access, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  newProjectSlug,
  validateNewProjectName,
  type GitCreateProjectRequest,
  type GitCreateProjectResult,
  type GitHubResult,
  type GitPublishRepositoryRequest,
  type GitPublishRepositoryResult,
} from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

export interface PublishForge {
  createPrivateRepository(request: { workspacePath: string; name: string; description?: string }): Promise<GitHubResult<{ url: string }>>;
}

const exists = (path: string) => access(path).then(() => true, () => false);
const FIRST_BRANCH = "main";

/** A deterministic monogram icon: the project's first letter on a colour taken from the name. */
export function projectIconSvg(name: string): string {
  const letter = (name.trim()[0] ?? "P").toUpperCase();
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="${letter}"><rect width="64" height="64" rx="14" fill="hsl(${hash} 55% 42%)"/><text x="32" y="43" font-family="system-ui, sans-serif" font-size="32" font-weight="600" text-anchor="middle" fill="#fff">${letter}</text></svg>\n`;
}

async function gitOut(git: GitCommandProvider, cwd: string, args: string[], extra: { userAction?: boolean } = {}) {
  const result = await git.run({ cwd, args, ...(extra.userAction ? { trust: "user-action" as const, workspace: { workspacePath: cwd } } : { trust: "internal-write" as const }) });
  return { ok: result.exitCode === 0 && !result.timedOut, out: result.stdout.trim(), error: (result.stderr || result.stdout).trim() };
}

/**
 * Creates `<projectsRoot>/<slug>` with a README, an icon and one commit. Refuses a name whose folder exists.
 * With no Git identity configured the commit uses a local placeholder author (`Orvlet`), for this commit only.
 */
export async function createProjectFromNothing(
  git: GitCommandProvider,
  projectsRoot: string,
  request: GitCreateProjectRequest,
  forge?: PublishForge,
): Promise<GitCreateProjectResult> {
  const problem = validateNewProjectName(request.name);
  if (problem) throw new Error(problem);
  const name = request.name.trim();
  const slug = newProjectSlug(name);
  const path = join(projectsRoot, slug);
  await mkdir(projectsRoot, { recursive: true });
  if (await exists(path)) throw new Error(`A project folder named ${slug} already exists.`);
  await mkdir(path);
  try {
    await mkdir(join(path, ".orvlet"));
    await writeFile(join(path, "README.md"), `# ${name}\n\nCreated with Orvlet.\n`);
    await writeFile(join(path, ".orvlet", "icon.svg"), projectIconSvg(name));
    const init = await gitOut(git, path, ["init", "--quiet", `--initial-branch=${FIRST_BRANCH}`]);
    if (!init.ok) throw new Error(`git init failed: ${init.error}`);
    const add = await gitOut(git, path, ["add", "--", "README.md", ".orvlet/icon.svg"]);
    if (!add.ok) throw new Error(`git add failed: ${add.error}`);
    const hasIdentity = (await gitOut(git, path, ["config", "user.name"])).out !== "" && (await gitOut(git, path, ["config", "user.email"])).out !== "";
    const identity = hasIdentity ? [] : ["-c", "user.name=Orvlet", "-c", "user.email=orvlet@localhost.invalid"];
    const commit = await gitOut(git, path, [...identity, "commit", "--quiet", "-m", "Create project"]);
    if (!commit.ok) throw new Error(`The first commit failed: ${commit.error}`);
    const head = await gitOut(git, path, ["rev-parse", "HEAD"]);
    const result: GitCreateProjectResult = { path, branch: FIRST_BRANCH, commit: head.out, files: ["README.md", ".orvlet/icon.svg"] };
    if (request.publish?.confirmed === true && forge) {
      result.published = await publishRepository(git, forge, { workspacePath: path, name: slug, confirmed: true });
    }
    return result;
  } catch (error) {
    // Only the folder this call created is removed, and only when the project could not be made.
    if (!(await exists(join(path, ".git"))) || (await gitOut(git, path, ["rev-parse", "HEAD"])).ok === false) await rm(path, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Publishes an existing local repository: creates the private hosted repository, adds it as `origin` and pushes the
 * current branch. A repository with no commits gets the remote created and added first and nothing is pushed.
 * A repository that already has a remote is refused. Nothing is retried; each step's failure names the step.
 */
export async function publishRepository(git: GitCommandProvider, forge: PublishForge, request: GitPublishRepositoryRequest): Promise<GitPublishRepositoryResult> {
  if (request.confirmed !== true) throw new Error("Creating a hosted repository needs your confirmation.");
  if (request.workspaceIdentity?.trim()) throw new Error("Publishing is available for local folders only.");
  const cwd = request.workspacePath;
  if (!(await stat(cwd).then((info) => info.isDirectory(), () => false))) throw new Error("This folder was not found.");
  const top = await gitOut(git, cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new Error("This folder is not a Git repository. Initialize it first.");
  const remotes = await gitOut(git, cwd, ["remote"]);
  if (remotes.out) throw new Error(`This repository already has a remote (${remotes.out.split("\n")[0]}).`);
  const name = (request.name?.trim() || newProjectSlug(cwd.split("/").pop() ?? "project")).replace(/ +/gu, "-");
  const created = await forge.createPrivateRepository({ workspacePath: cwd, name, ...(request.description ? { description: request.description } : {}) });
  if (!created.ok) throw new Error(`Could not create the hosted repository: ${created.error.message}`);
  const url = created.value.url;
  const added = await gitOut(git, cwd, ["remote", "add", "origin", url], { userAction: true });
  if (!added.ok) throw new Error(`The hosted repository was created at ${url}, but adding it as origin failed: ${added.error}`);
  const branch = (await gitOut(git, cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).out || null;
  const hasCommits = (await gitOut(git, cwd, ["rev-parse", "--verify", "--quiet", "HEAD"])).ok;
  if (!hasCommits || !branch) {
    return { state: "created-empty", url, remote: "origin", branch, message: `Created ${url} and added it as origin. Make a first commit, then push.` };
  }
  const pushed = await gitOut(git, cwd, ["push", "--set-upstream", "--", "origin", branch], { userAction: true });
  if (!pushed.ok) throw new Error(`The hosted repository was created at ${url} and added as origin, but the push failed: ${pushed.error}`);
  return { state: "pushed", url, remote: "origin", branch, message: `Created ${url}, added it as origin and pushed ${branch}.` };
}
