// Orvlet's private state under the Linux command sandbox (specs/command-sandbox.md). Seatbelt
// matches private paths by regex at access time; bubblewrap can only mount over paths that exist when
// the command starts. This module turns the shared private-state locations into mounts:
// - existing private folders get an empty tmpfs and private files (matched by name prefix)
//   /dev/null, so their content cannot be read;
// - write-protected files, folders and storage areas are bound read-only, and the storage subfolders
//   that commands may write are bound read-write again when they were writable before;
// - folders that may not be replaced are bound onto themselves, which makes rename and removal fail;
// - existing host folders that Seatbelt denies by name (terminal host, provider hosts, the server's
//   short socket) get an empty tmpfs as well (findBubblewrapHostFolders).
// Missing non-Herd folders are skipped; the configured Herd folder must exist before setup.

import { existsSync, lstatSync, readdirSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { OrvletPrivateStateLocations } from "./private-state-rules.js";

/**
 * Names of the host folders in a temporary folder that the Seatbelt profile denies by regex
 * (seatbelt-profile.ts, private-state-rules.ts): the terminal host `orvlet-th-<uid>-<hash>`
 * (specs/persistent-terminals.md), a kept provider host's short socket `orvlet-provider-<hex>`
 * (specs/persistent-provider-hosts.md) and the headless server's short socket `orvlet-serve-<uid>`.
 */
const TEMPORARY_HOST_FOLDER_NAMES: readonly RegExp[] = [
  /^orvlet-th-[0-9]+-[0-9a-f]+$/u,
  /^orvlet-provider-[0-9a-f]+$/u,
  /^orvlet-serve-[0-9]+$/iu,
  /^orvlet-mcp-[0-9a-f]{16}$/iu,
  /^orvlet-agent-[0-9a-f]{16}$/iu,
];

async function realDirectory(path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    const info = await lstat(real);
    return info.isDirectory() && !info.isSymbolicLink() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The existing host folders whose tokens and sockets let a command act outside the sandbox
 * (specs/command-sandbox.md, Linux): the named folders directly in each temporary folder and
 * `v2/run/provider-hosts` of each storage root. Seatbelt matches them by name at access time;
 * bubblewrap can only mount over what exists, so they are listed when the command starts. Only real
 * folders are returned (a symbolic link with such a name is skipped: the hosts refuse one, and
 * mounting through it would cover its target instead).
 */
export async function findBubblewrapHostFolders(input: {
  temporaryFolders: readonly string[];
  storageRoots: readonly string[];
}): Promise<string[]> {
  const found = new Set<string>();
  const temporary = new Set<string>();
  for (const folder of input.temporaryFolders) {
    if (!isAbsolute(folder)) continue;
    const real = await realDirectory(folder);
    if (real) temporary.add(real);
  }
  for (const folder of temporary) {
    const names = await readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      if (!TEMPORARY_HOST_FOLDER_NAMES.some((pattern) => pattern.test(name))) continue;
      const path = join(folder, name);
      const info = await lstat(path).catch(() => undefined);
      if (info?.isDirectory() && !info.isSymbolicLink()) found.add(path);
    }
  }
  for (const root of input.storageRoots) {
    if (!isAbsolute(root)) continue;
    const real = await realDirectory(join(root, "v2", "run", "provider-hosts"));
    if (real) found.add(real);
  }
  return [...found];
}

export interface BubblewrapPrivateStateMounts {
  hiddenFolders: string[];
  hiddenFiles: string[];
  readOnly: string[];
  /** Re-bound read-write after `readOnly`, only where the command could already write. */
  writable: string[];
  /** Bound onto themselves so they cannot be renamed, replaced or removed (read-write / read-only). */
  fixedWritable: string[];
  fixedReadOnly: string[];
}

export interface BubblewrapPrivateStateFs {
  exists(path: string): boolean;
  isDirectory(path: string): boolean;
  isSymbolicLink(path: string): boolean;
  list(path: string): string[];
}

export const NODE_BUBBLEWRAP_PRIVATE_STATE_FS: BubblewrapPrivateStateFs = {
  exists: (path) => existsSync(path),
  isDirectory: (path) => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  isSymbolicLink: (path) => {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  },
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
};

const isInside = (path: string, root: string) =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

function hasSymbolicLinkComponent(path: string, fs: BubblewrapPrivateStateFs): boolean {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const component of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, component);
    if (fs.isSymbolicLink(current)) return true;
  }
  return false;
}

/** Existing entries of `prefixPath`'s folder whose names start with its last segment. */
function withPrefix(prefixPath: string, fs: BubblewrapPrivateStateFs): string[] {
  const folder = dirname(prefixPath);
  const prefix = basename(prefixPath);
  return fs
    .list(folder)
    .filter((name) => name.startsWith(prefix))
    .map((name) => join(folder, name));
}

export function planBubblewrapPrivateStateMounts(input: {
  locations: OrvletPrivateStateLocations;
  /** Roots the command may write before private-state rules apply. */
  writableRoots: readonly string[];
  /** Existing real host folders (findBubblewrapHostFolders) that get an empty tmpfs as well. */
  hostFolders?: readonly string[];
  fs?: BubblewrapPrivateStateFs;
}): BubblewrapPrivateStateMounts {
  const fs = input.fs ?? NODE_BUBBLEWRAP_PRIVATE_STATE_FS;
  const { locations } = input;
  const writableBefore = (path: string) => input.writableRoots.some((root) => isInside(path, root));
  const unique = (paths: string[]) => [...new Set(paths)].filter((path) => fs.exists(path));

  // Bubblewrap creates missing mount destinations in argument order. Since writable binds are
  // already active by the time private-state mounts are applied, a missing target below one could
  // create a host directory. In the read-only root, the same mkdir may fail setup instead. Only
  // existing private directories are mounted; the configured Herd folder is required and fails closed
  // below when it cannot be safely mounted (specs/herd-sandbox-lifecycle.md).
  const desktopPrivateFolders: string[] = [];
  const desktopPrivateFilePrefixes: string[] = [];
  for (const area of locations.desktopPrivateAreas ?? []) {
    const roots = area.namePrefix ? withPrefix(area.path, fs) : [area.path];
    for (const root of roots) {
      for (const base of [root, join(root, "session")]) {
        for (const folder of area.folders) desktopPrivateFolders.push(join(base, folder));
        for (const prefix of area.filePrefixes) desktopPrivateFilePrefixes.push(join(base, prefix));
      }
    }
  }
  const hiddenFolders = unique([...locations.folders, ...desktopPrivateFolders]);
  for (const path of hiddenFolders) {
    if (fs.isSymbolicLink(path) || (fs.exists(path) && !fs.isDirectory(path))) {
      // Do not mount through a private-path leaf symlink, or over a file occupying that path.
      // Bubblewrap must not resolve this mount onto an unrelated folder.
      throw new Error(
        "A private-state folder is not a real directory; refusing to start the bubblewrap sandbox.",
      );
    }
  }
  for (const path of new Set(locations.requiredBubblewrapFolders ?? [])) {
    const absolute = isAbsolute(path) ? resolve(path) : undefined;
    if (
      !absolute ||
      hasSymbolicLinkComponent(absolute, fs) ||
      !fs.exists(absolute) ||
      !fs.isDirectory(absolute)
    ) {
      throw new Error(
        "The configured Herd folder is unavailable or unsafe for the bubblewrap sandbox; refusing to start the command.",
      );
    }
    if (!hiddenFolders.includes(absolute)) hiddenFolders.push(absolute);
  }
  // Already checked to be real folders when they were listed.
  for (const path of input.hostFolders ?? []) {
    if (isAbsolute(path) && !hiddenFolders.includes(path)) hiddenFolders.push(path);
  }
  const hiddenFiles = unique(
    [...locations.filePrefixes, ...desktopPrivateFilePrefixes].flatMap((prefix) => [
      prefix,
      ...withPrefix(prefix, fs),
    ]),
  ).filter(
    (path) => !fs.isDirectory(path) && !hiddenFolders.some((folder) => isInside(path, folder)),
  );

  const areaPaths: string[] = [];
  const writable: string[] = [];
  for (const area of locations.writeProtected.areas) {
    const paths = area.namePrefix ? withPrefix(area.path, fs) : [area.path];
    for (const path of paths) {
      areaPaths.push(path);
      for (const name of area.except) {
        const child = join(path, name);
        // The whole subfolder when it was writable, else each writable root inside it (a task
        // worktree under `worktrees`).
        if (writableBefore(child)) writable.push(child);
        else writable.push(...input.writableRoots.filter((root) => isInside(root, child)));
      }
    }
  }
  const readOnly = unique([
    ...areaPaths,
    ...locations.writeProtected.folders,
    ...locations.writeProtected.files,
  ]).filter(
    (path) => writableBefore(path) || input.writableRoots.some((root) => isInside(root, path)),
  );

  const fixed = unique([
    ...locations.writeProtected.fixedFolders,
    ...(locations.writeProtected.fixedChildren ?? []).flatMap(({ path, depth }) => {
      const children = fs.list(path).map((name) => join(path, name));
      return depth === 2
        ? [
            ...children,
            ...children.flatMap((child) => fs.list(child).map((name) => join(child, name))),
          ]
        : children;
    }),
  ]).filter((path) => fs.isDirectory(path));

  return {
    hiddenFolders,
    hiddenFiles,
    readOnly,
    writable: unique(writable),
    fixedWritable: fixed.filter(writableBefore),
    fixedReadOnly: fixed.filter((path) => !writableBefore(path)),
  };
}

/** bwrap arguments for the plan, in mount order (later mounts cover earlier ones). */
export function bubblewrapPrivateStateArgs(mounts: BubblewrapPrivateStateMounts): string[] {
  const args: string[] = [];
  // Read-only binds are recursive, so every writable re-bind comes after them.
  for (const path of mounts.readOnly) args.push("--ro-bind-try", path, path);
  for (const path of mounts.fixedReadOnly) args.push("--ro-bind-try", path, path);
  for (const path of mounts.fixedWritable) args.push("--bind-try", path, path);
  for (const path of mounts.writable) args.push("--bind-try", path, path);
  for (const path of mounts.hiddenFolders) args.push("--tmpfs", path);
  for (const path of mounts.hiddenFiles) args.push("--ro-bind", "/dev/null", path);
  return args;
}
