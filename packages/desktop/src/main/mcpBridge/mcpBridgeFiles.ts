// Where the local MCP bridge lives and how its files are created (specs/mcp-server-mode.md,
// "Transport and authentication"): a private folder in the user data folder (or, when the socket
// path would be too long, in the user's temporary folder), a socket, and the bridge file with the
// token. Everything fails closed when a folder is not private. Electron-free.
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  MCP_BRIDGE_DIR_NAME,
  MCP_BRIDGE_FILE_NAME,
  MCP_BRIDGE_MAX_SOCKET_PATH_BYTES,
  MCP_BRIDGE_PROTOCOL_VERSION,
  MCP_BRIDGE_SOCKET_NAME,
  type McpBridgeFile,
} from "@orvlet/shared/mcp-bridge";

export interface McpBridgePaths {
  /** `{userData}/mcp-bridge`, holds the bridge file (and the socket when it fits). */
  dir: string;
  bridgeFile: string;
  /** The folder of the socket: `dir`, or a private folder in the temporary folder. */
  socketDir: string;
  socketPath: string;
}

export class McpBridgeFileError extends Error {}

export function resolveMcpBridgePaths(userDataPath: string, tmpDir: string): McpBridgePaths {
  const dir = join(userDataPath, MCP_BRIDGE_DIR_NAME);
  const preferred = join(dir, MCP_BRIDGE_SOCKET_NAME);
  if (Buffer.byteLength(preferred) <= MCP_BRIDGE_MAX_SOCKET_PATH_BYTES) {
    return { dir, bridgeFile: join(dir, MCP_BRIDGE_FILE_NAME), socketDir: dir, socketPath: preferred };
  }
  const hash = createHash("sha256").update(userDataPath).digest("hex").slice(0, 16);
  const socketDir = join(tmpDir, `orvlet-mcp-${hash}`);
  return {
    dir,
    bridgeFile: join(dir, MCP_BRIDGE_FILE_NAME),
    socketDir,
    socketPath: join(socketDir, MCP_BRIDGE_SOCKET_NAME),
  };
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** Creates the folder with mode 0700, or checks and tightens an existing one. */
export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  const uid = currentUid();
  if (!info.isDirectory() || info.isSymbolicLink() || (uid !== undefined && info.uid !== uid)) {
    throw new McpBridgeFileError("The bridge folder is not private.");
  }
  if ((info.mode & 0o777) !== 0o700) await chmod(path, 0o700);
}

/** Removes a socket left behind by an earlier run; anything else at that path is an error. */
export async function removeStaleSocket(path: string): Promise<void> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    return;
  }
  if (!info.isSocket()) throw new McpBridgeFileError("Something that is not the bridge socket is in the bridge folder.");
  await unlink(path);
}

export function createMcpBridgeToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Writes the bridge file atomically with mode 0600. */
export async function writeMcpBridgeFile(path: string, content: Omit<McpBridgeFile, "version">): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const file: McpBridgeFile = { version: MCP_BRIDGE_PROTOCOL_VERSION, ...content };
  try {
    await writeFile(temporary, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Removes the bridge file and the socket (best effort; used when turning off and on quit). */
export async function removeMcpBridgeArtifacts(paths: McpBridgePaths): Promise<void> {
  await rm(paths.bridgeFile, { force: true }).catch(() => undefined);
  await removeStaleSocket(paths.socketPath).catch(() => undefined);
}

/** The stored "Use Orvlet from other apps" switch; anything unreadable is off. */
export async function readMcpBridgeEnabled(storePath: string): Promise<boolean> {
  try {
    const stored: unknown = JSON.parse(await readFile(storePath, "utf8"));
    return (
      typeof stored === "object" &&
      stored !== null &&
      (stored as { version?: unknown }).version === 1 &&
      (stored as { enabled?: unknown }).enabled === true
    );
  } catch {
    return false;
  }
}

export async function writeMcpBridgeEnabled(storePath: string, enabled: boolean): Promise<void> {
  await mkdir(dirname(storePath), { recursive: true });
  const temporary = `${storePath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, enabled })}\n`, { mode: 0o600 });
  await rename(temporary, storePath).catch(async (error: unknown) => {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  });
}
