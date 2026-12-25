/**
 * Atomic, symlink-hardened persistence for acceleration component records, companion-terms
 * consent receipts, and channel preferences (specs/acceleration-component-provenance-row3250.md).
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  accelerationComponentChannelSchema,
  accelerationComponentConsentStoreSchema,
  accelerationComponentRecordSchema,
  type AccelerationComponentChannel,
  type AccelerationComponentConsentEntry,
  type AccelerationComponentId,
  type AccelerationComponentRecord,
} from "@orvlet/shared/acceleration-components";

const CONSENTS_FILE = "companion-consents.json";
const CHANNELS_FILE = ".channels.json";
const REVISION_PATTERN = /^[0-9a-f]{40}$/u;

const channelsStoreSchema = z.strictObject({
  version: z.literal(1),
  channels: z.record(z.string().min(1).max(64), accelerationComponentChannelSchema),
});

export type ComponentRecordRead =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly record: AccelerationComponentRecord }
  | { readonly kind: "damaged"; readonly reason: string };

export function sha256Buffer(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function sha256RegularFile(filePath: string): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) {
      throw new Error("Component file is linked or has an unexpected type.");
    }
    const bytes = await handle.readFile();
    return sha256Buffer(bytes);
  } finally {
    await handle.close();
  }
}

async function assertSafeDirectory(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(dir)) !== resolve(dir)) {
    throw new Error("Acceleration component storage path is linked or unexpected.");
  }
}

async function atomicWriteJson(directory: string, fileName: string, payload: unknown): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertSafeDirectory(directory);
  const tempPath = join(directory, `.${fileName}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(
      tempPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await assertSafeDirectory(directory);
    await rename(tempPath, join(directory, fileName));
  } finally {
    await rm(tempPath, { force: true });
  }
}

async function readSafeJson(filePath: string, maxBytes: number): Promise<unknown | undefined> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) {
      throw new Error("Unexpected storage file type, hardlink count, or size.");
    }
    return JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

export interface AccelerationComponentStore {
  readonly root: string;
  componentDirectory(id: AccelerationComponentId): string;
  buildDirectory(id: AccelerationComponentId, revision: string): string;
  readRecord(id: AccelerationComponentId): Promise<ComponentRecordRead>;
  writeRecord(record: AccelerationComponentRecord): Promise<void>;
  readConsents(): Promise<Record<string, AccelerationComponentConsentEntry>>;
  writeConsent(
    componentId: AccelerationComponentId,
    entry: AccelerationComponentConsentEntry | null,
  ): Promise<Record<string, AccelerationComponentConsentEntry>>;
  readChannels(): Promise<Record<string, AccelerationComponentChannel>>;
  writeChannel(
    componentId: AccelerationComponentId,
    channel: AccelerationComponentChannel,
  ): Promise<Record<string, AccelerationComponentChannel>>;
}

export function createAccelerationComponentStore(root: string): AccelerationComponentStore {
  const componentDirectory = (id: AccelerationComponentId) => join(root, id);
  const buildDirectory = (id: AccelerationComponentId, revision: string) => {
    if (!REVISION_PATTERN.test(revision)) {
      throw new Error("A component build directory must be named by its 40-character revision.");
    }
    return join(componentDirectory(id), revision);
  };

  return {
    root,
    componentDirectory,
    buildDirectory,

    async readRecord(id) {
      const dir = componentDirectory(id);
      try {
        await assertSafeDirectory(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
        return { kind: "damaged", reason: error instanceof Error ? error.message : String(error) };
      }
      try {
        const raw = await readSafeJson(join(dir, "install.json"), 65_536);
        if (raw === undefined) return { kind: "missing" };
        const parsed = accelerationComponentRecordSchema.safeParse(raw);
        if (!parsed.success || parsed.data.componentId !== id) {
          return { kind: "damaged", reason: "The component install record does not match the expected schema." };
        }
        return { kind: "ok", record: parsed.data };
      } catch (error) {
        return {
          kind: "damaged",
          reason: error instanceof Error ? error.message : "The component install record could not be read.",
        };
      }
    },

    async writeRecord(record) {
      const valid = accelerationComponentRecordSchema.parse(record);
      await atomicWriteJson(componentDirectory(valid.componentId), "install.json", valid);
    },

    async readConsents() {
      try {
        await assertSafeDirectory(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      }
      const raw = await readSafeJson(join(root, CONSENTS_FILE), 65_536);
      if (raw === undefined) return {};
      const parsed = accelerationComponentConsentStoreSchema.parse(raw);
      return { ...parsed.consents };
    },

    async writeConsent(componentId, entry) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const current = await this.readConsents();
      const next = { ...current };
      if (entry === null) delete next[componentId];
      else next[componentId] = entry;
      const storePayload = accelerationComponentConsentStoreSchema.parse({
        version: 1,
        consents: next,
      });
      await atomicWriteJson(root, CONSENTS_FILE, storePayload);
      return { ...storePayload.consents };
    },

    async readChannels() {
      try {
        await assertSafeDirectory(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      }
      const raw = await readSafeJson(join(root, CHANNELS_FILE), 16_384);
      if (raw === undefined) return {};
      return { ...channelsStoreSchema.parse(raw).channels };
    },

    async writeChannel(componentId, channel) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const current = await this.readChannels();
      const next = { ...current, [componentId]: channel };
      const payload = channelsStoreSchema.parse({ version: 1, channels: next });
      await atomicWriteJson(root, CHANNELS_FILE, payload);
      return { ...payload.channels };
    },


  };
}
