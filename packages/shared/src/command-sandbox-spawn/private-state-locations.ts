// Where Orvlet's private state and write-protected settings live for this user
// (specs/command-sandbox.md, "Orvlet's private state"; specs/tool-approvals.md).
// Pure path planning shared by macOS Seatbelt rule generation, Linux bubblewrap mounts, and
// shell-command private-state scanning.
import { dirname, isAbsolute, join } from "node:path";
import {
  defaultDesktopAppDataRoot,
  defaultDesktopUserDataPath,
} from "../desktop-user-data-path.js";
import { FOUNDATION_MODELS_STATE_FILE_ENV } from "../foundation-models-endpoint.js";
import { herdSocketFolder, HERD_SOCKET_ENV } from "../herd-socket.js";
import { MCP_BRIDGE_DIR_NAME, MCP_BRIDGE_FILE_ENV, MCP_BRIDGE_FILE_NAME } from "../mcp-bridge.js";
import { ORVLET_STORAGE_WRITABLE_SUBFOLDER_NAMES } from "../private-state-write-policy.js";

/** A folder no guarded command may write, except the listed subfolders (relative names). */
export interface OrvletWriteProtectedArea {
  path: string;
  /** Match every folder whose name starts with the last segment (`Orvlet*`). */
  namePrefix?: boolean;
  except: string[];
}

/**
 * A desktop user-data/session-data root (`~/Library/Application Support/Orvlet*`,
 * `ORVLET_DESKTOP_USER_DATA_DIR`, `ORVLET_DESKTOP_SESSION_DATA_DIR`) whose sensitive browser and
 * bridge state (directly or inside `session/`) is denied for read, write and socket connection.
 */
export interface OrvletDesktopPrivateArea {
  path: string;
  /** Match every folder whose name starts with the last segment (`Orvlet*`). */
  namePrefix?: boolean;
  folders: string[];
  filePrefixes: string[];
}

export interface OrvletPrivateStateLocations {
  /**
   * Configured folders whose whole content is private. Bubblewrap masks existing directories;
   * inactive folders that are absent when arguments are planned remain absent from its mount list.
   */
  folders: string[];
  /**
   * The configured Herd folder, plus a different folder named by an active socket. Bubblewrap
   * must fail closed if a required folder is absent or unsafe because it cannot safely create an
   * absent mount target.
   */
  requiredBubblewrapFolders?: string[];
  /** Private files, matched by name prefix (temporary, lock and backup files included). */
  filePrefixes: string[];
  /** Sensitive desktop userData/sessionData subfolders and file prefixes (including `Orvlet*`). */
  desktopPrivateAreas?: OrvletDesktopPrivateArea[];
  /** Readable but never writable by guarded commands. */
  writeProtected: {
    /** Orvlet's storage areas, denied for write as a whole. */
    areas: OrvletWriteProtectedArea[];
    /** Folders denied for write with everything inside. */
    folders: string[];
    /** Files denied for write by name prefix, with and without a leading dot. */
    files: string[];
    /**
     * Folders that may not be created, replaced or removed (nor a folder or link moved onto them):
     * the XDG Git folders, whose `config` Git reads as the user's own global configuration, and the
     * writable subfolders of the storage roots.
     */
    fixedFolders: string[];
    /**
     * Entries inside the writable subfolders that may not be renamed, replaced or removed, down to
     * `depth` levels (a task worktree `worktrees/<repo>/<task>`, `workspace/default`): a task folder
     * cannot be swapped for a link. Only for commands the agent runs; Orvlet's own Git removes task
     * worktrees under the guard, so its profile leaves this out.
     */
    fixedChildren?: Array<{ path: string; depth: 1 | 2 }>;
  };
}

const PRIVATE_V2_RECORDS = [
  "credentials.json",
  ".credentials.json",
  "remote-control.json",
  "messaging-channels.json",
  "storage-encryption.json",
];

/**
 * Sensitive Electron/Chromium browser session folders and desktop bridge folders inside desktop
 * `userData` / `sessionData` (`specs/command-sandbox.md`). Non-sensitive files like `settings.json`
 * remain readable (write-protected by `writeProtected.areas`).
 */
const DESKTOP_PRIVATE_SUBFOLDERS = [
  MCP_BRIDGE_DIR_NAME,
  "Network",
  "Partitions",
  "Local Storage",
  "Session Storage",
  "IndexedDB",
  "chrome-for-orvlet",
] as const;

const DESKTOP_PRIVATE_FILE_PREFIXES = [
  "foundation-models-bridge-",
  "Cookies",
  "Login Data",
  "Local State",
  "browser-password-grants.json",
  "browser-history.json",
  "activity-timeline.json",
] as const;

const SHELL_STARTUP_FILES = [
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".bashrc",
  ".bash_profile",
  ".profile",
];

/**
 * Subfolders of a storage root that commands legitimately write (specs/command-sandbox.md): task
 * worktrees, the working folder of conversations without a project, `orvlet eval` project copies,
 * isolated subagent copies, and the checkpoint Git's temporary index.
 */
export const ORVLET_STORAGE_WRITABLE_SUBFOLDERS: readonly string[] =
  ORVLET_STORAGE_WRITABLE_SUBFOLDER_NAMES;

/**
 * User-level files and folders Orvlet imports from other tools (specs/config-inheritance.md,
 * `packages/services/src/config-inheritance/discovery.ts`), relative to the home folder. A test
 * keeps this list in step with the discovery code.
 */
export const CONFIG_INHERITANCE_USER_FILES: readonly (readonly string[])[] = [
  [".claude", "CLAUDE.md"],
  [".codex", "AGENTS.md"],
  [".cursor", "mcp.json"],
  [".codeium", "windsurf", "memories", "global_rules.md"],
  [".gemini", "GEMINI.md"],
  [".config", "opencode", "AGENTS.md"],
  [".config", "opencode", "opencode.json"],
  [".agents", "mcp.json"],
];

export const CONFIG_INHERITANCE_USER_FOLDERS: readonly (readonly string[])[] = [
  [".claude", "skills"],
  [".claude", "commands"],
  [".claude", "agents"],
  [".codex", "skills"],
  [".codex", "prompts"],
  [".config", "opencode", "agent"],
  [".config", "opencode", "agents"],
  [".config", "opencode", "command"],
  [".config", "opencode", "commands"],
  [".agents", "skills"],
];

/** The storage roots: `~/.orvlet`, the data folders' `.orvlet` and `ORVLET_STORAGE_DIR`. */
export function orvletStorageRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  const roots = [
    join(home, ".orvlet"),
    // The data folder the desktop and the agent use when it is not the home folder.
    ...[env.ORVLET_DATA_BASE_DIR, env.ORVLET_DESKTOP_HOME_DIR]
      .map((dir) => dir?.trim())
      .filter((dir): dir is string => Boolean(dir))
      .map((dir) => join(dir, ".orvlet")),
    ...(env.ORVLET_STORAGE_DIR?.trim() ? [env.ORVLET_STORAGE_DIR.trim()] : []),
  ];
  return [...new Set(roots)];
}

/** How deep the entries of each writable subfolder are fixed for agent commands. */
const WRITABLE_CHILD_DEPTH: Record<string, 1 | 2> = {
  worktrees: 2,
  workspace: 1,
  "cli/eval-worktrees": 2,
  "eval-worktrees": 2,
  // Keep both the child container and its immediate project/private Git roots fixed.
  "cli/agents/workspaces": 2,
  "agents/workspaces": 2,
  "git-checkpoint-index": 1,
};

export interface PrivateStateLocationOptions {
  /** Rules for commands the agent runs (default); false for Orvlet's own Git. */
  agentCommands?: boolean;
}

/** Where Orvlet's private state and the write-protected settings live for this user. */
export function orvletPrivateStateLocations(
  env: NodeJS.ProcessEnv,
  home: string,
  options: PrivateStateLocationOptions = {},
): OrvletPrivateStateLocations {
  const roots = orvletStorageRoots(env, home);
  const defaultUserData = defaultDesktopUserDataPath(env, home);
  const userData = env.ORVLET_DESKTOP_USER_DATA_DIR?.trim();
  const sessionData = env.ORVLET_DESKTOP_SESSION_DATA_DIR?.trim();
  const fmStateFile = env[FOUNDATION_MODELS_STATE_FILE_ENV]?.trim();
  const terminalHostDir = env.ORVLET_TERMINAL_HOST_DIR?.trim();
  const bridgeFile =
    env[MCP_BRIDGE_FILE_ENV]?.trim() ||
    join(userData || defaultUserData, MCP_BRIDGE_DIR_NAME, MCP_BRIDGE_FILE_NAME);
  const configuredHerdFolder = herdSocketFolder(env, home);
  const activeHerdSocket = env[HERD_SOCKET_ENV]?.trim();
  const activeHerdFolder = activeHerdSocket ? dirname(activeHerdSocket) : undefined;
  const activeHerdFolderIsAbsolute = Boolean(activeHerdFolder && isAbsolute(activeHerdFolder));
  const zdotdir = env.ZDOTDIR?.trim();
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const gitConfigFolders = [
    ...new Set([
      join(home, ".config", "git"),
      ...(xdgConfigHome ? [join(xdgConfigHome, "git")] : []),
    ]),
  ];
  return {
    folders: [
      // The Herd socket and its token (specs/herd.md) can type into the user's own terminals.
      // v2/run/plugin-routes, provider-hosts and agent-keepers hold per-plugin/engine/keeper tokens;
      // v2/run/ssh-agent stays reachable for Touch ID SSH forwarding.
      ...roots.flatMap((root) => [
        join(root, "cli", "serve"),
        join(root, "chronicle"),
        join(root, "browser-memory"),
        join(root, "herd"),
        join(root, "v2", "run", "plugin-routes"),
        join(root, "v2", "run", "provider-hosts"),
        join(root, "v2", "run", "agent-keepers"),
      ]),
      configuredHerdFolder,
      ...(activeHerdFolder && activeHerdFolderIsAbsolute ? [activeHerdFolder] : []),
      ...(terminalHostDir && isAbsolute(terminalHostDir) ? [terminalHostDir] : []),
      dirname(bridgeFile),
    ],
    requiredBubblewrapFolders: [
      configuredHerdFolder,
      ...(activeHerdFolder && activeHerdFolder !== configuredHerdFolder ? [activeHerdFolder] : []),
    ],
    filePrefixes: [
      ...roots.flatMap((root) => [
        ...PRIVATE_V2_RECORDS.map((name) => join(root, "v2", name)),
        // The sandbox and guard settings: only the Settings page may change them.
        join(root, "cli", "command-sandbox.json"),
        // The restricted profile and its history (specs/restricted-profile.md): only the user changes them.
        join(root, "cli", "restricted-profile.json"),
        // The seal key of the security findings ledger (specs/security-finding-validation.md).
        join(root, "cli", "security-findings-seal.key"),
      ]),
      // Apple Foundation Models bridge runtime state file (per-process bearer token, specs/foundation-models-supervision.md).
      join(defaultUserData, "foundation-models-bridge-"),
      ...(userData && isAbsolute(userData) ? [join(userData, "foundation-models-bridge-")] : []),
      ...(fmStateFile && isAbsolute(fmStateFile) ? [fmStateFile] : []),
    ],
    desktopPrivateAreas: [
      {
        path: defaultUserData,
        namePrefix: true,
        folders: [...DESKTOP_PRIVATE_SUBFOLDERS],
        filePrefixes: [...DESKTOP_PRIVATE_FILE_PREFIXES],
      },
      ...(userData && isAbsolute(userData)
        ? [
            {
              path: userData,
              folders: [...DESKTOP_PRIVATE_SUBFOLDERS],
              filePrefixes: [...DESKTOP_PRIVATE_FILE_PREFIXES],
            },
          ]
        : []),
      ...(sessionData && isAbsolute(sessionData) && sessionData !== userData
        ? [
            {
              path: sessionData,
              folders: [...DESKTOP_PRIVATE_SUBFOLDERS],
              filePrefixes: [...DESKTOP_PRIVATE_FILE_PREFIXES],
            },
          ]
        : []),
    ],
    writeProtected: {
      areas: [
        ...roots.map((path) => ({ path, except: [...ORVLET_STORAGE_WRITABLE_SUBFOLDERS] })),
        // Every desktop data folder (`Orvlet`, `Orvlet Dev`, …) and a custom one.
        { path: defaultUserData, namePrefix: true, except: [] },
        ...(userData ? [{ path: userData, except: [] }] : []),
        ...(sessionData && sessionData !== userData ? [{ path: sessionData, except: [] }] : []),
      ],
      folders: [
        join(home, "Library", "LaunchAgents"),
        // Linux login persistence: XDG autostart entries and systemd user units.
        ...(process.platform === "linux"
          ? [
              join(defaultDesktopAppDataRoot(env, home), "autostart"),
              join(defaultDesktopAppDataRoot(env, home), "systemd", "user"),
            ]
          : []),
        ...CONFIG_INHERITANCE_USER_FOLDERS.map((segments) => join(home, ...segments)),
      ],
      files: [
        ...CONFIG_INHERITANCE_USER_FILES.map((segments) => join(home, ...segments)),
        join(home, ".gitconfig"),
        // Git's global configuration, attributes (filter and diff drivers) and ignore rules.
        ...gitConfigFolders.flatMap((folder) =>
          ["config", "attributes", "ignore"].map((name) => join(folder, name)),
        ),
        join(home, ".ssh", "config"),
        join(home, ".npmrc"),
        ...SHELL_STARTUP_FILES.map((name) => join(home, name)),
        ...(zdotdir && zdotdir !== home
          ? SHELL_STARTUP_FILES.filter((name) => name.startsWith(".z")).map((name) =>
              join(zdotdir, name),
            )
          : []),
      ],
      // The writable storage subfolders cannot be swapped for a link either, so Orvlet's own
      // writes into them never follow one into the protected storage.
      fixedFolders: [
        ...gitConfigFolders,
        ...roots.flatMap((root) =>
          ORVLET_STORAGE_WRITABLE_SUBFOLDERS.map((name) => join(root, name)),
        ),
      ],
      ...(options.agentCommands === false
        ? {}
        : {
            fixedChildren: roots.flatMap((root) =>
              ORVLET_STORAGE_WRITABLE_SUBFOLDERS.map((name) => ({
                path: join(root, name),
                depth: WRITABLE_CHILD_DEPTH[name] ?? 1,
              })),
            ),
          }),
    },
  };
}
