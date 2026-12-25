// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Resolves Git-host issue scopes for a project, including fork + upstream scope detection
// through Orvlet's hardened GitCommandProvider (specs/unified-issues-hub.md).
import type { ForgeKind } from "@orvlet/shared";
import type {
  IssueProjectDescriptor,
  IssueProjectRemote,
  IssueTrackerBinding,
  IssueTrackerKind,
} from "@orvlet/shared/unified-issues";
import { detectForgeKind, forgeRepositoryPath, parseForgeRemote, type ForgeRemote } from "../git/forge/forgeRemote.js";
import type { GitCommandProvider } from "../git/providers/gitCommandProvider.js";

const MAX_REMOTES = 20;

const SUPPORTED_GIT_TRACKERS = new Set<IssueTrackerKind>([
  "github",
  "gitlab",
  "forgejo",
  "gitea",
  "azure-devops",
]);

function forgeKindToTracker(kind: ForgeKind | IssueTrackerKind | null): IssueTrackerKind | null {
  if (!kind) return null;
  return SUPPORTED_GIT_TRACKERS.has(kind as IssueTrackerKind) ? (kind as IssueTrackerKind) : null;
}

function scopeFromForgeRemote(tracker: IssueTrackerKind, remote: ForgeRemote): string {
  if (tracker === "azure-devops" && remote.azure) {
    return `${remote.azure.organization}/${remote.azure.project}`;
  }
  return forgeRepositoryPath(remote);
}

export async function readProjectGitRemotes(
  git: Pick<GitCommandProvider, "run">,
  project: Pick<IssueProjectDescriptor, "workspacePath" | "workspaceIdentity" | "remotes">,
): Promise<IssueProjectRemote[]> {
  if (project.remotes) return [...project.remotes];
  const result = await git
    .run({
      cwd: project.workspacePath,
      args: ["config", "--get-regexp", "^remote\\..+\\.url$"],
      timeoutMs: 5_000,
      maxOutputBytes: 64 * 1024,
      workspace: {
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      },
    })
    .catch(() => null);
  if (!result || result.exitCode !== 0) return [];
  const seen = new Set<string>();
  const remotes: IssueProjectRemote[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^remote\.(.+)\.url\s+(.+)$/u.exec(line.trim());
    if (!match) continue;
    const name = match[1]!.trim();
    const url = match[2]!.trim();
    if (!name || !url || seen.has(name)) continue;
    seen.add(name);
    remotes.push({ name, url });
    if (remotes.length >= MAX_REMOTES) break;
  }
  return remotes;
}

/**
 * Resolves Git-host tracker bindings for one project.
 * - Single `origin`: `role: "origin"`, `writable: true`.
 * - Fork (`origin` + distinct `upstream`): resolves BOTH scopes — `origin` as `role: "fork"`,
 *   `writable: true`, and `upstream` as `role: "upstream"`, `writable: false` (unless explicitly
 *   listed in `project.writableScopes`).
 * - Additional distinct remotes: `role: "remote"`, `writable: false` unless explicitly allowed.
 */
export async function resolveGitHostIssueBindings(
  project: IssueProjectDescriptor,
  options: {
    git?: Pick<GitCommandProvider, "run">;
    hostKindFor?: (host: string) => Promise<ForgeKind | null>;
  } = {},
): Promise<IssueTrackerBinding[]> {
  const remotes = project.remotes
    ? [...project.remotes]
    : options.git
      ? await readProjectGitRemotes(options.git, project)
      : [];
  if (remotes.length === 0) return [];

  const explicitWritable = new Set(
    (project.writableScopes ?? []).map((entry) => entry.trim().toLowerCase()),
  );

  // Order origin first, then upstream, then any remaining remotes in deterministic order.
  const ordered = [...remotes].sort((a, b) => {
    const rank = (name: string) => (name === "origin" ? 0 : name === "upstream" ? 1 : 2);
    return rank(a.name) - rank(b.name) || a.name.localeCompare(b.name);
  });

  const parsedEntries: Array<{
    remoteName: string;
    tracker: IssueTrackerKind;
    remote: ForgeRemote;
    scope: string;
    dedupeKey: string;
  }> = [];
  const seenScopes = new Set<string>();

  for (const entry of ordered) {
    const remote = parseForgeRemote(entry.url);
    if (!remote) continue;
    const override =
      entry.kindOverride && entry.kindOverride !== "linear"
        ? (entry.kindOverride as ForgeKind)
        : options.hostKindFor
          ? await options.hostKindFor(remote.host)
          : null;
    const tracker = forgeKindToTracker(detectForgeKind(remote.host, override));
    if (!tracker) continue;
    const scope = scopeFromForgeRemote(tracker, remote);
    const dedupeKey = `${tracker}\0${remote.host.toLowerCase()}\0${scope.toLowerCase()}`;
    if (seenScopes.has(dedupeKey)) continue;
    seenScopes.add(dedupeKey);
    parsedEntries.push({ remoteName: entry.name, tracker, remote, scope, dedupeKey });
  }

  const hasOrigin = parsedEntries.some((entry) => entry.remoteName === "origin");
  const hasUpstream = parsedEntries.some((entry) => entry.remoteName === "upstream");
  const isFork = hasOrigin && hasUpstream;

  return parsedEntries.map((entry, index): IssueTrackerBinding => {
    const explicitlyAllowed = explicitWritable.has(entry.scope.toLowerCase());
    let role: IssueTrackerBinding["role"];
    let writable: boolean;

    if (entry.remoteName === "origin") {
      role = isFork ? "fork" : "origin";
      writable = true;
    } else if (entry.remoteName === "upstream") {
      role = "upstream";
      writable = explicitlyAllowed;
    } else if (!hasOrigin && index === 0) {
      role = "origin";
      writable = true;
    } else {
      role = "remote";
      writable = explicitlyAllowed;
    }

    return {
      tracker: entry.tracker,
      host: entry.remote.host,
      scope: entry.scope,
      writable,
      role,
      authority: entry.remote.authority,
      scheme: entry.remote.scheme,
      subPath: entry.remote.subPath,
      azure: entry.remote.azure,
    };
  });
}
