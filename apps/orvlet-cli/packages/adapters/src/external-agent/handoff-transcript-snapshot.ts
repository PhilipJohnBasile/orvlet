// The private snapshot a handoff's read tool serves (specs/multi-ai-chat.md, row 3178): one file in its own 0700 folder.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function writeHandoffSnapshot(input: { taskId: string; title: string; messages: readonly string[] }): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-handoff-"));
  const file = join(dir, "transcript.json");
  await writeFile(file, JSON.stringify({ version: 1, ...input }), { mode: 0o600 });
  return { dir, file };
}

export const removeHandoffSnapshot = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true }).catch(() => undefined);
