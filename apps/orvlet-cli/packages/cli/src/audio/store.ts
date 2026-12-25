// Project directory I/O for `orvlet audio` (specs/audio-editing-and-separation.md): the project
// file, the append-only history, hashing and atomic writes.
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { editOperationSchema } from "@orvlet/shared/audio-edit";

export const AUDIO_PROJECT_FORMAT = "orvlet.audio-project";

const sourceSchema = z.object({
  id: z.string(),
  label: z.string(),
  file: z.string(),
  sha256: z.string().length(64),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().positive(),
  frames: z.number().int().nonnegative(),
  durationSeconds: z.number().nonnegative(),
  license: z.object({ name: z.string().min(1), note: z.string().optional() }),
  origin: z.object({
    kind: z.enum(["import", "separation-target", "separation-residual", "restoration", "restoration-residual"]),
    parent: z.string().optional(),
    jobId: z.string().optional(),
    route: z.string().optional(),
    model: z.string().optional(),
    stem: z.string().optional(),
    /** The text description a text-guided route separated. */
    query: z.string().optional(),
    synthetic: z.boolean().optional(),
    limits: z.string().optional(),
  }),
  addedAt: z.string(),
});
export type AudioSource = z.infer<typeof sourceSchema>;

const editEntrySchema = z.object({
  id: z.string(),
  state: z.enum(["active", "undone"]),
  addedAt: z.string(),
  operation: editOperationSchema,
});
export type EditEntry = z.infer<typeof editEntrySchema>;

export const audioProjectSchema = z.object({
  format: z.literal(AUDIO_PROJECT_FORMAT),
  version: z.literal(1),
  name: z.string(),
  createdAt: z.string(),
  counters: z.object({ source: z.number().int(), edit: z.number().int(), job: z.number().int() }),
  sources: z.array(sourceSchema),
  edits: z.record(z.string(), z.array(editEntrySchema)),
  jobs: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["separate", "restore"]),
      state: z.enum(["completed", "cancelled", "failed"]),
      source: z.string(),
      route: z.string(),
      finishedAt: z.string(),
      outputs: z.array(z.string()),
    }),
  ),
});
export type AudioProject = z.infer<typeof audioProjectSchema>;

export class AudioCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function nowIso(): string {
  return new Date().toISOString();
}

export async function writeFileAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, data);
  await rename(temp, path);
}

export async function loadProject(dir: string): Promise<AudioProject> {
  let text: string;
  try {
    text = await readFile(join(dir, "project.json"), "utf8");
  } catch {
    throw new AudioCommandError(`No audio project at ${dir}: run \`orvlet audio init ${dir}\` first.`);
  }
  const parsed = audioProjectSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new AudioCommandError(`project.json is not a valid audio project: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return parsed.data;
}

export async function saveProject(dir: string, project: AudioProject): Promise<void> {
  await writeFileAtomic(join(dir, "project.json"), `${JSON.stringify(project, null, 2)}\n`);
}

export interface HistoryEntry {
  seq: number;
  at: string;
  action: string;
  source?: string;
  operation?: string;
  detail?: Record<string, unknown>;
}

export async function readHistory(dir: string): Promise<HistoryEntry[]> {
  let text = "";
  try {
    text = await readFile(join(dir, "history.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as HistoryEntry);
}

export async function appendHistory(dir: string, entry: Omit<HistoryEntry, "seq" | "at">): Promise<HistoryEntry> {
  const seq = (await readHistory(dir)).length + 1;
  const full: HistoryEntry = { seq, at: nowIso(), ...entry };
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, "history.jsonl"), `${JSON.stringify(full)}\n`);
  return full;
}

export function findSource(project: AudioProject, id: string): AudioSource {
  const source = project.sources.find((candidate) => candidate.id === id);
  if (!source) throw new AudioCommandError(`Unknown source "${id}". Known: ${project.sources.map((s) => s.id).join(", ") || "(none)"}.`);
  return source;
}

export async function readSourceVerified(dir: string, source: AudioSource): Promise<Uint8Array> {
  const bytes = new Uint8Array(await readFile(join(dir, source.file)));
  if (sha256Bytes(bytes) !== source.sha256) {
    throw new AudioCommandError(`Source ${source.id} (${source.file}) no longer matches its recorded SHA-256; refusing to use it.`);
  }
  return bytes;
}

export function activeOperations(project: AudioProject, sourceId: string) {
  return (project.edits[sourceId] ?? []).filter((entry) => entry.state === "active").map((entry) => entry.operation);
}
