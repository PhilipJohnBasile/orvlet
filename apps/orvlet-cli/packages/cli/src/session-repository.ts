// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Which Git repository a session's folder belongs to, so the resume picker can filter by repository and
// treat the linked worktrees of one repository as a single group (specs/tui.md, "Resume picker").
// Read-only Git through the hardened runner at `read`; no network, one short command per folder.
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";

const GIT_TIMEOUT_MS = 5_000;
/** Distinct folders resolved for one picker; sessions in the rest keep their folder as their group. */
export const MAX_REPOSITORY_FOLDERS = 200;

export interface SessionRepository {
  /** The repository's shared Git folder (the same for the main checkout and every linked worktree). */
  key: string;
  /** The main checkout's folder name, for display. */
  name: string;
}

/** The repository a folder belongs to, or undefined when it is not inside one (or no longer exists). */
export async function resolveSessionRepository(directory: string): Promise<SessionRepository | undefined> {
  const result = await runHardenedGit(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    trust: "read",
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputBytes: 64 * 1024,
  }).catch(() => undefined);
  if (!result || result.abnormal || result.exitCode !== 0) return undefined;
  const common = result.stdout.trim();
  if (!common) return undefined;
  const key = await realpath(common).catch(() => common);
  // `<checkout>/.git` names its checkout; a bare repository names itself.
  return { key, name: basename(key) === ".git" ? basename(dirname(key)) : basename(key) };
}

/** Resolves each distinct folder once, a few at a time. */
export async function resolveSessionRepositories(
  directories: readonly string[],
  resolve: (directory: string) => Promise<SessionRepository | undefined> = resolveSessionRepository,
): Promise<Map<string, SessionRepository | undefined>> {
  const distinct = [...new Set(directories)].slice(0, MAX_REPOSITORY_FOLDERS);
  const found = new Map<string, SessionRepository | undefined>();
  let next = 0;
  const worker = async () => {
    while (next < distinct.length) {
      const directory = distinct[next++]!;
      found.set(directory, await resolve(directory));
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, distinct.length) }, worker));
  return found;
}
