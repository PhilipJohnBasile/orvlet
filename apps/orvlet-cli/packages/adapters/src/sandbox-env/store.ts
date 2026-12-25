// Durable Local Host records of portable sandbox environments (specs/portable-sandbox-environments.md):
// ~/.orvlet/cli/sandbox-environments/<name>/ holds the approved manifest, owner and lease, snapshots
// and the effect journal. Instances live in ~/.orvlet/workspace/sandbox-env-<instanceId>/. Every
// record is runtime-validated on read and written atomically (temporary file, fsync, rename).
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { sandboxEnvManifestSchema, type SandboxEnvManifest } from "./manifest.js";

export interface SandboxEnvPaths {
  stateRoot: string;
  instancesRoot: string;
}

export function sandboxEnvPaths(env: NodeJS.ProcessEnv): SandboxEnvPaths {
  const home = env.HOME?.trim() || homedir();
  return {
    stateRoot: join(home, ".orvlet", "cli", "sandbox-environments"),
    instancesRoot: join(home, ".orvlet", "workspace"),
  };
}

export const INSTANCE_PREFIX = "sandbox-env-";

export function instanceFolder(paths: SandboxEnvPaths, instanceId: string): string {
  return join(paths.instancesRoot, `${INSTANCE_PREFIX}${instanceId}`);
}

export function envFolder(paths: SandboxEnvPaths, name: string): string {
  return join(paths.stateRoot, name);
}

export function newId(prefix: string): string {
  return `${prefix}${randomBytes(8).toString("hex")}`;
}

const idSchema = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[0-9a-f]{16}$`, "u"));
export const instanceIdSchema = idSchema("i-");
export const leaseIdSchema = idSchema("l-");
export const snapshotIdSchema = idSchema("s-");
export const effectIdSchema = idSchema("e-");

export const approvedManifestSchema = z
  .object({ digest: z.string().regex(/^[0-9a-f]{64}$/u), manifest: sandboxEnvManifestSchema, approvedAt: z.string() })
  .strict();
export type ApprovedManifest = z.infer<typeof approvedManifestSchema>;

export const ownerRecordSchema = z
  .object({
    version: z.literal(1),
    name: z.string(),
    owner: z.object({ taskId: z.string().min(1).max(200), workspaceIdentity: z.string().nullable() }).strict(),
    uid: z.number().int().nullable(),
    lease: z
      .object({ id: leaseIdSchema, epoch: z.number().int().min(0), instanceId: instanceIdSchema, createdAt: z.string() })
      .strict(),
    /** `approved`: approved for the owner task, never created (lease epoch 0, no instance folder). */
    instanceState: z.enum(["approved", "live", "destroyed"]),
  })
  .strict();
export type OwnerRecord = z.infer<typeof ownerRecordSchema>;

export const instanceMarkerSchema = z
  .object({ name: z.string(), instanceId: instanceIdSchema, leaseId: leaseIdSchema, epoch: z.number().int() })
  .strict();
export type InstanceMarker = z.infer<typeof instanceMarkerSchema>;

const treeFileSchema = z
  .object({ path: z.string(), sha256: z.string(), size: z.number().int(), mode: z.number().int() })
  .strict();

export const snapshotRecordSchema = z
  .object({
    id: snapshotIdSchema,
    manifestDigest: z.string(),
    leaseEpoch: z.number().int(),
    instanceId: instanceIdSchema,
    files: z.array(treeFileSchema),
    digest: z.string(),
    createdAt: z.string(),
    approvedAt: z.string().nullable(),
  })
  .strict();
export type SnapshotRecord = z.infer<typeof snapshotRecordSchema>;

export const journalEntrySchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("intent"),
      effectId: effectIdSchema,
      leaseId: leaseIdSchema,
      instanceId: instanceIdSchema,
      argv: z.array(z.string()),
      at: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("result"),
      effectId: effectIdSchema,
      exitCode: z.number().int(),
      /** Processes the command left behind (detached descendants) that were killed after it ended. */
      stoppedProcesses: z.number().int().min(0).optional(),
      /** Processes still running or using the instance after the kill: the outcome stays uncertain. */
      lingering: z.array(z.object({ pid: z.number().int(), command: z.string() }).strict()).optional(),
      at: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("reconciled"),
      effectId: effectIdSchema,
      outcome: z.enum(["applied", "not-applied"]),
      at: z.string(),
    })
    .strict(),
]);
export type JournalEntry = z.infer<typeof journalEntrySchema>;

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
}

export async function readJson<T>(path: string, schema: z.ZodType<T>, label: string): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = schema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`The ${label} record at ${path} is invalid; it was not changed.`);
  return parsed.data;
}

export async function ensurePrivateFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

/** Appends one journal entry and syncs it before returning (an intent is durable before its effect). */
export async function appendJournal(folder: string, entry: JournalEntry): Promise<void> {
  const path = join(folder, "journal.jsonl");
  await appendFile(path, `${JSON.stringify(journalEntrySchema.parse(entry))}\n`, { mode: 0o600 });
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readJournal(folder: string): Promise<JournalEntry[]> {
  let text: string;
  try {
    text = await readFile(join(folder, "journal.jsonl"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => journalEntrySchema.parse(JSON.parse(line)));
}

export interface UncertainEffect {
  effectId: string;
  leaseId: string;
  instanceId: string;
  argv: string[];
  at: string;
  /** `no-result`: the CLI ended before recording one; `processes-remained`: the command left processes running. */
  reason: "no-result" | "processes-remained";
}

/**
 * Intents whose completion is unknown and that were not reconciled: no result was recorded, or the
 * result says processes the command started were still running after it ended.
 */
export function uncertainEffects(entries: readonly JournalEntry[]): UncertainEffect[] {
  const reconciled = new Set(entries.filter((entry) => entry.kind === "reconciled").map((entry) => entry.effectId));
  const results = new Map(
    entries.filter((entry): entry is Extract<JournalEntry, { kind: "result" }> => entry.kind === "result").map((entry) => [entry.effectId, entry]),
  );
  const uncertain: UncertainEffect[] = [];
  for (const entry of entries) {
    if (entry.kind !== "intent" || reconciled.has(entry.effectId)) continue;
    const result = results.get(entry.effectId);
    if (result && (result.lingering?.length ?? 0) === 0) continue;
    const { effectId, leaseId, instanceId, argv, at } = entry;
    uncertain.push({ effectId, leaseId, instanceId, argv, at, reason: result ? "processes-remained" : "no-result" });
  }
  return uncertain;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Exclusive lock on one environment's records (a file created with O_EXCL holding the pid). A lock
 * whose process is gone is taken over; a live holder makes the command refuse instead of waiting.
 */
export async function withEnvLock<T>(folder: string, label: string, action: () => Promise<T>): Promise<T> {
  await ensurePrivateFolder(folder);
  const path = join(folder, label);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(String(process.pid));
      await handle.close();
      try {
        return await action();
      } finally {
        await rm(path, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = Number((await readFile(path, "utf8").catch(() => "")).trim());
      if (Number.isInteger(holder) && holder > 0 && pidAlive(holder)) {
        throw new Error(`Environment is busy (${label === "run.lock" ? "a command is running" : "another change is in progress"}, process ${holder}).`, { cause: error });
      }
      await rm(path, { force: true });
    }
  }
  throw new Error("Could not lock the environment.");
}

/** The pid of a run holding the instance, when its process is alive. */
export async function liveRunPid(folder: string): Promise<number | undefined> {
  const holder = Number((await readFile(join(folder, "run.lock"), "utf8").catch(() => "")).trim());
  return Number.isInteger(holder) && holder > 0 && pidAlive(holder) ? holder : undefined;
}

export type { SandboxEnvManifest };
