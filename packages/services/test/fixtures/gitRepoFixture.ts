// Real temporary Git repositories for Host tests. Identity and configuration are fixed through the
// environment so the user's own Git configuration never influences a test.
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const FIXTURE_GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Fixture Author",
  GIT_AUTHOR_EMAIL: "author@example.invalid",
  GIT_COMMITTER_NAME: "Fixture Author",
  GIT_COMMITTER_EMAIL: "author@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

/** Applies the fixture identity to this process so Host-run Git commands use it too. */
export function useFixtureGitEnvironment(): () => void {
  const previous = new Map(Object.keys(FIXTURE_GIT_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, FIXTURE_GIT_ENV);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** Uses `content` as the global Git configuration of this test process and its fixture commands. */
export async function useFixtureGlobalConfig(directory: string, content: string): Promise<void> {
  const path = join(directory, "fixture.gitconfig");
  await writeFile(path, content, "utf8");
  FIXTURE_GIT_ENV.GIT_CONFIG_GLOBAL = path;
  process.env.GIT_CONFIG_GLOBAL = path;
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, env: { ...process.env, ...FIXTURE_GIT_ENV }, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

export async function gitFails(cwd: string, ...args: string[]): Promise<string> {
  try {
    await git(cwd, ...args);
  } catch (error) {
    return String((error as { stderr?: string }).stderr ?? error);
  }
  throw new Error(`git ${args.join(" ")} unexpectedly succeeded`);
}

export async function makeTempDir(prefix: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const path = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
}

export async function initRepo(path: string, branch = "main"): Promise<string> {
  await mkdir(path, { recursive: true });
  await git(path, "init", "-q", "-b", branch);
  return path;
}

export async function writeRepoFile(repo: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content, "utf8");
}

/** Writes files and commits them; returns the new commit id. */
export async function commitFiles(
  repo: string,
  message: string,
  files: Record<string, string>,
  options: { date?: string; author?: string } = {},
): Promise<string> {
  for (const [path, content] of Object.entries(files)) await writeRepoFile(repo, path, content);
  await git(repo, "add", "-A");
  const env = {
    ...process.env,
    ...FIXTURE_GIT_ENV,
    ...(options.date ? { GIT_AUTHOR_DATE: options.date, GIT_COMMITTER_DATE: options.date } : {}),
    ...(options.author ? { GIT_AUTHOR_NAME: options.author } : {}),
  };
  await exec("git", ["commit", "-q", "-m", message], { cwd: repo, env });
  return await git(repo, "rev-parse", "HEAD");
}

export async function log(repo: string, range = "HEAD"): Promise<string[]> {
  const output = await git(repo, "log", "--format=%s", range);
  return output ? output.split("\n") : [];
}
