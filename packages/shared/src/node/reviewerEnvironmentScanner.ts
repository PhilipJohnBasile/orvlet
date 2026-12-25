// Read-only workspace environment scanner for the auto-mode approval reviewer setup (specs/approval-reviewer.md, row 1701).
// Inspects Git remotes/branch, package manager, build/test/lint/typecheck scripts, generated folders,
// local dev hosts/ports, toolchains and user permission allow rules without reading secret files or
// including credentials or file contents beyond names.
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import {
  draftReviewerEnvironmentNotes,
  resolveReviewerWorkspaceKey,
  type ReviewerEnvironmentScanFacts,
} from "../approval-reviewer.js";

const GENERATED_FOLDER_CANDIDATES = [
  "dist",
  "build",
  "out",
  "node_modules",
  ".claude/worktrees",
  ".turbo",
  "coverage",
  ".next",
] as const;

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function readTextIfPresent(path: string, maxBytes = 64 * 1024): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function stripRemoteUrlCredentials(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    url.username = "";
    url.password = "";
    return url.toString().replace(/\/$/u, "");
  } catch {
    return trimmed.replace(/^[^@\s]+@/u, "");
  }
}

/** The Git directory of a workspace: `.git` itself, or the target of a linked worktree's `gitdir:` file. */
async function resolveGitDirectory(workspacePath: string): Promise<{ gitDir: string; commonDir: string } | null> {
  const dotGit = join(workspacePath, ".git");
  if (await isDirectory(dotGit)) return { gitDir: dotGit, commonDir: dotGit };
  const pointer = await readTextIfPresent(dotGit, 4096);
  const match = pointer ? /^gitdir:\s*(.+?)\s*$/mu.exec(pointer) : null;
  if (!match) return null;
  const gitDir = isAbsolute(match[1]!) ? match[1]! : resolve(workspacePath, match[1]!);
  const common = await readTextIfPresent(join(gitDir, "commondir"), 4096);
  const commonDir = common?.trim() ? (isAbsolute(common.trim()) ? common.trim() : resolve(gitDir, common.trim())) : gitDir;
  return { gitDir, commonDir };
}

const LOCKFILE_PACKAGE_MANAGERS: ReadonlyArray<readonly [string, string]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
];

const TOOLCHAIN_MANIFESTS: ReadonlyArray<readonly [string, string]> = [
  ["Cargo.toml", "Rust (cargo)"],
  ["go.mod", "Go"],
  ["pyproject.toml", "Python (pyproject)"],
  ["requirements.txt", "Python (pip)"],
  ["Package.swift", "Swift Package Manager"],
  ["Gemfile", "Ruby (bundler)"],
];

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function scanWorkspaceEnvironmentForReviewer(
  workspacePath: string,
  options?: {
    workspaceIdentity?: string | null;
    trustedFolders?: readonly string[];
    allowedCommands?: readonly string[];
  },
): Promise<{
  workspaceKey: string;
  facts: ReviewerEnvironmentScanFacts;
  draftedNotes: string;
}> {
  const workspaceKey = resolveReviewerWorkspaceKey({
    workspacePath,
    workspaceIdentity: options?.workspaceIdentity,
  });

  const remotes: string[] = [];
  const git = await resolveGitDirectory(workspacePath);
  const gitConfig = git ? await readTextIfPresent(join(git.commonDir, "config")) : null;
  if (gitConfig) {
    let currentRemote: string | null = null;
    for (const line of gitConfig.split(/\r?\n/u)) {
      const section = /^\s*\[remote\s+"([^"]+)"\]\s*$/u.exec(line);
      if (section) {
        currentRemote = section[1]!;
        continue;
      }
      if (/^\s*\[/u.test(line)) {
        currentRemote = null;
        continue;
      }
      const urlMatch = /^\s*url\s*=\s*(.+?)\s*$/u.exec(line);
      if (currentRemote && urlMatch) {
        remotes.push(`${currentRemote} (${stripRemoteUrlCredentials(urlMatch[1]!)})`);
      }
    }
  }

  let defaultBranch: string | undefined;
  const originHead = git ? await readTextIfPresent(join(git.commonDir, "refs", "remotes", "origin", "HEAD")) : null;
  const headText = originHead ?? (git ? await readTextIfPresent(join(git.gitDir, "HEAD")) : null);
  if (headText) {
    const refMatch = /ref:\s*refs\/(?:remotes\/origin\/|heads\/)([^\s]+)/u.exec(headText);
    if (refMatch) defaultBranch = refMatch[1]!;
  }

  let packageManager: string | undefined;
  const scripts: NonNullable<ReviewerEnvironmentScanFacts["scripts"]> = {};
  const toolchains: string[] = [];
  const localDevHostsAndPorts = new Set<string>();

  const pkgJsonRaw = await readTextIfPresent(join(workspacePath, "package.json"), 256 * 1024);
  if (pkgJsonRaw) {
    try {
      const pkg = JSON.parse(pkgJsonRaw) as {
        packageManager?: unknown;
        engines?: Record<string, unknown>;
        scripts?: Record<string, unknown>;
      };
      if (typeof pkg.packageManager === "string" && pkg.packageManager.trim()) {
        packageManager = pkg.packageManager.trim().split("@")[0];
        toolchains.push(pkg.packageManager.trim());
      } else {
        packageManager = undefined;
      }
      if (pkg.engines && typeof pkg.engines === "object") {
        for (const [engine, range] of Object.entries(pkg.engines)) {
          if (typeof range === "string" && range.trim()) {
            toolchains.push(`${engine} ${range.trim()}`);
          }
        }
      }
      if (pkg.scripts && typeof pkg.scripts === "object") {
        for (const key of ["build", "test", "lint", "typecheck", "dev"] as const) {
          if (typeof pkg.scripts[key] === "string") {
            scripts[key] = key;
          }
        }
        for (const [name, val] of Object.entries(pkg.scripts)) {
          if (typeof val !== "string") continue;
          for (const hostMatch of val.matchAll(/\b(?:127\.0\.0\.1|localhost):\d{2,5}\b/gu)) {
            localDevHostsAndPorts.add(hostMatch[0]);
          }
          const portFlag = /--port(?:=|\s+)(\d{2,5})\b/u.exec(val);
          if (portFlag && (name.includes("dev") || name.includes("serve"))) {
            localDevHostsAndPorts.add(`localhost:${portFlag[1]!}`);
          }
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  for (const [file, manager] of LOCKFILE_PACKAGE_MANAGERS) {
    if (await isFile(join(workspacePath, file))) {
      packageManager ??= manager;
      break;
    }
  }
  if (pkgJsonRaw && !packageManager) packageManager = "npm";
  for (const [file, label] of TOOLCHAIN_MANIFESTS) {
    if (await isFile(join(workspacePath, file))) toolchains.push(label);
  }
  const toolVersions = await readTextIfPresent(join(workspacePath, ".tool-versions"), 4096);
  for (const line of toolVersions?.split(/\r?\n/u) ?? []) {
    const entry = /^\s*([A-Za-z0-9_.-]+)\s+([^\s#]+)/u.exec(line);
    if (entry) toolchains.push(`${entry[1]!} ${entry[2]!}`);
  }
  const nvmrc = await readTextIfPresent(join(workspacePath, ".nvmrc"), 1024);
  if (nvmrc && nvmrc.trim()) {
    toolchains.push(`node ${nvmrc.trim()}`);
  }

  const generatedFolders: string[] = [];
  for (const candidate of GENERATED_FOLDER_CANDIDATES) {
    if (await isDirectory(join(workspacePath, candidate))) {
      generatedFolders.push(candidate);
    }
  }

  const facts: ReviewerEnvironmentScanFacts = {
    ...(remotes.length > 0 ? { remotes } : {}),
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(packageManager ? { packageManager } : {}),
    ...(Object.keys(scripts).length > 0 ? { scripts } : {}),
    ...(options?.trustedFolders?.length ? { trustedFolders: options.trustedFolders } : {}),
    ...(generatedFolders.length > 0 ? { generatedFolders } : {}),
    ...(localDevHostsAndPorts.size > 0 ? { localDevHostsAndPorts: [...localDevHostsAndPorts] } : {}),
    ...(toolchains.length > 0 ? { toolchains: [...new Set(toolchains)] } : {}),
    ...(options?.allowedCommands?.length ? { allowedCommands: options.allowedCommands } : {}),
  };

  return {
    workspaceKey,
    facts,
    draftedNotes: draftReviewerEnvironmentNotes(facts),
  };
}
