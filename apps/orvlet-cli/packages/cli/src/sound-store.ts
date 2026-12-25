// Sound project store (specs/sound-timeline.md "Ownership"): the single owner of
// <project>/sound-project.json and <project>/assets/. Writes are atomic; assets are write-once.
import { createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { soundProjectSchema, validateSoundProject, type SoundAsset, type SoundProject } from "@orvlet/shared/sound-project";
import { decodeWavMono16 } from "@orvlet/shared/sound-wav";

export const SOUND_PROJECT_FILE = "sound-project.json";

export class SoundStoreError extends Error {}

export const sha256Hex = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

export function projectPaths(dir: string) {
  const root = resolve(dir);
  return { root, file: join(root, SOUND_PROJECT_FILE), assets: join(root, "assets") };
}

export async function createProject(dir: string, project: SoundProject): Promise<void> {
  const paths = projectPaths(dir);
  await mkdir(paths.assets, { recursive: true });
  try {
    await stat(paths.file);
    throw new SoundStoreError(`${paths.file} already exists; it is not replaced.`);
  } catch (error) {
    if (error instanceof SoundStoreError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await saveProject(dir, project);
}

export async function loadProject(dir: string): Promise<{ project: SoundProject; sha256: string }> {
  const paths = projectPaths(dir);
  let text: string;
  try {
    text = await readFile(paths.file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new SoundStoreError(`No sound project at ${paths.root}; run \`orvlet sound new\` first.`);
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SoundStoreError(`${paths.file} is not valid JSON.`);
  }
  const parsed = soundProjectSchema.safeParse(raw);
  if (!parsed.success) throw new SoundStoreError(`${paths.file} is not a valid sound project: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? ""}`.trim());
  const problems = validateSoundProject(parsed.data);
  if (problems.length > 0) throw new SoundStoreError(`The project is inconsistent: ${problems.join(" ")}`);
  return { project: parsed.data, sha256: sha256Hex(text) };
}

export async function saveProject(dir: string, project: SoundProject): Promise<string> {
  const paths = projectPaths(dir);
  // Validate before any byte is written so an invalid edit can never make the project unloadable.
  const parsed = soundProjectSchema.safeParse(project);
  if (!parsed.success) throw new SoundStoreError(`Refusing to save an invalid sound project: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? ""}`.trim());
  const problems = validateSoundProject(parsed.data);
  if (problems.length > 0) throw new SoundStoreError(`Refusing to save an inconsistent sound project: ${problems.join(" ")}`);
  const text = `${JSON.stringify(project, null, 2)}\n`;
  const temporary = `${paths.file}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o644 });
  await rename(temporary, paths.file);
  return sha256Hex(text);
}

/** Exclusive create, then read-only; an existing file is never replaced. */
export async function writeAsset(dir: string, file: string, bytes: Uint8Array): Promise<void> {
  const target = join(projectPaths(dir).root, file);
  const handle = await open(target, "wx", 0o644);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  await chmod(target, 0o444);
}

/** Read an asset, re-hash it against the project record and decode it. */
export async function readAsset(dir: string, project: SoundProject, asset: SoundAsset): Promise<Float32Array> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(join(projectPaths(dir).root, asset.file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new SoundStoreError(`Asset file ${asset.file} is missing.`);
    throw error;
  }
  if (sha256Hex(bytes) !== asset.sha256) throw new SoundStoreError(`Asset ${asset.id} (${asset.file}) does not match its recorded SHA-256; it was changed after generation.`);
  const decoded = decodeWavMono16(bytes);
  if (decoded.sampleRate !== project.sampleRate) throw new SoundStoreError(`Asset ${asset.id} is ${decoded.sampleRate} Hz; the project is ${project.sampleRate} Hz.`);
  return decoded.samples;
}

export function nextId(existing: readonly string[], base: string): string {
  const stem = base.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48) || "item";
  let counter = 1;
  while (existing.includes(`${stem}-${counter}`)) counter += 1;
  return `${stem}-${counter}`;
}
