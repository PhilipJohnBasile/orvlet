import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { z } from "zod";
import type { ModelRevisionSource } from "@orvlet/shared/train-and-export";

/**
 * The identity a speech model is recorded under (specs/audio-adapter-training-v153-row-1558.md,
 * "Model identity"): a repository-style name and a revision, never a filesystem path. A revision
 * comes from the model's own provenance when it has some; otherwise it is a content digest over the
 * exact bytes, recorded as such and never presented as an upstream commit.
 */

export interface AudioModelIdentity {
  readonly id: string;
  readonly revision: string;
  readonly revisionSource: ModelRevisionSource;
}

const COMMIT = /^[0-9a-f]{40}$/u;
export const MODEL_SOURCE_FILE = "orvlet-model-source.json";

const modelSourceSchema = z
  .object({ schema: z.literal("orvlet.model-source"), repo: z.string().min(1).max(200).regex(/^[\w.-]+\/[\w.-]+$/u), revision: z.string().regex(COMMIT) })
  .strict();

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** `org--name` (Orvlet's and LM Studio's folder convention) becomes `org/name`; other names stay as they are. */
function repositoryName(folder: string): string {
  const parts = folder.split("--");
  return parts.length === 2 && parts[0] && parts[1] ? `${parts[0]}/${parts[1]}` : folder;
}

async function downloadMetadataCommit(directory: string): Promise<string | undefined> {
  const folder = join(directory, ".cache", "huggingface", "download");
  const names = (await readdir(folder).catch(() => [] as string[])).filter((name) => name.endsWith(".metadata")).sort();
  const commits = new Set<string>();
  for (const name of names) {
    const first = (await readFile(join(folder, name), "utf8").catch(() => "")).split("\n")[0]?.trim() ?? "";
    commits.add(COMMIT.test(first) ? first : "");
  }
  const [only] = [...commits];
  return commits.size === 1 && only ? only : undefined;
}

export async function resolveAudioModelIdentity(modelDirectory: string): Promise<AudioModelIdentity> {
  const real = await realpath(modelDirectory);
  const segments = real.split(sep);
  const snapshots = segments.lastIndexOf("snapshots");
  const snapshot = snapshots > 0 ? segments[snapshots + 1] : undefined;
  const cacheFolder = snapshots > 0 ? segments[snapshots - 1] : undefined;
  if (snapshot && COMMIT.test(snapshot) && cacheFolder?.startsWith("models--")) {
    return { id: repositoryName(cacheFolder.slice("models--".length)), revision: snapshot, revisionSource: "huggingface-snapshot" };
  }
  const name = repositoryName(basename(real));
  const commit = await downloadMetadataCommit(real);
  if (commit) return { id: name, revision: commit, revisionSource: "huggingface-download-metadata" };
  const sourceFile = await readFile(join(real, MODEL_SOURCE_FILE), "utf8").then(
    (text) => modelSourceSchema.safeParse(JSON.parse(text)),
    () => undefined,
  );
  if (sourceFile?.success) return { id: sourceFile.data.repo, revision: sourceFile.data.revision, revisionSource: "model-source-file" };

  const lines: string[] = [];
  for (const entry of (await readdir(real)).sort()) {
    if (entry.startsWith(".")) continue;
    const path = join(real, entry);
    if (!(await stat(path)).isFile()) continue;
    lines.push(`${entry}:${await sha256File(path)}`);
  }
  if (lines.length === 0) throw new Error("The model folder has no files to identify it by.");
  return { id: name, revision: `sha256:${createHash("sha256").update(lines.join("\n")).digest("hex")}`, revisionSource: "content-digest" };
}
