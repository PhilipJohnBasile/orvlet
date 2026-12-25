// Approval controls (specs/approval-controls.md): deny-read rules for file tools, reads outside the
// project, protected files that can make commands run, permanent deletions and prompt kinds the user
// has declined automatically. The user sets them in the command sandbox settings (project or
// default policy, Settings → Command sandbox); a repository cannot set them.

import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import type { ApprovalAutoRejectKind } from "@orvlet/shared/approval-controls-schema";
import {
  compileDenyReadRules,
  matchDenyReadRules,
  normalizePosixPath,
  type CompiledDenyReadRules,
} from "@orvlet/shared/deny-read-rules";
import { maskCredentialContent, mergeMaskedFileEntries, MASKED_FILE_MAX_BYTES, type MaskedFileEntry } from "@orvlet/shared/credential-masking";
import { reachableCommands } from "../handlers/bash-command-reach.js";
import { resolveRealPath } from "../multi-file-change.js";
import { terminalInputTracker } from "../terminal-input-tracker.js";
import { fileToolPathShape } from "./external-directory-permission.js";
import type { ToolExecutorDeps } from "./types.js";

export const DENY_READ_RULE_ID = "path.denyRead";
export const OUTSIDE_READ_BLOCKED_RULE_ID = "path.externalDirectory.blocked";
export const OUTSIDE_WRITE_BLOCKED_RULE_ID = "path.externalDirectory.writeBlocked";
export const APPROVAL_AUTO_REJECT_RULE_ID = "approval.autoReject";

export interface ApprovalControls {
  denyRead: CompiledDenyReadRules;
  /** `always-ask` also asks in Full access; `block` refuses in every mode. */
  outsideReads: "ask" | "always-ask" | "block";
  /** `block` refuses file changes outside the project in every mode. */
  outsideWrites: "ask" | "block";
  deletions: "ask" | "mode";
  autoReject: ReadonlySet<ApprovalAutoRejectKind>;
  /** Credential files file tools get a masked copy of instead of the real content (row 1809). */
  maskedFiles: readonly MaskedFileEntry[];
}

const EMPTY_RULES: CompiledDenyReadRules = { paths: [], patterns: [], origins: {} };
export const DEFAULT_APPROVAL_CONTROLS: ApprovalControls = Object.freeze({
  denyRead: EMPTY_RULES,
  outsideReads: "ask",
  outsideWrites: "ask",
  deletions: "ask",
  autoReject: new Set<ApprovalAutoRejectKind>(),
  maskedFiles: [],
});

type ControlDeps = Pick<ToolExecutorDeps, "getWorkspaceRoot" | "fileSystemPort"> &
  Partial<Pick<ToolExecutorDeps, "executionPort" | "workspaceIdentity">>;

/** The controls of the task's effective policy; the defaults when the Host cannot tell. */
export async function resolveApprovalControls(deps: ControlDeps): Promise<ApprovalControls> {
  const port = deps.executionPort;
  if (!port?.resolveCommandSandbox) return DEFAULT_APPROVAL_CONTROLS;
  const workspaceRoot = deps.getWorkspaceRoot?.();
  let state: Awaited<ReturnType<NonNullable<typeof port.resolveCommandSandbox>>>;
  try {
    state = await port.resolveCommandSandbox({
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(deps.workspaceIdentity ? { workspaceIdentity: deps.workspaceIdentity } : {}),
    });
  } catch {
    return DEFAULT_APPROVAL_CONTROLS;
  }
  const policy = state.policy;
  const roots = new Set<string>();
  for (const root of [workspaceRoot, ...(state.projectFolders ?? [])]) {
    if (!root) continue;
    roots.add(resolve(root));
    if (deps.fileSystemPort) roots.add(await resolveRealPath(deps.fileSystemPort, resolve(root)).catch(() => resolve(root)));
  }
  const home = process.env.HOME?.trim() || homedir();
  // Masked credential files are refused to file tools like deny-read paths (a folder search leaves
  // them out); a Read of one gets the masked content in the refusal.
  const maskedFiles = mergeMaskedFileEntries(policy.maskedFiles, home);
  const refused = [...(policy.denyRead ?? []), ...maskedFiles.map((entry) => entry.path)];
  return {
    maskedFiles,
    denyRead: refused.length ? compileDenyReadRules(refused, { workspaceRoots: [...roots], homeDir: home }) : EMPTY_RULES,
    outsideReads: policy.outsideReads ?? "ask",
    outsideWrites: policy.outsideWrites ?? "ask",
    deletions: policy.deletions ?? "ask",
    autoReject: new Set(policy.autoReject ?? []),
  };
}

// ---------------------------------------------------------------------------------------------
// Deny-read rules (specs/command-sandbox.md, "Deny-read rules")

async function readForMasking(
  fileSystemPort: NonNullable<ToolExecutorDeps["fileSystemPort"]>,
  path: string,
): Promise<string | undefined> {
  try {
    return (await fileSystemPort.readTextFile({ path, maxBytes: MASKED_FILE_MAX_BYTES + 1 })).content;
  } catch {
    return undefined;
  }
}

/** The refusal for a file tool call that names a path a deny-read rule covers. */
export async function denyReadRefusal(
  deps: Pick<ToolExecutorDeps, "getWorkingDirectory" | "fileSystemPort">,
  controls: ApprovalControls,
  toolName: string,
  input: unknown,
): Promise<string | undefined> {
  if (controls.denyRead.paths.length === 0 && controls.denyRead.patterns.length === 0) return undefined;
  const shape = fileToolPathShape(toolName, input);
  if (!shape) return undefined;
  for (const written of shape.paths) {
    const absolute = isAbsolute(written) ? resolve(written) : resolve(deps.getWorkingDirectory(), written);
    const real = deps.fileSystemPort
      ? await resolveRealPath(deps.fileSystemPort, absolute).catch(() => absolute)
      : absolute;
    const entry = matchDenyReadRules(controls.denyRead, absolute) ?? matchDenyReadRules(controls.denyRead, real);
    if (entry) {
      const normAbs = normalizePosixPath(absolute);
      const normReal = normalizePosixPath(real);
      const masked = controls.maskedFiles.find((file) => {
        if (file.path === normAbs || file.path === normReal) return true;
        return (
          /^[A-Za-z]:\//u.test(file.path) &&
          (file.path.toLowerCase() === normAbs.toLowerCase() ||
            file.path.toLowerCase() === normReal.toLowerCase())
        );
      });
      if (masked && deps.fileSystemPort) {
        const content = await readForMasking(deps.fileSystemPort, real);
        if (content !== undefined) {
          return `${written} is a credential file. The real content is withheld (Settings → Command sandbox → masked files); this is its masked copy, with secrets replaced by sentinels:\n${maskCredentialContent(content, masked.spans)}`;
        }
      }
      return `Reading ${written} is blocked by your deny-read rule ${entry} (Settings → Command sandbox). Do not try to read it another way.`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Protected files that can make commands run

interface ProtectedFileKind {
  test: (segments: readonly string[], name: string) => boolean;
  label: string;
}

const lower = (value: string) => value.toLowerCase();
const has = (segments: readonly string[], ...sequence: string[]): boolean => {
  for (let index = 0; index + sequence.length <= segments.length; index += 1) {
    if (sequence.every((part, offset) => lower(segments[index + offset]!) === part)) return true;
  }
  return false;
};

const SHELL_STARTUP_FILES = new Set([
  ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".zshrc", ".zprofile",
  ".zshenv", ".zlogin", ".zlogout", ".kshrc", ".mkshrc", ".cshrc", ".tcshrc", ".login", ".logout", ".inputrc",
]);
const PACKAGE_MANAGER_FILES = new Set([
  ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".pnpmfile.mjs", ".pnpmfile.js", "bunfig.toml",
  "pip.conf", "pip.ini", ".condarc", ".gemrc", "pnpm-workspace.yaml",
]);
const HOOK_FILES = new Set([
  ".pre-commit-config.yaml", ".pre-commit-config.yml", ".pre-commit-hooks.yaml", "lefthook.yml", "lefthook.yaml",
  ".lefthook.yml", ".lefthook.yaml", "lefthook-local.yml", ".simple-git-hooks.json", ".simple-git-hooks.js",
  ".simple-git-hooks.cjs", ".lintstagedrc", ".lintstagedrc.json", ".lintstagedrc.js", ".lintstagedrc.cjs",
  ".lintstagedrc.mjs", ".lintstagedrc.yaml", ".lintstagedrc.yml",
]);
const BUILD_TOOL_FILES = new Set([
  ".envrc", ".bazelrc", "mise.toml", ".mise.toml", "gradle.properties", "init.gradle", "init.gradle.kts",
]);

/** In order: the first kind that matches names the file in the prompt. */
const PROTECTED_FILE_KINDS: readonly ProtectedFileKind[] = [
  {
    label: "shell startup file",
    test: (segments, name) =>
      SHELL_STARTUP_FILES.has(name) || has(segments, ".config", "fish") || has(segments, ".oh-my-zsh", "custom"),
  },
  {
    label: "Git configuration file",
    test: (segments, name) =>
      name === ".gitconfig" ||
      name === ".gitmodules" ||
      name === ".gitattributes" ||
      name === ".lfsconfig" ||
      has(segments, ".config", "git") ||
      (has(segments, ".git") && (name === "config" || has(segments, ".git", "hooks") || has(segments, ".git", "info", "attributes"))),
  },
  {
    label: "Git hook configuration",
    test: (segments, name) => has(segments, ".husky") || has(segments, ".githooks") || HOOK_FILES.has(name),
  },
  {
    label: "package manager configuration",
    test: (segments, name) =>
      PACKAGE_MANAGER_FILES.has(name) ||
      has(segments, ".cargo", "config") ||
      has(segments, ".cargo", "config.toml") ||
      has(segments, ".bundle", "config") ||
      has(segments, ".config", "pip") ||
      has(segments, ".yarn", "plugins"),
  },
  {
    label: "build tool configuration",
    test: (segments, name) =>
      BUILD_TOOL_FILES.has(name) ||
      has(segments, ".mvn") ||
      has(segments, ".gradle", "init.d") ||
      has(segments, ".config", "mise"),
  },
  {
    label: "editor task configuration",
    test: (segments) => has(segments, ".vscode") || has(segments, ".idea") || has(segments, ".devcontainer"),
  },
];

/** What kind of command-running configuration `path` is, if any. */
export function protectedConfigFileKind(path: string): string | undefined {
  const segments = path.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  const name = lower(basename(path));
  return PROTECTED_FILE_KINDS.find((kind) => kind.test(segments, name))?.label;
}

/**
 * The ask reason for a file tool call that changes a file which can make commands run later, or
 * undefined. Edit automatically and the approval reviewer never answer it; Full access and Turbo
 * keep their meaning.
 */
export async function protectedConfigFileReason(
  deps: Pick<ToolExecutorDeps, "getWorkingDirectory" | "fileSystemPort">,
  toolName: string,
  input: unknown,
): Promise<string | undefined> {
  const shape = fileToolPathShape(toolName, input);
  if (!shape || shape.access !== "write") return undefined;
  for (const written of shape.paths) {
    const absolute = isAbsolute(written) ? resolve(written) : resolve(deps.getWorkingDirectory(), written);
    const real = deps.fileSystemPort
      ? await resolveRealPath(deps.fileSystemPort, absolute).catch(() => absolute)
      : absolute;
    const kind = protectedConfigFileKind(absolute) ?? protectedConfigFileKind(real);
    if (kind) {
      return `Protected file: ${written} is a ${kind}. Changing it can make commands run later, so Orvlet asks even when edits are allowed automatically.`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Permanent deletions

const DELETE_COMMANDS = new Set(["rm", "rmdir", "unlink", "shred", "srm"]);
const SHELL_TOOLS: Readonly<Record<string, string>> = { Bash: "command", TerminalStart: "command", RemoteExec: "command" };

function deletingCommand(argv: readonly string[]): string | undefined {
  const name = argv[0];
  if (!name) return undefined;
  if (DELETE_COMMANDS.has(name)) return name;
  if (name === "find" && argv.some((word) => word === "-delete")) return "find -delete";
  if (name === "git") {
    const subcommand = argv.slice(1).find((word) => !word.startsWith("-"));
    if (subcommand === "clean") return "git clean";
  }
  return undefined;
}

/** The ask reason for a call that permanently deletes files, or undefined. */
export function permanentDeletionReason(toolName: string, input: unknown): string | undefined {
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  const field = SHELL_TOOLS[toolName];
  if (field) {
    const command = record?.[field];
    if (typeof command !== "string" || command.trim().length === 0) return undefined;
    const reach = reachableCommands(command);
    for (const argv of reach.commands) {
      const found = deletingCommand(argv);
      if (found) {
        return `Permanent deletion: this command runs ${found}, which deletes files without the Trash. Orvlet asks before every permanent deletion, whatever the mode.`;
      }
    }
    return undefined;
  }
  if (toolName === "ApplyPatch" && typeof record?.patch_text === "string") {
    const deleted = record.patch_text
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("*** Delete File: "))
      .map((line) => line.slice("*** Delete File: ".length).trim());
    if (deleted.length > 0) {
      return `Permanent deletion: this patch deletes ${deleted.slice(0, 3).join(", ")}${deleted.length > 3 ? ` and ${deleted.length - 3} more` : ""}. Orvlet asks before every permanent deletion, whatever the mode.`;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Input to a command running outside the sandbox (row 1904)

/**
 * The ask reason for a TerminalWrite to a terminal that was started with elevated sandbox
 * permissions (`dangerouslyDisableSandbox`), or undefined. Typing into such a program runs with
 * the user's rights, so the user approves each input first, whatever the mode except Turbo.
 */
export function elevatedTerminalInputReason(sessionId: string, toolName: string, input: unknown): string | undefined {
  if (toolName !== "TerminalWrite") return undefined;
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  const terminalId = record?.terminal_id;
  if (typeof terminalId !== "string") return undefined;
  if (terminalInputTracker.get(sessionId, terminalId)?.elevated !== true) return undefined;
  return `Elevated input: terminal ${terminalId} is running outside the command sandbox, so what is typed into it runs with your full rights. Orvlet asks before every input, whatever the mode.`;
}

// ---------------------------------------------------------------------------------------------
// Declined automatically

const NETWORK_TOOL_NAMES = new Set(["WebFetch", "WebSearch", "web_search", "NetworkAccess"]);

export const AUTO_REJECT_KIND_LABELS: Record<ApprovalAutoRejectKind, string> = {
  network: "network access",
  "outside-write": "changing files outside the project",
  "outside-read": "reading files outside the project",
  mcp: "MCP tool calls",
  "sandbox-escalation": "leaving the command sandbox",
  "rule-ask": "calls your Ask rules ask about",
};

/** The kind of a prompt about to be shown, among the kinds the user can decline automatically. */
export function approvalPromptKinds(prompt: {
  toolName: string;
  ruleId: string;
  externalAccess?: "read" | "write";
  optionsPolicy?: string;
}): ApprovalAutoRejectKind[] {
  const kinds: ApprovalAutoRejectKind[] = [];
  if (NETWORK_TOOL_NAMES.has(prompt.toolName) || prompt.optionsPolicy === "network-access") kinds.push("network");
  if (prompt.externalAccess === "write") kinds.push("outside-write");
  if (prompt.externalAccess === "read") kinds.push("outside-read");
  if (prompt.toolName.startsWith("mcp__")) kinds.push("mcp");
  if (prompt.ruleId === "sandbox.escape" || prompt.optionsPolicy === "sandbox-escalation") kinds.push("sandbox-escalation");
  if (prompt.ruleId === "rule.project.ask") kinds.push("rule-ask");
  return kinds;
}

/** The kind the user declines automatically, if this prompt is one. */
export function autoRejectedKind(
  controls: ApprovalControls,
  kinds: readonly ApprovalAutoRejectKind[],
): ApprovalAutoRejectKind | undefined {
  return kinds.find((kind) => controls.autoReject.has(kind));
}

/** What the model is told when a prompt was declined automatically. */
export function autoRejectReason(kind: ApprovalAutoRejectKind, promptReason: string | undefined): string {
  const why = promptReason?.trim() ? ` The prompt would have said: ${promptReason.trim()}` : "";
  return `Declined automatically: the user's approval settings decline prompts for ${AUTO_REJECT_KIND_LABELS[kind]} without asking. Do not retry this call; continue another way or tell the user what you need.${why}`;
}

