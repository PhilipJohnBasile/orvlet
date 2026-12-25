// The managed prepare-commit-msg hook (specs/git-agent-policy.md, "Commit co-author trailer").
// Commits an agent makes through the Bash tool get a `Co-authored-by` trailer without changing the
// repository: the command runs with `core.hooksPath` pointing at a private directory of small
// scripts. Each script adds the trailer (prepare-commit-msg only) and then runs the repository's
// own hook of the same name, so existing hooks keep working. Nothing is written in the repository.
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionEnvOverlay } from "@orvlet/contracts";

/** Client-side hooks the managed directory forwards. Hooks that change Git's behavior merely by existing are left out. */
export const FORWARDED_GIT_HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-auto-gc",
  "post-rewrite",
] as const;

export const COMMIT_TRAILER_ENV = "ORVLET_COMMIT_TRAILER";
const SCRIPT_VERSION = "v1";

/** The script for one hook. Plain POSIX sh; the trailer arrives in an environment variable, never in the script text. */
export function managedHookScript(hook: string): string {
  const trailer =
    hook === "prepare-commit-msg"
      ? `if [ -n "$${COMMIT_TRAILER_ENV}" ] && [ -n "$1" ] && [ "$2" != "merge" ]; then
  git interpret-trailers --in-place --if-exists addIfDifferent --trailer "$${COMMIT_TRAILER_ENV}" "$1" || true
fi
`
      : "";
  return `#!/bin/sh
# Managed by Orvlet (${SCRIPT_VERSION}). Adds the agent co-author trailer, then runs the repository's own hook.
${trailer}original=$(env -u GIT_CONFIG_COUNT git rev-parse --git-path hooks 2>/dev/null)
if [ -n "$original" ] && [ -x "$original/${hook}" ]; then
  exec "$original/${hook}" "$@"
fi
exit 0
`;
}

function hooksDirectory(): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return join(tmpdir(), `orvlet-managed-git-hooks-${uid}-${SCRIPT_VERSION}`);
}

const prepared = new Map<string, Promise<string | undefined>>();

/** Writes (or verifies) the managed hook directory and returns its path; undefined when it cannot be prepared. */
export function ensureManagedGitHooks(directory = hooksDirectory()): Promise<string | undefined> {
  let entry = prepared.get(directory);
  if (!entry) {
    entry = (async () => {
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        for (const hook of FORWARDED_GIT_HOOKS) {
          const path = join(directory, hook);
          const script = managedHookScript(hook);
          const existing = await readFile(path, "utf8").catch(() => undefined);
          if (existing !== script) await writeFile(path, script, { mode: 0o700 });
          await chmod(path, 0o700);
        }
        return directory;
      } catch {
        return undefined;
      }
    })();
    prepared.set(directory, entry);
  }
  return entry;
}

/** The index to use for one more `GIT_CONFIG_*` pair given the inherited environment. */
function nextGitConfigIndex(env: NodeJS.ProcessEnv): number {
  const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "", 10);
  return Number.isInteger(count) && count >= 0 && count < 100 ? count : 0;
}

/**
 * The environment overlay that turns the managed hooks on for one command, or undefined when the
 * policy has no trailer, the platform has no POSIX shell, or the directory could not be prepared.
 */
export async function managedGitHookEnvironment(
  trailer: string | undefined,
  options: { directory?: string; inheritedEnv?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<ExecutionEnvOverlay | undefined> {
  if (!trailer || (options.platform ?? process.platform) === "win32") return undefined;
  const directory = await ensureManagedGitHooks(options.directory);
  if (!directory) return undefined;
  const index = nextGitConfigIndex(options.inheritedEnv ?? process.env);
  return {
    set: {
      GIT_CONFIG_COUNT: String(index + 1),
      [`GIT_CONFIG_KEY_${index}`]: "core.hooksPath",
      [`GIT_CONFIG_VALUE_${index}`]: directory,
      [COMMIT_TRAILER_ENV]: trailer,
    },
  };
}
