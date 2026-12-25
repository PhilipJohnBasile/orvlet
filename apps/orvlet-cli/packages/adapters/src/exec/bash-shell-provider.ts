import { accessSync, constants as fsConstants } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { type ExecutionShellDialect, type ExecutionShellSelection } from "@orvlet/contracts";

type PosixShellKind = "bash" | "zsh";
type ExecutableCheck = (path: string) => boolean;
type EffectiveBashShellResolveOptions = {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform | string;
  exists?: ExecutableCheck;
  override?: ExecutionShellSelection;
};

const FIXED_POSIX_SHELL_DIRS = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];

export interface BashShellProvider {
  dialect: ExecutionShellDialect;
  envOverlay?: Record<string, string>;
  file: string;
  shell: boolean | string;
}

interface EffectiveBashShellResolution {
  selection: ExecutionShellSelection;
  provider?: BashShellProvider;
}

export function resolveEffectiveBashShellSelection(
  options: EffectiveBashShellResolveOptions,
): EffectiveBashShellResolution {
  const snapshotResolution = resolveShellSnapshotSelection(options.override, options.exists);
  if (snapshotResolution) {
    return snapshotResolution;
  }

  return resolveEffectivePosixBashShellSelection(options);
}

function resolvePosixBashShell(
  env: NodeJS.ProcessEnv,
  exists?: ExecutableCheck,
): string | undefined {
  const candidates: string[] = [];
  const shell = env.SHELL;

  if (shell && posixShellKind(shell)) {
    candidates.push(shell);
  }

  for (const kind of preferredPosixShellKinds(env)) {
    candidates.push(...pathCandidates(kind, env));
    candidates.push(...fixedPosixShellCandidates(kind));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isExecutableCandidate(candidate, exists)) {
      return candidate;
    }
  }

  return undefined;
}

function createPosixShellProvider(shellPath: string): BashShellProvider {
  return {
    dialect: "posix",
    envOverlay: {
      GIT_EDITOR: "true",
      SHELL: shellPath,
    },
    file: shellPath,
    shell: false,
  };
}

/**
 * Raised when the shell the user selected cannot be used. The command is refused with an
 * actionable message; Orvlet never substitutes another shell for a user's choice.
 */
export class SelectedShellUnavailableError extends Error {
  constructor(readonly shellPath: string) {
    super(
      `The shell you selected (${shellPath}) is not available or not executable, so the command was not run. ` +
        "Install it, or choose another shell (bash or zsh) in Settings, or remove the selection to use auto-detection.",
    );
    this.name = "SelectedShellUnavailableError";
  }
}

/** The selection a user's configured shell path becomes. */
export function userConfiguredShellSelection(shellPath: string): ExecutionShellSelection {
  const kind = posixShellKind(shellPath) ?? "bash";
  return shellSelection({
    dialect: "posix",
    displayName: kind,
    id: `user:${kind}`,
    label: kind,
    path: shellPath,
    source: "user-config",
  });
}

function resolveShellSnapshotSelection(
  selection: ExecutionShellSelection | undefined,
  exists?: ExecutableCheck,
): EffectiveBashShellResolution | undefined {
  if (!selection) {
    return undefined;
  }
  if (selection.source === "user-config") {
    if (!selection.path || selection.dialect !== "posix") {
      return undefined;
    }
    if (!isExecutableCandidate(selection.path, exists)) {
      throw new SelectedShellUnavailableError(selection.path);
    }
    return { provider: createPosixShellProvider(selection.path), selection };
  }
  return {
    provider: createShellProviderFromSelection(selection),
    selection,
  };
}

function createShellProviderFromSelection(
  selection: ExecutionShellSelection,
): BashShellProvider | undefined {
  if (!selection.path) return undefined;
  if (selection.dialect === "posix") {
    return createPosixShellProvider(selection.path);
  }
  return undefined;
}

function resolveEffectivePosixBashShellSelection(
  options: EffectiveBashShellResolveOptions,
): EffectiveBashShellResolution {
  const bashShell = resolvePosixBashShell(options.env, options.exists);
  if (!bashShell) {
    return legacyShellSelection();
  }
  const kind = posixShellKind(bashShell) ?? "bash";
  return {
    provider: createPosixShellProvider(bashShell),
    selection: shellSelection({
      dialect: "posix",
      displayName: kind,
      id: `auto:${kind}`,
      label: kind,
      path: bashShell,
      source: "auto-detected",
    }),
  };
}

function shellSelection(options: {
  dialect: ExecutionShellDialect;
  displayName: string;
  id?: string;
  label?: string;
  path: string;
  source: "auto-detected" | "user-config";
}): ExecutionShellSelection {
  return {
    dialect: options.dialect,
    display: { name: options.displayName },
    id: options.id,
    label: options.label,
    path: options.path,
    source: options.source,
  };
}

function legacyShellSelection(): EffectiveBashShellResolution {
  return {
    selection: {
      dialect: "legacy-shell",
      display: { name: "system shell" },
      source: "legacy-fallback",
    },
  };
}

function preferredPosixShellKinds(env: NodeJS.ProcessEnv): PosixShellKind[] {
  if (env.SHELL && posixShellKind(env.SHELL) === "bash") {
    return ["bash", "zsh"];
  }
  return ["zsh", "bash"];
}

function pathCandidates(kind: PosixShellKind, env: NodeJS.ProcessEnv): string[] {
  const pathValue = env.PATH;
  if (!pathValue) return [];

  return pathValue
    .split(delimiter)
    .filter(Boolean)
    .map((entry) => join(entry, kind));
}

function fixedPosixShellCandidates(kind: PosixShellKind): string[] {
  return FIXED_POSIX_SHELL_DIRS.map((dir) => join(dir, kind));
}

function posixShellKind(path: string): PosixShellKind | undefined {
  const name = basename(path);
  if (name.includes("bash")) return "bash";
  if (name.includes("zsh")) return "zsh";
  return undefined;
}

export function isExecutableCandidate(path: string, exists?: ExecutableCheck): boolean {
  if (exists) {
    return exists(path);
  }

  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}
