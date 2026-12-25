// Which editors Orvlet can open files in, how it detects them, and the exact commands it runs to
// open a path (specs/external-editor.md, "Open in editor"). Pure and Electron-free so the argument
// building can be tested; openInEditor.ts executes the plan.
import { existsSync } from "node:fs";
import type { OpenInEditorOptions, OpenInEditorRemoteTarget } from "@orvlet/shared";

export interface EditorDef {
  id: string;
  name: string;
  /** macOS .app bundle path */
  appPath: string;
  appPathCandidates?: string[];
  /** CLI command name (if any) used to open a path; null falls back to `open -a` */
  command: string | null;
}

export const MAC_EDITOR_DEFS: EditorDef[] = [
  // Code editors
  { id: "vscode", name: "VS Code", appPath: "/Applications/Visual Studio Code.app", command: "code" },
  // Insiders is a separate app bundle with its own CLI; both can be installed at once.
  {
    id: "vscode-insiders",
    name: "VS Code Insiders",
    appPath: "/Applications/Visual Studio Code - Insiders.app",
    command: "code-insiders",
  },
  { id: "cursor", name: "Cursor", appPath: "/Applications/Cursor.app", command: "cursor" },
  { id: "trae", name: "Trae", appPath: "/Applications/Trae.app", command: null },
  { id: "zed", name: "Zed", appPath: "/Applications/Zed.app", command: "zed" },
  { id: "sublime", name: "Sublime Text", appPath: "/Applications/Sublime Text.app", command: "subl" },
  { id: "codebuddy", name: "CodeBuddy", appPath: "/Applications/CodeBuddy.app", command: null },
  { id: "qoder", name: "Qoder", appPath: "/Applications/Qoder.app", command: null },
  // JetBrains IDEs
  { id: "idea", name: "IntelliJ IDEA", appPath: "/Applications/IntelliJ IDEA.app", command: "idea" },
  { id: "idea-ce", name: "IntelliJ IDEA CE", appPath: "/Applications/IntelliJ IDEA CE.app", command: "idea" },
  { id: "webstorm", name: "WebStorm", appPath: "/Applications/WebStorm.app", command: "webstorm" },
  { id: "pycharm", name: "PyCharm", appPath: "/Applications/PyCharm.app", command: "pycharm" },
  { id: "goland", name: "GoLand", appPath: "/Applications/GoLand.app", command: "goland" },
  { id: "phpstorm", name: "PhpStorm", appPath: "/Applications/PhpStorm.app", command: "phpstorm" },
  { id: "rider", name: "Rider", appPath: "/Applications/Rider.app", command: "rider" },
  { id: "clion", name: "CLion", appPath: "/Applications/CLion.app", command: "clion" },
  { id: "rubymine", name: "RubyMine", appPath: "/Applications/RubyMine.app", command: "rubymine" },
  { id: "datagrip", name: "DataGrip", appPath: "/Applications/DataGrip.app", command: "datagrip" },
  // Terminals (the macOS Terminal lives under /System/Applications)
  { id: "terminal", name: "Terminal", appPath: "/System/Applications/Utilities/Terminal.app", command: null },
  { id: "iterm2", name: "iTerm", appPath: "/Applications/iTerm.app", command: null },
  { id: "ghostty", name: "Ghostty", appPath: "/Applications/Ghostty.app", command: null },
  { id: "warp", name: "Warp", appPath: "/Applications/Warp.app", command: null },
  // File managers
  { id: "finder", name: "Finder", appPath: "/System/Library/CoreServices/Finder.app", command: null },
  // QSpace has no CLI; it opens paths through `open -a`.
  { id: "qspace", name: "QSpace", appPath: "/Applications/QSpace.app", command: null },
  { id: "qspace-pro", name: "QSpace Pro", appPath: "/Applications/QSpace Pro.app", command: null },
];

/** The editor definitions for Orvlet's Apple Silicon macOS desktop app. */
export function editorDefsForPlatform(): EditorDef[] {
  return MAC_EDITOR_DEFS;
}

const VSCODE_FAMILY_IDS = new Set(["vscode", "vscode-insiders", "vscodium", "cursor"]);
const VSCODE_REMOTE_IDS = new Set(["vscode", "vscode-insiders"]);
const POSITION_SUFFIX_IDS = new Set(["zed", "sublime"]);
const JETBRAINS_IDS = new Set([
  "idea",
  "idea-ce",
  "webstorm",
  "pycharm",
  "goland",
  "phpstorm",
  "rider",
  "clion",
  "rubymine",
  "datagrip",
]);

/** The installed bundle of an editor: its first candidate path that exists. */
export function resolveEditorDefAppPath(def: EditorDef, exists: (path: string) => boolean = existsSync): string | null {
  const candidates = [def.appPath, ...(def.appPathCandidates ?? [])].filter((path) => path.trim().length > 0);
  return [...new Set(candidates)].find((candidate) => exists(candidate)) ?? null;
}

/** One way to open the path; openInEditor tries the steps in order until one succeeds. */
export type EditorOpenStep =
  | { kind: "exec"; file: string; args: string[] }
  | { kind: "showItemInFolder"; path: string }
  | { kind: "openPath"; path: string };

export type EditorOpenPlan = { ok: true; steps: EditorOpenStep[] } | { ok: false; error: string };

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function normalizeRemotePath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function encodeRemotePath(path: string): string {
  return normalizeRemotePath(path)
    .split("/")
    .map((segment, index) => (index === 0 ? "" : encodeURIComponent(segment)))
    .join("/");
}

function resolveVSCodeSshRemoteAuthority(target: Extract<OpenInEditorRemoteTarget, { kind: "ssh" }>): string {
  const sshConfigAlias = target.sshConfigAlias?.trim();
  if (sshConfigAlias) return sshConfigAlias;
  const username = target.username.trim();
  const host = target.host.trim();
  const userHost = username ? `${username}@${host}` : host;
  return target.port && target.port !== 22 ? `${userHost}:${target.port}` : userHost;
}

/** `vscode-remote://ssh-remote+<authority>/path`, the authority encoded as one URI component. */
export function buildVSCodeSshUri(path: string, target: Extract<OpenInEditorRemoteTarget, { kind: "ssh" }>): string {
  const encodedAuthority = encodeURIComponent(resolveVSCodeSshRemoteAuthority(target));
  return `vscode-remote://ssh-remote+${encodedAuthority}${encodeRemotePath(path)}`;
}

/**
 * The editor's own arguments to open a local path, at a line and column when given and supported:
 * VS Code and Cursor `--goto path:line:col`, Zed and Sublime `path:line:col`, JetBrains
 * `--line N --column C path`. Others (and folders) get the path alone.
 */
export function buildEditorPathArgs(editorId: string, path: string, line?: number, column?: number): string[] {
  if (!line) return [path];
  if (VSCODE_FAMILY_IDS.has(editorId)) return ["--goto", column ? `${path}:${line}:${column}` : `${path}:${line}`];
  if (POSITION_SUFFIX_IDS.has(editorId)) return [column ? `${path}:${line}:${column}` : `${path}:${line}`];
  if (JETBRAINS_IDS.has(editorId)) return ["--line", String(line), ...(column ? ["--column", String(column)] : []), path];
  return [path];
}

/**
 * The steps to open `path` in `editorId`. `pathKind` is what the caller found on disk; `line` and
 * `column` (1-based) apply to files only. A local path must be absolute, so it can never be read as
 * one of the editor's command-line options.
 */
export function planEditorOpen(input: {
  editorId: string;
  path: string;
  pathKind: "file" | "directory" | "unknown";
  options?: OpenInEditorOptions;
  defs?: readonly EditorDef[];
  exists?: (path: string) => boolean;
  platform?: NodeJS.Platform;
}): EditorOpenPlan {
  const def = (input.defs ?? editorDefsForPlatform()).find((editor) => editor.id === input.editorId);
  if (!def) return { ok: false, error: `unknown editor: ${input.editorId}` };
  const appPath = resolveEditorDefAppPath(def, input.exists) ?? def.appPath;
  const openApp = (args: string[]): EditorOpenStep[] => [
    { kind: "exec", file: "open", args: ["-a", appPath, ...args] },
  ];
  const options = input.options;
  const isFile = input.pathKind === "file" || options?.pathKind === "file";
  const line = isFile ? positiveInteger(options?.line) : undefined;
  const column = line ? positiveInteger(options?.column) : undefined;

  if (options?.remoteTarget?.kind === "ssh" && VSCODE_REMOTE_IDS.has(input.editorId)) {
    // A remote workspace path is not a local path: VS Code Remote-SSH opens it by URI (no position).
    const uri = buildVSCodeSshUri(input.path, options.remoteTarget);
    const args = [options.pathKind === "file" ? "--file-uri" : "--folder-uri", uri];
    return {
      ok: true,
      steps: [
        ...(def.command ? [{ kind: "exec" as const, file: def.command, args }] : []),
        ...openApp(["--args", ...args]),
      ],
    };
  }
  if (options?.remoteTarget?.kind === "wsl") {
    // WSL targets exist only in data saved by the retired Windows app; a WSL path is not a local path here.
    return { ok: false, error: "WSL workspaces cannot be opened on this computer" };
  }
  if (options?.remoteTarget) {
    return { ok: false, error: `${def.name} cannot open a remote workspace path` };
  }
  if (!input.path.startsWith("/")) {
    return { ok: false, error: "Only absolute paths can be opened in an editor" };
  }

  if (input.editorId === "finder") {
    return { ok: true, steps: [input.pathKind === "file" ? { kind: "showItemInFolder", path: input.path } : { kind: "openPath", path: input.path }] };
  }
  const pathArgs = buildEditorPathArgs(input.editorId, input.path, line, column);
  return {
    ok: true,
    steps: [
      ...(def.command ? [{ kind: "exec" as const, file: def.command, args: pathArgs }] : []),
      // `open -a` cannot pass a position; it opens the path.
      ...openApp([input.path]),
    ],
  };
}
