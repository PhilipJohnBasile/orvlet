// Reorganize memory as a reviewed new copy (specs/memory-reorganize.md, ledger row 1660). A
// background job reads the current memory folder and a bounded set of chosen past tasks, asks the
// user's chosen local or own-key model for a reorganized memory set, and writes it as a candidate
// beside the folder. The current memory is not touched until the user accepts all or part of the
// diff; discarding or cancelling leaves no candidate.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";

export const REORGANIZE_MAX_TASKS = 20;
export const REORGANIZE_MAX_MEMORIES = 200;
const MAX_TASK_EXCERPT = 6_000;
const MAX_BODY = 4_000;
const NAME = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const TYPES = new Set(["user", "feedback", "project", "reference", "decision"]);

/** Whole-word, case-insensitive: the way a phrase exclusion hides a memory. */
export function mentionsExcludedPhrase(text: string, phrases: readonly string[] | undefined): boolean {
  const words = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  return (phrases ?? []).some((phrase) => {
    const wanted = phrase.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    return wanted.length > 0 && words.includes(` ${wanted} `);
  });
}

export interface MemoryFile {
  name: string;
  description: string;
  type?: string;
  body: string;
}

export interface ReorganizeTask {
  taskId: string;
  title: string;
  temporary?: boolean;
  /** Plain text of the user's and assistant's messages, oldest first. */
  text: string;
}

export type ReorganizeCompletion = (request: { system: string; user: string; signal?: AbortSignal }) => Promise<string>;

export interface CandidateMemory extends MemoryFile {
  /** Task ids the entry is based on (at least one of the selected tasks, or none for kept entries). */
  sources: string[];
  /** Current memory names folded into this entry. */
  from: string[];
}

export type DiffKind = "new" | "merged" | "split" | "changed" | "unchanged" | "removed";

export interface ReorganizeDiffEntry {
  id: string;
  kind: DiffKind;
  name: string;
  before?: string[];
  description?: string;
  body?: string;
  sources: string[];
}

export interface ReorganizeCandidate {
  jobId: string;
  createdAt: number;
  /** SHA-256 of the current memory files when the job read them. */
  baseDigest: string;
  taskIds: string[];
  memories: CandidateMemory[];
  diff: ReorganizeDiffEntry[];
}

function parseMemoryFile(name: string, raw: string): MemoryFile {
  const match = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/u.exec(raw);
  const front = match?.[1] ?? "";
  const field = (key: string) => new RegExp(`^\\s*${key}:\\s*(.+)$`, "mu").exec(front)?.[1]?.trim().replace(/^["']|["']$/gu, "");
  const type = field("type");
  return { name, description: field("description") ?? "", ...(type ? { type } : {}), body: (match ? match[2] : raw)?.trim() ?? "" };
}

function serializeMemoryFile(memory: MemoryFile, extra: Record<string, string> = {}): string {
  const lines = ["---", `name: ${memory.name}`, `description: ${JSON.stringify(memory.description)}`];
  if (memory.type) lines.push("metadata:", `  type: ${memory.type}`);
  for (const [key, value] of Object.entries(extra)) lines.push(`${key}: ${value}`);
  lines.push("---", "", memory.body.trim(), "");
  return lines.join("\n");
}

/** Topic files of the memory folder (`MEMORY.md`, dot files and `archive/` are not memories). */
export async function readMemoryFolder(memoryDir: string): Promise<{ files: MemoryFile[]; digest: string; raw: Map<string, string> }> {
  const raw = new Map<string, string>();
  let entries: string[] = [];
  try {
    entries = (await readdir(memoryDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    entries = [];
  }
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".md") || entry === "MEMORY.md" || entry.startsWith(".")) continue;
    raw.set(entry.slice(0, -3), await readFile(join(memoryDir, entry), "utf8"));
  }
  const hash = createHash("sha256");
  for (const [name, content] of raw) hash.update(`${name}\0${content}\0`);
  return { files: [...raw].slice(0, REORGANIZE_MAX_MEMORIES).map(([name, content]) => parseMemoryFile(name, content)), digest: hash.digest("hex"), raw };
}

const SYSTEM =
  "You reorganize a person's long-term memory for a coding assistant. You get the current memory entries and excerpts of past tasks. " +
  "Return JSON only: {\"memories\": [{\"name\": kebab-case, \"description\": one line, \"type\": one of user|feedback|project|reference|decision, \"body\": markdown, \"sources\": [task ids the entry relies on], \"from\": [names of current entries folded into it]}]}. " +
  "Merge duplicates, split entries that mix topics, drop entries that are obsolete, and add durable facts from the tasks. Keep every useful current entry (list it in from). Do not invent facts.";

function firstJsonObject(text: string): unknown {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gu, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

function candidatesDir(memoryDir: string): string {
  // Beside the folder, never inside it: the memory loader never sees a candidate.
  return join(dirname(memoryDir), ".memory-candidates");
}

export function buildDiff(current: readonly MemoryFile[], memories: readonly CandidateMemory[]): ReorganizeDiffEntry[] {
  const byName = new Map(current.map((memory) => [memory.name, memory]));
  const uses = new Map<string, number>();
  for (const memory of memories) for (const name of memory.from) uses.set(name, (uses.get(name) ?? 0) + 1);
  const diff: ReorganizeDiffEntry[] = memories.map((memory, index) => {
    const before = memory.from.filter((name) => byName.has(name));
    let kind: DiffKind;
    if (before.length === 0) kind = "new";
    else if (before.length > 1) kind = "merged";
    else if ((uses.get(before[0]!) ?? 0) > 1) kind = "split";
    else {
      const old = byName.get(before[0]!)!;
      kind = old.name === memory.name && old.body.trim() === memory.body.trim() && old.description === memory.description ? "unchanged" : "changed";
    }
    return { id: `c${index}`, kind, name: memory.name, ...(before.length ? { before } : {}), description: memory.description, body: memory.body, sources: memory.sources };
  });
  for (const memory of current) {
    if (!uses.has(memory.name)) diff.push({ id: `r:${memory.name}`, kind: "removed", name: memory.name, before: [memory.name], sources: [] });
  }
  return diff;
}

/**
 * Runs the job. Temporary tasks are refused, at most 20 tasks are read, the current folder is only
 * read, and the candidate is written atomically beside it. An aborted job writes nothing.
 */
export async function runMemoryReorganizeJob(input: {
  memoryDir: string;
  tasks: readonly ReorganizeTask[];
  instructions?: string;
  complete: ReorganizeCompletion;
  signal?: AbortSignal;
  now?: () => number;
  /** The user's phrase exclusions (specs/memory-review-corrections.md): an entry naming one is dropped. */
  excludedPhrases?: readonly string[];
}): Promise<ReorganizeCandidate> {
  const tasks = input.tasks.filter((task) => !task.temporary);
  if (tasks.length === 0) throw new Error("Choose at least one saved task; temporary chats cannot be used.");
  if (tasks.length > REORGANIZE_MAX_TASKS) throw new Error(`Choose at most ${REORGANIZE_MAX_TASKS} tasks.`);
  input.signal?.throwIfAborted();
  const current = await readMemoryFolder(input.memoryDir);
  const user = JSON.stringify({
    instructions: input.instructions?.trim().slice(0, 2_000) ?? "",
    current: current.files.map((memory) => ({ ...memory, body: memory.body.slice(0, MAX_BODY) })),
    tasks: tasks.map((task) => ({ id: task.taskId, title: task.title, excerpt: redactSecretText(task.text).slice(-MAX_TASK_EXCERPT) })),
  });
  const raw = await input.complete({ system: SYSTEM, user, ...(input.signal ? { signal: input.signal } : {}) });
  input.signal?.throwIfAborted();
  const parsed = firstJsonObject(raw) as { memories?: unknown } | null;
  if (!parsed || !Array.isArray(parsed.memories)) throw new Error("The model did not return a memory set.");
  const taskIds = new Set(tasks.map((task) => task.taskId));
  const currentNames = new Set(current.files.map((memory) => memory.name));
  const seen = new Set<string>();
  const memories: CandidateMemory[] = [];
  for (const item of parsed.memories.slice(0, REORGANIZE_MAX_MEMORIES)) {
    const value = item as Record<string, unknown>;
    const name = typeof value.name === "string" ? value.name.trim().toLowerCase() : "";
    const body = typeof value.body === "string" ? value.body.trim() : "";
    if (!NAME.test(name) || seen.has(name) || !body) continue;
    seen.add(name);
    const type = typeof value.type === "string" && TYPES.has(value.type) ? value.type : undefined;
    const sources = Array.isArray(value.sources) ? [...new Set(value.sources.filter((id): id is string => typeof id === "string" && taskIds.has(id)))] : [];
    const from = Array.isArray(value.from) ? [...new Set(value.from.filter((old): old is string => typeof old === "string" && currentNames.has(old)))] : [];
    // A new entry must cite a selected task; a fact without a source is dropped, not invented.
    if (from.length === 0 && sources.length === 0) continue;
    if (mentionsExcludedPhrase(`${name} ${String(value.description ?? "")} ${body}`, input.excludedPhrases)) continue;
    memories.push({
      name,
      description: typeof value.description === "string" ? value.description.trim().slice(0, 300) : "",
      ...(type ? { type } : {}),
      body: redactSecretText(body).slice(0, MAX_BODY),
      sources,
      from,
    });
  }
  if (memories.length === 0) throw new Error("The model returned no usable memory entries.");
  const candidate: ReorganizeCandidate = {
    jobId: randomUUID(),
    createdAt: (input.now ?? Date.now)(),
    baseDigest: current.digest,
    taskIds: [...taskIds],
    memories,
    diff: buildDiff(current.files, memories),
  };
  input.signal?.throwIfAborted();
  const dir = candidatesDir(input.memoryDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${candidate.jobId}.json`);
  await writeFile(`${path}.tmp`, JSON.stringify(candidate, null, 2), { mode: 0o600 });
  if (input.signal?.aborted) {
    await rm(`${path}.tmp`, { force: true });
    input.signal.throwIfAborted();
  }
  await rename(`${path}.tmp`, path);
  return candidate;
}

export async function readReorganizeCandidate(memoryDir: string, jobId: string): Promise<ReorganizeCandidate | null> {
  if (!/^[0-9a-f-]{36}$/u.test(jobId)) return null;
  try {
    return JSON.parse(await readFile(join(candidatesDir(memoryDir), `${jobId}.json`), "utf8")) as ReorganizeCandidate;
  } catch {
    return null;
  }
}

export async function discardReorganizeCandidate(memoryDir: string, jobId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/u.test(jobId)) return;
  await rm(join(candidatesDir(memoryDir), `${jobId}.json`), { force: true });
}

/**
 * Applies the chosen diff entries (all when `entryIds` is "all"). Refuses when the memory folder
 * changed since the job read it. New, changed, merged and split entries are written; the current
 * files they replace and chosen removals move to `archive/`; MEMORY.md index lines follow.
 */
export async function acceptReorganizeCandidate(input: {
  memoryDir: string;
  jobId: string;
  entryIds: readonly string[] | "all";
}): Promise<{ written: string[]; archived: string[] }> {
  const candidate = await readReorganizeCandidate(input.memoryDir, input.jobId);
  if (!candidate) throw new Error("This reorganization is no longer available.");
  const current = await readMemoryFolder(input.memoryDir);
  if (current.digest !== candidate.baseDigest) throw new Error("Memory changed after the job read it. Run the reorganization again.");
  const chosen = candidate.diff.filter((entry) => entry.kind !== "unchanged" && (input.entryIds === "all" || input.entryIds.includes(entry.id)));
  const written: string[] = [];
  const archive = new Set<string>();
  const keep = new Set<string>();
  for (const entry of chosen) {
    if (entry.kind === "removed") {
      archive.add(entry.name);
      continue;
    }
    const memory = candidate.memories[Number(entry.id.slice(1))];
    if (!memory) continue;
    await writeFile(
      join(input.memoryDir, `${memory.name}.md`),
      serializeMemoryFile(memory, memory.sources.length ? { "reorganizedFrom": JSON.stringify(memory.sources) } : {}),
      { mode: 0o600 },
    );
    written.push(memory.name);
    keep.add(memory.name);
    for (const old of memory.from) archive.add(old);
  }
  const archived: string[] = [];
  if (archive.size > 0) await mkdir(join(input.memoryDir, "archive"), { recursive: true });
  for (const name of archive) {
    if (keep.has(name) || !current.raw.has(name)) continue;
    await rename(join(input.memoryDir, `${name}.md`), join(input.memoryDir, "archive", `${name}.md`));
    archived.push(name);
  }
  // MEMORY.md: drop lines that link archived files, add a line for each newly written file.
  const indexPath = join(input.memoryDir, "MEMORY.md");
  let index = "";
  try {
    index = await readFile(indexPath, "utf8");
  } catch {
    index = "";
  }
  const lines = index.split("\n").filter((line) => !archived.some((name) => line.includes(`(${name}.md)`)));
  for (const name of written) {
    if (lines.some((line) => line.includes(`(${name}.md)`))) continue;
    const memory = candidate.memories.find((item) => item.name === name)!;
    lines.push(`- [${name}](${name}.md) — ${memory.description || "reorganized memory"}`);
  }
  await writeFile(indexPath, `${lines.join("\n").replace(/\n+$/u, "")}\n`, { mode: 0o600 });
  await discardReorganizeCandidate(input.memoryDir, input.jobId);
  return { written, archived };
}
