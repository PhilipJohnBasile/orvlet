/** Main-owned immutable, explicitly reviewed preference sources. */
import { randomUUID } from "node:crypto";
import { mkdir, lstat, realpath, opendir, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { PREFERENCE_CURATION_MAX_BYTES, preferenceDraftSchema, preferenceSnapshotSchema, preferenceSourceJSONL, preparedDatasetIdSchema, type PreferenceDraft, type PreferenceSnapshot, type PreferenceSummary } from "@orvlet/shared/train-and-export";
import { datasetDigest, readBoundedDatasetFile } from "./datasetDecode.js";
const CAPACITY = 100;
export class PreferenceCurationStore {
  private saving: Promise<unknown> = Promise.resolve();
  constructor(private readonly root: string) {}
  private async ensureRoot() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if ((await lstat(this.root)).isSymbolicLink()) throw new Error("Curation storage must not be a symbolic link.");
  }
  async list(): Promise<PreferenceSummary[]> {
    await this.ensureRoot();
    const ids: string[] = [];
    const directory = await opendir(this.root);
    for await (const entry of directory) {
      if (entry.name.startsWith(".saving-")) continue;
      if (!entry.isDirectory() || !preparedDatasetIdSchema.safeParse(entry.name).success) throw new Error("Unexpected curation storage entry. Existing data was not changed.");
      ids.push(entry.name);
      if (ids.length > CAPACITY) throw new Error("Curation storage exceeds its 100-snapshot limit.");
    }
    const summaries: PreferenceSummary[] = [];
    for (const id of ids) {
      const { snapshot } = await this.load(id);
      summaries.push({ id, name: snapshot.draft.name, createdAt: snapshot.createdAt, pairs: snapshot.draft.pairs.length, sourceSHA256: snapshot.sourceSHA256 });
    }
    return summaries.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  }
  save(input: PreferenceDraft): Promise<PreferenceSnapshot> {
    // Snapshot caller data before queueing; all capacity checks and publication share this owner.
    const draft = preferenceDraftSchema.parse(input);
    const work = this.saving.then(() => this.saveOnce(draft));
    this.saving = work.catch(() => {});
    return work;
  }
  private async saveOnce(draft: PreferenceDraft): Promise<PreferenceSnapshot> {
    if ((await this.list()).length >= CAPACITY) throw new Error("Curation storage contains 100 snapshots. No existing snapshot was replaced.");
    const jsonl = preferenceSourceJSONL(draft);
    if (Buffer.byteLength(jsonl) > PREFERENCE_CURATION_MAX_BYTES) throw new Error("Exported preference data exceeds 1 MiB.");
    const id = randomUUID();
    const body = { version: 1 as const, id, createdAt: Date.now(), draft, sourceSHA256: datasetDigest(jsonl) };
    const snapshot = preferenceSnapshotSchema.parse({ ...body, manifestSHA256: datasetDigest(JSON.stringify(body)) });
    const staging = join(this.root, `.saving-${id}`);
    await mkdir(staging, { mode: 0o700 });
    try {
      await writeFile(join(staging, "source.jsonl"), jsonl, { flag: "wx", mode: 0o600 });
      await writeFile(join(staging, "manifest.json"), JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
      await rename(staging, join(this.root, id));
    } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
    return snapshot;
  }
  async load(id: string, expectedSHA256?: string) {
    preparedDatasetIdSchema.parse(id);
    await this.ensureRoot();
    const directory = join(this.root, id);
    if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== join(await realpath(this.root), id)) throw new Error("Curation directory must not be a symbolic link.");
    const read = async (name: string) => {
      const path = join(directory, name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Curation files must be independent regular files.");
      return (await readBoundedDatasetFile(path, PREFERENCE_CURATION_MAX_BYTES + 4096)).toString("utf8");
    };
    const snapshot = preferenceSnapshotSchema.parse(JSON.parse(await read("manifest.json")));
    const { manifestSHA256, ...body } = snapshot;
    const jsonl = await read("source.jsonl");
    if (snapshot.id !== id || datasetDigest(JSON.stringify(body)) !== manifestSHA256 || datasetDigest(jsonl) !== snapshot.sourceSHA256 || preferenceSourceJSONL(snapshot.draft) !== jsonl || (expectedSHA256 !== undefined && expectedSHA256 !== snapshot.sourceSHA256)) throw new Error("Curation content or identity changed. Reload and review the exact saved snapshot.");
    return { snapshot, jsonl, path: join(directory, "source.jsonl") };
  }
}
