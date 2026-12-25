// The state file of one migration (specs/multi-repo-migration-pipeline.md, "State"). Written only by
// the running `orvlet migrate` process; validated when read.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { orvletCliDir } from "../serve/config-files.js";
import { writeJsonFileAtomic } from "../serve/file-io.js";

export const MIGRATION_STATUSES = ["pending", "running", "committed", "unchanged", "failed", "refused"] as const;
export type MigrationStatus = (typeof MIGRATION_STATUSES)[number];

const repositoryStateSchema = z.strictObject({
  path: z.string(),
  status: z.enum(MIGRATION_STATUSES),
  base: z.string().optional(),
  commit: z.string().optional(),
  changedFiles: z.array(z.string()).optional(),
  sessionId: z.string().optional(),
  error: z.string().optional(),
  checkOutput: z.string().optional(),
  /** Files the check changed that were left uncommitted (at most 50). */
  checkChangedFiles: z.array(z.string()).optional(),
});

export const migrationStateSchema = z.strictObject({
  version: z.literal(1),
  name: z.string(),
  spec: z.string(),
  branch: z.string(),
  repositories: z.array(repositoryStateSchema),
});

export type MigrationRepositoryState = z.infer<typeof repositoryStateSchema>;
export type MigrationState = z.infer<typeof migrationStateSchema>;

export function migrationStatePath(env: NodeJS.ProcessEnv, specRealPath: string): string {
  const key = createHash("sha256").update(specRealPath).digest("hex").slice(0, 24);
  return join(orvletCliDir(env), "migrations", `${key}.json`);
}

/** The stored state, or undefined when there is none. An unreadable file is an error, never a reset. */
export async function readMigrationState(path: string): Promise<MigrationState | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = migrationStateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${path} is not a valid migration state; delete it to start over.`);
  return parsed.data;
}

export async function writeMigrationState(path: string, state: MigrationState): Promise<void> {
  await writeJsonFileAtomic(path, state);
}

const CHECK_OUTPUT_KEEP = 4096;

export function tailOutput(text: string): string {
  return text.length > CHECK_OUTPUT_KEEP ? text.slice(-CHECK_OUTPUT_KEEP) : text;
}

/** The prompt of one repository: the migration, its own addition and what changed upstream. */
export function repositoryPrompt(input: {
  migrationPrompt: string;
  repositoryPrompt?: string;
  repositoryName: string;
  upstream: readonly MigrationRepositoryState[];
}): string {
  const parts = [
    `You are migrating the repository "${input.repositoryName}" as one step of a multi-repository migration.`,
    "",
    input.migrationPrompt.trim(),
  ];
  if (input.repositoryPrompt?.trim()) parts.push("", "For this repository:", input.repositoryPrompt.trim());
  const done = input.upstream.filter((entry) => entry.status === "committed" || entry.status === "unchanged");
  if (done.length > 0) {
    parts.push("", "Already migrated upstream:");
    for (const entry of done) {
      const name = entry.path.split("/").at(-1) ?? entry.path;
      if (entry.status === "unchanged") parts.push(`- ${name}: no changes were needed.`);
      else parts.push(`- ${name}: commit ${entry.commit?.slice(0, 12)}, changed ${(entry.changedFiles ?? []).join(", ") || "no files"}.`);
    }
  }
  parts.push("", "Make the changes in this repository only. Do not commit; Orvlet commits your changes after the check passes.");
  return parts.join("\n");
}
