// File tools never follow a link out of their workspace (specs/file-tools-symlink-guard.md).
// Two refusals that a user grant or Full access cannot lift:
//  1. link escape: a path written inside the workspace whose real location (symbolic links of the path
//     or its nearest existing parent resolved) is outside the workspace and the project's folders;
//  2. protected writes: a write whose real location is the home folder itself, a credential folder or an
//     operating-system startup location.
// The message names the rule and the path as written, never file content.

import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { PermissionDecisionResult } from "../../permission/service.js";
import { isInside, resolveRealPath } from "../multi-file-change.js";
import { fileToolPathShape } from "./external-directory-permission.js";
import type { ToolExecutorDeps } from "./types.js";

export const FILE_LINK_ESCAPE_RULE_ID = "path.linkEscape";
export const PROTECTED_WRITE_RULE_ID = "path.protectedWrite";

type GuardDeps = Pick<ToolExecutorDeps, "fileSystemPort" | "getWorkingDirectory" | "getWorkspaceRoot"> &
  Partial<Pick<ToolExecutorDeps, "executionPort" | "workspaceIdentity">>;

/** Folders and files under the home folder that are never writable by file tools. */
const HOME_PROTECTED = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".azure",
  ".config/gcloud",
  ".config/gh",
  ".netrc",
  ".npmrc",
  ".pgpass",
  ".git-credentials",
  ".orvlet/credentials",
  ".orvlet/credentials.json",
  ".orvlet/v2/credentials.json",
  "Library/Keychains",
  "Library/LaunchAgents",
  ".config/autostart",
  ".config/systemd/user",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".config/fish/config.fish",
];

const SYSTEM_PROTECTED = [
  "/Library/LaunchAgents",
  "/Library/LaunchDaemons",
  "/System/Library/LaunchAgents",
  "/System/Library/LaunchDaemons",
  "/etc/crontab",
  "/etc/cron.d",
  "/etc/cron.daily",
  "/etc/cron.hourly",
  "/etc/profile",
  "/etc/profile.d",
  "/etc/systemd",
  "/var/spool/cron",
  "/var/at",
  "/usr/lib/cron",
];

export function protectedWriteRoots(home: string = process.env.HOME?.trim() || homedir()): string[] {
  return [...HOME_PROTECTED.map((entry) => join(home, entry)), ...SYSTEM_PROTECTED];
}

async function real(deps: GuardDeps, path: string): Promise<string> {
  return resolveRealPath(deps.fileSystemPort!, path).catch(() => path);
}

/** The refusal message for the call, or undefined when it is allowed to continue to the other checks. */
export async function resolveFileLinkRefusal(
  deps: GuardDeps,
  toolName: string,
  input: unknown,
  home: string = process.env.HOME?.trim() || homedir(),
): Promise<{ ruleId: string; reason: string } | undefined> {
  const shape = fileToolPathShape(toolName, input);
  if (!shape || shape.paths.length === 0 || !deps.fileSystemPort || !deps.getWorkspaceRoot) return undefined;
  const workingDirectory = deps.getWorkingDirectory();
  const workspaceRoot = resolve(deps.getWorkspaceRoot());
  const extra = deps.executionPort?.resolveProjectFolders
    ? await deps.executionPort
        .resolveProjectFolders({
          workspaceRoot,
          ...(deps.workspaceIdentity ? { workspaceIdentity: deps.workspaceIdentity } : {}),
        })
        .then((state) => state.folders.map((folder) => resolve(folder)))
        .catch(() => [] as string[])
    : [];
  const lexicalRoots = [workspaceRoot, ...extra];
  const realRoots = await Promise.all(lexicalRoots.map((root) => real(deps, root)));
  const realHome = await real(deps, home);
  const protectedRoots = [
    ...protectedWriteRoots(home),
    ...protectedWriteRoots(realHome),
  ];
  const realProtected = await Promise.all(protectedRoots.map((root) => real(deps, root)));
  const protectedAll = [...new Set([...protectedRoots, ...realProtected])];

  for (const written of shape.paths) {
    const absolute = isAbsolute(written) ? resolve(written) : resolve(workingDirectory, written);
    const target = await real(deps, absolute);
    const lexicallyInside = [...lexicalRoots, ...realRoots].some((root) => isInside(root, absolute));
    if (lexicallyInside && !realRoots.some((root) => isInside(root, target))) {
      return {
        ruleId: FILE_LINK_ESCAPE_RULE_ID,
        reason: `Refused by rule ${FILE_LINK_ESCAPE_RULE_ID}: ${written} is a link that leads out of the workspace. File tools never follow a link out of the project; use the real folder as its own project instead.`,
      };
    }
    if (shape.access === "write") {
      const folderTarget = target === realHome || absolute === home || absolute === realHome;
      if (folderTarget || protectedAll.some((root) => isInside(root, target) || isInside(root, absolute))) {
        return {
          ruleId: PROTECTED_WRITE_RULE_ID,
          reason: `Refused by rule ${PROTECTED_WRITE_RULE_ID}: ${written} is the home folder, a credential folder or an operating-system startup location. File tools never write there.`,
        };
      }
      if (dirname(target) === realHome && /^\.(?:zsh|bash|profile)/u.test(target.slice(realHome.length + 1))) {
        return {
          ruleId: PROTECTED_WRITE_RULE_ID,
          reason: `Refused by rule ${PROTECTED_WRITE_RULE_ID}: ${written} is a shell startup file. File tools never write there.`,
        };
      }
    }
  }
  return undefined;
}

/** A hard deny: no grant, hook or mode (Full access included) turns it back into an allow. */
export function applyFileLinkRefusal(
  decision: PermissionDecisionResult,
  refusal: { ruleId: string; reason: string } | undefined,
): PermissionDecisionResult {
  if (!refusal) return decision;
  return { ...decision, decision: "deny", allowed: false, ruleId: refusal.ruleId, reason: refusal.reason };
}
