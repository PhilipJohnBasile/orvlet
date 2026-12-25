// RequestPermissions (specs/request-permissions-tool.md): the model asks, mid-turn, for folders that
// sandboxed shell commands may write and hosts they may reach. The user answers Allow once or Deny
// through the approval broker; an allowed grant lasts until the turn ends. Nothing is granted
// without that answer, and nothing is claimed that did not change.

import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  REQUEST_PERMISSIONS_TOOL_NAME,
  RequestPermissionsInputJsonSchema,
  RequestPermissionsInputSchema,
  RequestPermissionsOutputJsonSchema,
  RequestPermissionsOutputSchema,
  type RequestPermissionsInput,
  type RequestPermissionsOutput,
} from "@orvlet/contracts";
import { normalizeNetworkHostPattern } from "@orvlet/shared/command-sandbox";
import type { ToolEntry, ToolExecutionContext, ToolHandler } from "../types.js";
import { resolveCommandSandboxState } from "./bash-command-sandbox.js";

const DESCRIPTION = [
  "Ask the user to let sandboxed Bash commands write more folders or reach more hosts until this turn ends.",
  "Use only when a command needs access the sandbox denies, and say why in `reason`.",
  "Nothing changes unless the result is `granted`.",
].join(" ");

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Home-relative folders (besides every dot-folder) a grant may never open, nor any folder containing one. */
const SENSITIVE_HOME_FOLDERS = [
  // Other applications' data and configuration, login items, keychains.
  "Library",
  "Applications",
];

/** System folders a grant may never open, nor any folder that contains one. */
const SENSITIVE_SYSTEM_FOLDERS = [
  "/Applications",
  "/Library",
  "/System",
  "/usr",
  "/bin",
  "/sbin",
  "/etc",
  "/private/etc",
  "/opt/homebrew",
  "/opt/local",
  "/nix",
];

/** Folder names whose contents run as programs later (`bin`, `sbin`). */
const PROGRAM_FOLDER_NAMES = new Set(["bin", "sbin"]);

function pathEntries(pathVariable: string | undefined): string[] {
  return (pathVariable ?? "")
    .split(":")
    .filter((entry) => isAbsolute(entry))
    .map((entry) => resolve(entry));
}

/**
 * Folders a grant may never open, by rule rather than a list of tools: they would let a command
 * change what confines or trusts it, or plant something that runs later outside the sandbox.
 * - `/`, and any folder that contains the home folder;
 * - any dot-folder in the home folder (`~/.ssh`, `~/.config`, `~/.cargo`, `~/.local`, `~/.claude`,
 *   `~/.oh-my-zsh`, `~/.kube`, `~/.docker`, `~/.orvlet`, …) and anything inside one;
 * - `~/Library` (LaunchAgents, Application Support, Keychains, …) and `~/Applications`;
 * - any folder named `bin` or `sbin`, or inside one;
 * - any folder on the agent's `PATH`, or inside or containing one;
 * - system folders: `/Applications`, `/Library`, `/System`, `/usr`, `/bin`, `/sbin`, `/etc`,
 *   `/opt/homebrew`, `/opt/local`, `/nix`, and folders that contain them.
 */
export function forbiddenFolderReason(
  path: string,
  home: string = resolve(homedir()),
  pathVariable: string | undefined = process.env.PATH,
): string | undefined {
  if (path === sep || isInside(path, home)) return "it contains your home folder";
  if (isInside(home, path)) {
    const first = relative(home, path).split(sep)[0] ?? "";
    if (first.startsWith(".")) return `it is inside ~/${first}, a configuration folder`;
  }
  for (const segment of SENSITIVE_HOME_FOLDERS) {
    const folder = resolve(home, segment);
    if (isInside(folder, path)) return `it is inside ~/${segment}`;
    if (isInside(path, folder)) return `it contains ~/${segment}`;
  }
  for (const folder of SENSITIVE_SYSTEM_FOLDERS) {
    if (isInside(folder, path)) return `it is inside ${folder}`;
    if (isInside(path, folder)) return `it contains ${folder}`;
  }
  if (path.split(sep).some((segment) => PROGRAM_FOLDER_NAMES.has(segment))) return "it is a folder of programs (bin)";
  for (const entry of pathEntries(pathVariable)) {
    if (isInside(entry, path) || isInside(path, entry)) return `it is on, inside or contains a folder on your PATH (${entry})`;
  }
  return undefined;
}

function output(
  status: RequestPermissionsOutput["status"],
  message: string,
  granted: { writableFolders?: string[]; networkHosts?: string[] } = {},
): RequestPermissionsOutput {
  return RequestPermissionsOutputSchema.parse({
    status,
    writableFolders: granted.writableFolders ?? [],
    networkHosts: granted.networkHosts ?? [],
    message,
  });
}

async function validateFolders(
  folders: readonly string[],
  context: ToolExecutionContext,
): Promise<{ folders: string[] } | { error: string }> {
  const result: string[] = [];
  for (const raw of folders) {
    if (!isAbsolute(raw)) return { error: `"${raw}" is not an absolute path.` };
    const path = resolve(raw);
    const forbidden = forbiddenFolderReason(path);
    if (forbidden) return { error: `${path} cannot be granted because ${forbidden}.` };
    const stat = await context.fileSystemPort?.stat({ path }).catch(() => undefined);
    if (!stat || stat.kind !== "directory") return { error: `${path} is not an existing folder.` };
    const real = stat.realPath ? resolve(stat.realPath) : path;
    const realForbidden = forbiddenFolderReason(real);
    if (realForbidden) return { error: `${path} cannot be granted because ${realForbidden}.` };
    result.push(real);
  }
  return { folders: [...new Set(result)] };
}

const requestPermissionsHandler: ToolHandler = async (input, context) => {
  const parsed = RequestPermissionsInputSchema.parse(input) as RequestPermissionsInput;
  const requestedFolders = parsed.writableFolders ?? [];
  const requestedHosts = parsed.networkHosts ?? [];
  if (requestedFolders.length === 0 && requestedHosts.length === 0) {
    return output("refused", "Name at least one folder in writableFolders or one host in networkHosts.");
  }

  const hosts: string[] = [];
  for (const raw of requestedHosts) {
    const host = normalizeNetworkHostPattern(raw);
    if (!host) return output("refused", `"${raw}" is not a host name or *.example.com pattern.`);
    hosts.push(host);
  }
  const validated = await validateFolders(requestedFolders, context);
  if ("error" in validated) return output("refused", validated.error);

  const state = await resolveCommandSandboxState(context);
  if (!state?.enforced || (state.policy.mode !== "read-only" && state.policy.mode !== "workspace-write")) {
    return output(
      "not-needed",
      "Shell commands in this project are not confined by the command sandbox, so there is nothing to grant.",
    );
  }
  const limits = state.managedLimits;
  if (validated.folders.length > 0 && limits?.modes && !limits.modes.includes("workspace-write")) {
    return output("refused", "Your administrator does not allow sandboxed commands to write outside the project on this computer.");
  }
  const networkNeeded = hosts.length > 0 && state.policy.network !== "on";
  if (networkNeeded && limits?.network && !limits.network.includes("allowlist")) {
    return output(
      "refused",
      limits.restrictedProfile
        ? "The restricted profile does not allow sandboxed commands to reach the network."
        : "Your administrator does not allow sandboxed commands to reach the network on this computer.",
    );
  }

  // Only what the sandbox does not already allow is asked for.
  const workspaceRoots = [
    ...(state.policy.mode === "workspace-write" ? [context.workspaceRoot, ...(state.projectFolders ?? [])] : []),
    ...(state.policy.mode === "workspace-write" ? (state.policy.extraWritableRoots ?? []) : []),
    ...(context.turnSandboxGrants?.writableFolders ?? []),
  ].filter((root): root is string => typeof root === "string" && root.length > 0);
  const folders = validated.folders.filter((folder) => !workspaceRoots.some((root) => isInside(resolve(root), folder)));
  const alreadyHosts = new Set([...(state.policy.network === "allowlist" ? (state.policy.allowedDomains ?? []) : []), ...(context.turnSandboxGrants?.networkHosts ?? [])]);
  const newHosts = networkNeeded ? hosts.filter((host) => !alreadyHosts.has(host)) : [];
  if (folders.length === 0 && newHosts.length === 0) {
    return output("not-needed", "The command sandbox already allows this for this turn.");
  }

  const approval = context.sandboxEscalationApproval;
  if (!approval || !context.grantTurnSandbox) {
    return output("refused", "This task cannot ask the user for sandbox access.");
  }
  const allowed = await approval.ask(
    {
      toolName: REQUEST_PERMISSIONS_TOOL_NAME,
      input: { reason: parsed.reason, writableFolders: folders, networkHosts: newHosts },
      reason: `The agent asks for more access for sandboxed commands until this turn ends: ${parsed.reason}`,
    },
    context.abortSignal,
  );
  if (!allowed) {
    return output("denied", "The user did not grant this access. Continue without it or explain what is blocked.");
  }
  context.grantTurnSandbox({ writableFolders: folders, networkHosts: newHosts });
  return output(
    "granted",
    "Granted until the end of this turn. Sandboxed commands can now write these folders and reach these hosts.",
    { writableFolders: folders, networkHosts: newHosts },
  );
};

export const requestPermissionsToolEntry: ToolEntry = {
  capability: "Ask the user for more command sandbox access for this turn",
  metadata: {
    name: REQUEST_PERMISSIONS_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    sideEffectScope: "session",
    riskLevel: "low",
    // The handler asks the user itself (Allow once or Deny); the tool call needs no other approval.
    needsApproval: false,
    providerVisible: true,
  },
  inputSchema: RequestPermissionsInputJsonSchema,
  outputSchema: RequestPermissionsOutputJsonSchema,
  handler: requestPermissionsHandler,
  permission: {
    permission: "read",
    reason: "RequestPermissions asks the user before anything changes",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["none"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 16_384,
    maxModelBytes: 16_384,
    strategy: "truncate",
  },
  timeout: {
    kind: "none",
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "The permission request was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
