// Revision history of agent profile files (specs/agent-profiles.md, "Revisions"). Before Settings
// overwrites, renames, deletes or restores a profile file, its previous content is kept as a
// revision under `<storage root>/agent-revisions/<key>/`, where the key is derived from the file's
// absolute path. Revisions stay on this machine, never in the project folder.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentRevisionReason, AgentRevisionSummary } from "@orvlet/shared";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";

export const MAX_AGENT_REVISIONS = 50;
const REVISION_FILE = /^(\d{13})-(\d{4})-(edit|delete|restore|rename)\.md$/;

interface RevisionMeta {
  version: 1;
  filePath: string;
}

export function agentRevisionKey(filePath: string): string {
  return createHash("sha256").update(resolve(filePath)).digest("hex").slice(0, 24);
}

function revisionDir(root: string, filePath: string): string {
  return join(root, agentRevisionKey(filePath));
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function describe(content: string): string | undefined {
  const match = /^description:\s*(.+)$/m.exec(content);
  const value = match?.[1]?.trim().replace(/^["']|["']$/g, "");
  return value ? value.slice(0, 200) : undefined;
}

/** Keeps `content` as a revision of `filePath`. Returns the revision id. */
export async function recordAgentRevision(
  root: string,
  filePath: string,
  content: string,
  reason: AgentRevisionReason,
  now: number = Date.now(),
): Promise<string> {
  const dir = revisionDir(root, filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const meta: RevisionMeta = { version: 1, filePath: resolve(filePath) };
  await atomicWriteText(join(dir, "meta.json"), `${JSON.stringify(meta)}\n`);
  const existing = await listRevisionFiles(dir);
  // Same millisecond: a sequence number keeps the order stable and the names unique.
  let sequence = 0;
  const stamp = String(now).padStart(13, "0");
  while (existing.some((name) => name.startsWith(`${stamp}-${String(sequence).padStart(4, "0")}-`))) sequence += 1;
  const id = `${stamp}-${String(sequence).padStart(4, "0")}-${reason}`;
  await atomicWriteText(join(dir, `${id}.md`), content);
  const all = await listRevisionFiles(dir);
  for (const name of all.slice(0, Math.max(0, all.length - MAX_AGENT_REVISIONS))) {
    await rm(join(dir, name), { force: true });
  }
  return id;
}

async function listRevisionFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => REVISION_FILE.test(name)).sort();
}

/** Newest first. */
export async function listAgentRevisions(root: string, filePath: string): Promise<AgentRevisionSummary[]> {
  const dir = revisionDir(root, filePath);
  const names = await listRevisionFiles(dir);
  const result: AgentRevisionSummary[] = [];
  for (const name of names.reverse()) {
    const match = REVISION_FILE.exec(name);
    if (!match) continue;
    const content = (await readText(join(dir, name))) ?? "";
    const description = describe(content);
    result.push({
      id: name.slice(0, -".md".length),
      savedAt: Number(match[1]),
      reason: match[3] as AgentRevisionReason,
      size: content.length,
      ...(description ? { description } : {}),
    });
  }
  return result;
}

export async function readAgentRevision(root: string, filePath: string, revisionId: string): Promise<string> {
  if (!REVISION_FILE.test(`${revisionId}.md`)) throw new Error("Unknown revision.");
  const content = await readText(join(revisionDir(root, filePath), `${revisionId}.md`));
  if (content === null) throw new Error("This revision no longer exists.");
  return content;
}

/** Profile files under `agentsRoot` that were deleted but still have revisions. */
export async function listDeletedAgentFiles(
  root: string,
  agentsRoot: string,
  fileExists: (path: string) => Promise<boolean>,
): Promise<Array<{ filePath: string; latest: AgentRevisionSummary }>> {
  const keys = await readdir(root).catch(() => [] as string[]);
  const prefix = `${resolve(agentsRoot)}/`;
  const deleted: Array<{ filePath: string; latest: AgentRevisionSummary }> = [];
  for (const key of keys) {
    const metaText = await readText(join(root, key, "meta.json")).catch(() => null);
    if (!metaText) continue;
    let meta: RevisionMeta;
    try {
      meta = JSON.parse(metaText) as RevisionMeta;
    } catch {
      continue;
    }
    if (typeof meta.filePath !== "string" || !meta.filePath.startsWith(prefix) || meta.filePath.slice(prefix.length).includes("/")) continue;
    if (await fileExists(meta.filePath)) continue;
    const [latest] = await listAgentRevisions(root, meta.filePath);
    if (latest) deleted.push({ filePath: meta.filePath, latest });
  }
  return deleted.sort((a, b) => b.latest.savedAt - a.latest.savedAt);
}
