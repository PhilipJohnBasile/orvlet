// The private folder and attach record of a kept provider host (specs/persistent-provider-hosts.md,
// "Security model"). Shared by Main's keeper and the CLI's engine daemon. The folder is 0700 and owned by this user; the record is written atomically
// with mode 0600; a record in an unsafe folder or with unsafe permissions is ignored and removed.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** macOS limits a Unix socket path to 104 bytes including the terminator. */
const MAX_SOCKET_PATH_BYTES = 103;

export const providerHostRecordSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("orvlet-engine"),
    keeperPid: z.number().int().positive(),
    enginePid: z.number().int().positive(),
    socketPath: z.string().min(1).max(1024),
    token: z.string().regex(/^[0-9a-f]{64}$/u),
    startedAt: z.number().int().nonnegative(),
    idleMinutes: z.number().int().min(1).max(24 * 60),
    executablePath: z.string().min(1).max(4096),
    /** Who started the keeper: the Orvlet app, or `orvlet engine up` (absent in older records: the app). */
    origin: z.enum(["app", "cli"]).optional(),
  })
  .strict();
export type ProviderHostRecord = z.infer<typeof providerHostRecordSchema>;

const RECORD_FILE = "engine.json";
const SOCKET_FILE = "engine.sock";

function ownedByMe(stat: { uid: number }): boolean {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

/** Creates the folder with mode 0700, or refuses one that another user owns or others can read. */
export async function ensurePrivateFolder(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const stat = await lstat(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The provider host folder is not a folder.");
  if (!ownedByMe(stat)) throw new Error("The provider host folder belongs to another user.");
  if ((stat.mode & 0o077) !== 0) await chmod(folder, 0o700);
}

async function isPrivateFolder(folder: string): Promise<boolean> {
  try {
    const stat = await lstat(folder);
    return stat.isDirectory() && !stat.isSymbolicLink() && ownedByMe(stat) && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/** The socket path for a folder; a path over the Unix limit moves to a private folder in $TMPDIR. */
export async function providerHostSocketPath(folder: string): Promise<string> {
  const direct = join(folder, SOCKET_FILE);
  if (Buffer.byteLength(direct) <= MAX_SOCKET_PATH_BYTES) return direct;
  const short = join(tmpdir(), `orvlet-provider-${createHash("sha256").update(folder).digest("hex").slice(0, 16)}`);
  await ensurePrivateFolder(short);
  return join(short, SOCKET_FILE);
}

/** Removes a stale socket only when `lstat` says it is a socket. */
export async function removeStaleSocket(socketPath: string): Promise<void> {
  try {
    const stat = await lstat(socketPath);
    if (stat.isSocket()) await rm(socketPath, { force: true });
  } catch {
    // Nothing there.
  }
}

export async function writeProviderHostRecord(folder: string, record: ProviderHostRecord): Promise<void> {
  await ensurePrivateFolder(folder);
  const target = join(folder, RECORD_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await chmod(temporary, 0o600);
  await rename(temporary, target);
}

export async function removeProviderHostRecord(folder: string): Promise<void> {
  await rm(join(folder, RECORD_FILE), { force: true });
}

export type ProviderHostRecordRead =
  | { kind: "none" }
  | { kind: "record"; record: ProviderHostRecord }
  | { kind: "unsafe"; reason: string };

/** Reads the record; an unsafe or unreadable record is removed and reported, never used. */
export async function readProviderHostRecord(folder: string): Promise<ProviderHostRecordRead> {
  const path = join(folder, RECORD_FILE);
  let stat;
  try {
    stat = await lstat(path);
  } catch {
    return { kind: "none" };
  }
  const refuse = async (reason: string): Promise<ProviderHostRecordRead> => {
    await rm(path, { force: true }).catch(() => undefined);
    return { kind: "unsafe", reason };
  };
  if (!(await isPrivateFolder(folder))) return refuse("The provider host folder is not private.");
  if (!stat.isFile() || stat.isSymbolicLink() || !ownedByMe(stat) || (stat.mode & 0o077) !== 0) {
    return refuse("The provider host record has unsafe permissions.");
  }
  try {
    const parsed = providerHostRecordSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
    return parsed.success ? { kind: "record", record: parsed.data } : refuse("The provider host record is not valid.");
  } catch {
    return refuse("The provider host record could not be read.");
  }
}

/** True while a process with this id exists (and can be signalled by this user). */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The provider host folder of a desktop home: `{home}/.orvlet/v2/run/provider-hosts`, next to the
 * desktop settings file (`{home}/.orvlet/v2/setting.json`).
 */
export function providerHostFolderForHome(home: string): string {
  return join(home, ".orvlet", "v2", "run", "provider-hosts");
}
