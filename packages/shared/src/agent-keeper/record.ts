// Folders and records of kept external agents (specs/external-agents.md, "Keep external agents
// running after quit"). One private folder per kept agent under `{home}/.orvlet/v2/run/agent-keepers`;
// the record is written atomically with mode 0600 and an unsafe or invalid record is removed, never
// used. Shares the folder rules of kept provider hosts.
import { createHash } from "node:crypto";
import { chmod, lstat, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ensurePrivateFolder } from "../provider-host/record.js";

export { ensurePrivateFolder, processIsAlive, removeStaleSocket } from "../provider-host/record.js";

const MAX_SOCKET_PATH_BYTES = 103;
const RECORD_FILE = "keeper.json";
const SOCKET_FILE = "keeper.sock";
/** Minutes a kept agent waits for a client before it ends (specs/external-agents.md). */
export const AGENT_KEEPER_IDLE_MINUTES = 30;
export const AGENT_KEEPER_PROTOCOL_VERSION = 1;
/** The keeper's process title; with the command line, what `ps` must show before a PID is signalled. */
export const AGENT_KEEPER_PROCESS_TITLE = "Orvlet agent keeper";
export const AGENT_KEEPER_SUBCOMMAND = ["external-agent", "__keeper"] as const;
/** The lock file that serializes finding, ending and starting a folder's keeper, and End all. */
export const AGENT_KEEPER_LOCK_FILE = "keeper.lock";
/**
 * The lock wait covers the worst case of a start (attach retries 1.2 s, a shutdown wait 2 s, an
 * orphan end 3 s plus ps and lsof, a keeper start up to 15 s): about 25 s, with margin.
 */
export const AGENT_KEEPER_LOCK_WAIT_MS = 60_000;

export const agentKeeperRecordSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("external-agent"),
    keeperPid: z.number().int().positive(),
    agentPid: z.number().int().positive(),
    socketPath: z.string().min(1).max(1024),
    token: z.string().regex(/^[0-9a-f]{64}$/u),
    agentId: z.string().min(1).max(200),
    startedAt: z.number().int().nonnegative(),
    /** When the agent exited by itself (written before the keeper ends what is left of its group). */
    agentExitedAt: z.number().int().nonnegative().optional(),
    idleMinutes: z.number().int().min(1).max(24 * 60),
    /** SHA-256 of the command, arguments, cwd and environment the agent was started with. */
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  })
  .strict();
export type AgentKeeperRecord = z.infer<typeof agentKeeperRecordSchema>;

/** Keeper control lines start with this byte; an agent line starting with it is dropped. */
export const AGENT_KEEPER_CONTROL_PREFIX = "\u0001";

/** What makes a kept agent the same agent: command, arguments, folder and environment. */
export function agentKeeperFingerprint(input: {
  command: string;
  args: readonly string[];
  cwd: string;
  /** Only the configured environment (the catalog entry's own variables), never per-launch ones. */
  env: Record<string, string>;
}): string {
  const env = Object.keys(input.env)
    .sort()
    .map((key) => [key, input.env[key]]);
  return createHash("sha256")
    .update(JSON.stringify({ command: input.command, args: input.args, cwd: input.cwd, env }))
    .digest("hex");
}

/** `{home}/.orvlet/v2/run/agent-keepers`, next to the kept provider hosts. */
export function agentKeepersRoot(home: string): string {
  return join(home, ".orvlet", "v2", "run", "agent-keepers");
}

/** One task binding: its workspace key (`workspaceIdentity?.trim() || workspacePath`), task and agent. */
export function agentKeeperKey(input: { workspaceKey: string; taskId: string; agentId: string }): string {
  return createHash("sha256")
    .update(`${input.workspaceKey}\0${input.taskId}\0${input.agentId}`)
    .digest("hex")
    .slice(0, 32);
}

export function agentKeeperFolder(home: string, key: string): string {
  if (!/^[0-9a-f]{32}$/u.test(key)) throw new Error("Invalid agent keeper key.");
  return join(agentKeepersRoot(home), key);
}

/** The socket path; a path over the Unix limit moves to a private folder in $TMPDIR. */
export async function agentKeeperSocketPath(folder: string): Promise<string> {
  const direct = join(folder, SOCKET_FILE);
  if (Buffer.byteLength(direct) <= MAX_SOCKET_PATH_BYTES) return direct;
  const short = join(tmpdir(), `orvlet-agent-${createHash("sha256").update(folder).digest("hex").slice(0, 16)}`);
  await ensurePrivateFolder(short);
  return join(short, SOCKET_FILE);
}

function ownedByMe(stat: { uid: number }): boolean {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

export async function writeAgentKeeperRecord(folder: string, record: AgentKeeperRecord): Promise<void> {
  await ensurePrivateFolder(folder);
  const target = join(folder, RECORD_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(agentKeeperRecordSchema.parse(record))}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await chmod(temporary, 0o600);
  await rename(temporary, target);
}

export async function removeAgentKeeperRecord(folder: string): Promise<void> {
  await rm(join(folder, RECORD_FILE), { force: true });
}

/**
 * Removes the record only while it is still the one that was read (same token), so a concurrent
 * start's newer record is never removed. A record that no longer reads is removed.
 */
export async function removeAgentKeeperRecordIf(folder: string, token: string | undefined): Promise<void> {
  if (token === undefined) {
    await removeAgentKeeperRecord(folder);
    return;
  }
  try {
    const raw = JSON.parse(await readFile(join(folder, RECORD_FILE), "utf8")) as { token?: unknown };
    if (raw.token !== token) return;
  } catch {
    // Unreadable or gone: nothing newer to protect.
  }
  await removeAgentKeeperRecord(folder);
}

export type AgentKeeperRecordRead =
  | { kind: "none" }
  | { kind: "record"; record: AgentKeeperRecord }
  | {
      kind: "unsafe";
      reason: string;
      /** From a record that is ours but does not validate (older Orvlet): end it as an orphan. */
      orphan?: { keeperPid: number; socketPath?: string };
    };

/** Reads a record; an unsafe or unreadable one is removed and reported, never used. */
export async function readAgentKeeperRecord(folder: string): Promise<AgentKeeperRecordRead> {
  const path = join(folder, RECORD_FILE);
  let stat;
  try {
    stat = await lstat(path);
  } catch {
    return { kind: "none" };
  }
  const refuse = async (reason: string): Promise<AgentKeeperRecordRead> => {
    await rm(path, { force: true }).catch(() => undefined);
    return { kind: "unsafe", reason };
  };
  try {
    const folderStat = await lstat(folder);
    if (!folderStat.isDirectory() || folderStat.isSymbolicLink() || !ownedByMe(folderStat) || (folderStat.mode & 0o077) !== 0) {
      return refuse("The agent keeper folder is not private.");
    }
  } catch {
    return { kind: "none" };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || !ownedByMe(stat) || (stat.mode & 0o077) !== 0) {
    return refuse("The agent keeper record has unsafe permissions.");
  }
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
    const parsed = agentKeeperRecordSchema.safeParse(raw);
    if (parsed.success) return { kind: "record", record: parsed.data };
    const loose = (raw ?? {}) as { keeperPid?: unknown; socketPath?: unknown };
    const refused = await refuse("The agent keeper record is not valid.");
    return typeof loose.keeperPid === "number" && Number.isInteger(loose.keeperPid) && loose.keeperPid > 0
      ? {
          ...(refused as { kind: "unsafe"; reason: string }),
          orphan: {
            keeperPid: loose.keeperPid,
            ...(typeof loose.socketPath === "string" ? { socketPath: loose.socketPath } : {}),
          },
        }
      : refused;
  } catch {
    return refuse("The agent keeper record could not be read.");
  }
}

/** Every agent keeper folder under the root (names that are keys only). */
export async function listAgentKeeperFolders(home: string): Promise<string[]> {
  const root = agentKeepersRoot(home);
  const names = await readdir(root).catch(() => [] as string[]);
  return names.filter((name) => /^[0-9a-f]{32}$/u.test(name)).map((name) => join(root, name));
}
