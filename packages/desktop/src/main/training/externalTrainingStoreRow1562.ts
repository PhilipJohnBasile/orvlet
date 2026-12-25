import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  EXTERNAL_TRAINING_MAX_EVENTS,
  EXTERNAL_TRAINING_MAX_UPLOAD_BYTES,
  externalTrainingJobSchema,
  externalTrainingProfileSchema,
  externalTrainingReviewSchema,
  type ExternalTrainingJob,
  type ExternalTrainingProfile,
} from "@orvlet/shared/train-and-export";

/** OS-backed sealing for provider secrets (the existing `CredentialEncryptionPort` shape). */
export interface ExternalTrainingEncryption {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export interface ExternalTrainingStoreOptions {
  readonly root: string;
  readonly encryption?: ExternalTrainingEncryption;
  readonly now?: () => number;
  readonly logger?: { info(message: string): void; warn(message: string): void };
}

export class CredentialMissingError extends Error {}

const FILE_LIMIT = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const isUUID = (value: string): boolean => UUID.test(value);
export function hostOf(baseURL: string): string {
  return new URL(baseURL).host;
}

export async function readPrivate(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > FILE_LIMIT) throw new Error("External training data is too large or is not a regular file.");
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

export async function writePrivate(path: string, content: string): Promise<void> {
  const staging = `${path}.pending-${randomUUID()}`;
  try {
    const handle = await open(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      await handle.writeFile(content, { encoding: "utf8" });
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

/** Private on-disk records, credentials and per-job serialization for external training. */
export class ExternalTrainingStoreRow1562 {
  readonly root: string;
  readonly now: () => number;
  readonly options: ExternalTrainingStoreOptions;
  readonly queues = new Map<string, Promise<unknown>>();
  ready: Promise<void> | undefined;

  constructor(options: ExternalTrainingStoreOptions) {
    this.options = options;
    this.root = resolve(options.root);
    this.now = options.now ?? Date.now;
  }

  get profilesDir() { return join(this.root, "profiles"); }
  get reviewsDir() { return join(this.root, "reviews"); }
  get jobsDir() { return join(this.root, "jobs"); }
  get artifactsDir() { return join(this.root, "artifacts"); }
  get credentialsFile() { return join(this.root, "credentials.json"); }

  async prepare(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("External training folders must be regular directories.");
    await chmod(this.root, 0o700);
    const rootReal = await realpath(this.root);
    for (const path of [this.profilesDir, this.reviewsDir, this.jobsDir, this.artifactsDir]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      const directory = await lstat(path);
      if (!directory.isDirectory() || directory.isSymbolicLink() || (await realpath(path)) !== join(rootReal, basename(path))) {
        throw new Error("External training folders must not redirect outside their owner directory.");
      }
      await chmod(path, 0o700);
    }
  }

  ensureReady(): Promise<void> {
    this.ready ??= (async () => {
      await this.prepare();
      await this.recover();
    })();
    return this.ready;
  }

  /** A restart cannot finish an in-flight submission: classify it without sending anything. */
  async recover(): Promise<void> {
    for (const job of await this.loadJobs()) {
      if (job.state !== "submitting") continue;
      const next = { ...job, events: [...job.events] };
      if (job.providerJobId) {
        next.state = "queued";
        this.event(next, "recovered", "Orvlet restarted after the provider accepted this job; polling resumes without resubmitting.");
      } else if (job.upload.providerFileId) {
        next.state = "submission-unconfirmed";
        this.event(next, "unconfirmed", "Orvlet stopped before the provider's job ID was recorded. Reconcile to look for it; nothing was resubmitted.");
      } else {
        next.state = "failed";
        next.stopReason = "abandoned";
        next.error = "Orvlet stopped before the upload was confirmed. No job was created.";
        this.event(next, "interrupted", next.error);
      }
      await this.saveJob(next);
    }
  }

  async loadDirectory<T>(directory: string, parse: (value: unknown) => T): Promise<T[]> {
    const names = (await readdir(directory)).filter((name) => /^[0-9a-f-]{36}\.json$/u.test(name)).sort();
    const values: T[] = [];
    for (const name of names) {
      try {
        values.push(parse(JSON.parse(await readPrivate(join(directory, name)))));
      } catch (error) {
        this.options.logger?.warn(`[external-training] ignored unreadable record ${name}: ${error instanceof Error ? error.message : "invalid"}`);
      }
    }
    return values;
  }

  loadJobs() { return this.loadDirectory(this.jobsDir, (value) => externalTrainingJobSchema.parse(value)); }
  loadProfiles() { return this.loadDirectory(this.profilesDir, (value) => externalTrainingProfileSchema.parse(value)); }
  loadReviews() { return this.loadDirectory(this.reviewsDir, (value) => externalTrainingReviewSchema.parse(value)); }

  async saveJob(job: ExternalTrainingJob): Promise<ExternalTrainingJob> {
    const next = externalTrainingJobSchema.parse({ ...job, updatedAt: this.now() });
    await writePrivate(join(this.jobsDir, `${next.id}.json`), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  }

  async job(id: string): Promise<ExternalTrainingJob> {
    if (!UUID.test(id)) throw new Error("Unknown external training job.");
    try {
      return externalTrainingJobSchema.parse(JSON.parse(await readPrivate(join(this.jobsDir, `${id}.json`))));
    } catch {
      throw new Error("Unknown external training job.");
    }
  }

  async profile(id: string): Promise<ExternalTrainingProfile> {
    if (!UUID.test(id)) throw new Error("Unknown external training profile.");
    try {
      return externalTrainingProfileSchema.parse(JSON.parse(await readPrivate(join(this.profilesDir, `${id}.json`))));
    } catch {
      throw new Error("Unknown external training profile.");
    }
  }

  /** Serializes work per job so cancel, poll and reconcile never interleave their writes. */
  serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.catch(() => undefined);
    this.queues.set(id, tail);
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    });
    return run;
  }

  event(job: ExternalTrainingJob, kind: string, message: string): void {
    const events = [...job.events, { at: this.now(), kind, message: message.slice(0, 600) }];
    (job as { events: ExternalTrainingJob["events"] }).events =
      events.length > EXTERNAL_TRAINING_MAX_EVENTS ? [events[0]!, ...events.slice(events.length - EXTERNAL_TRAINING_MAX_EVENTS + 1)] : events;
  }

  // ---- credentials -------------------------------------------------------------------------

  async credentialMap(): Promise<Record<string, string>> {
    try {
      const value = JSON.parse(await readPrivate(this.credentialsFile)) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter(([key, entry]) => UUID.test(key) && typeof entry === "string"));
    } catch {
      return {};
    }
  }

  credentialQueue: Promise<unknown> = Promise.resolve();
  async mutateCredentials(change: (map: Record<string, string>) => void): Promise<void> {
    const run = this.credentialQueue.then(async () => {
      const map = await this.credentialMap();
      change(map);
      await writePrivate(this.credentialsFile, `${JSON.stringify(map)}\n`);
    });
    this.credentialQueue = run.catch(() => undefined);
    await run;
  }

  async secret(profileId: string): Promise<string> {
    const sealed = (await this.credentialMap())[profileId];
    if (!sealed) throw new CredentialMissingError("No credential is saved for this provider profile.");
    if (!this.options.encryption) throw new CredentialMissingError("OS credential storage is unavailable.");
    try {
      const secret = await this.options.encryption.decrypt(sealed);
      if (!secret) throw new Error("empty");
      return secret;
    } catch {
      throw new CredentialMissingError("The saved credential could not be opened. Save it again.");
    }
  }

  scrub(text: string, secret: string | undefined): string {
    let value = text;
    if (secret) value = value.split(secret).join("[credential]");
    return value.replace(/\p{Cc}+/gu, " ").trim().slice(0, 400) || "The provider reported an error.";
  }

  // ---- views -------------------------------------------------------------------------------
  async readDataset(path: string, flavor: ExternalTrainingProfile["flavor"]): Promise<{ bytes: Buffer; sha256: string; records: number }> {
    if (flavor !== "openai-fine-tuning") throw new Error("Unsupported provider flavor.");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(() => {
      throw new Error("The dataset file cannot be opened (it must be a regular file, not a link).");
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error("The dataset path is not a regular file.");
      if (info.size === 0) throw new Error("The dataset file is empty.");
      if (info.size > EXTERNAL_TRAINING_MAX_UPLOAD_BYTES) throw new Error("The dataset file is larger than the 256 MiB upload limit.");
      const bytes = await handle.readFile();
      let records = 0;
      for (const [index, line] of bytes.toString("utf8").split("\n").entries()) {
        if (line.trim().length === 0) continue;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          throw new Error(`Line ${index + 1} is not valid JSON.`);
        }
        const messages = (value as { messages?: unknown } | null)?.messages;
        if (typeof value !== "object" || value === null || !Array.isArray(messages) || messages.length === 0) {
          throw new Error(`Line ${index + 1} needs a non-empty "messages" array for this provider format.`);
        }
        records += 1;
      }
      if (records === 0) throw new Error("The dataset has no records.");
      return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), records };
    } finally {
      await handle.close();
    }
  }
}
