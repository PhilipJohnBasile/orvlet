// The last native compatibility identity this Host observed per Orvlet Engine encoder
// (specs/orvlet-engine-embedding-runtime-identity.md). Derived data: a missing, unreadable or
// invalid file means "unverified", which never matches a stored vector, and the next observation
// replaces it. Source documents, collections and indexes are never touched here.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { z } from "zod";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const identitySchema = z.string().min(1).max(2048).regex(/^\P{Cc}+$/u);
const fileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  encoders: z.record(z.string().min(1).max(2048), z.strictObject({ identity: identitySchema, observedAt: z.number().nonnegative() })),
});

export interface KnowledgeEngineIdentityObservations {
  /** The last identity observed for `model`, or undefined (never observed, or the file is invalid). */
  get(model: string): Promise<string | undefined>;
  /** Records the identity the engine just reported for `model`. */
  record(model: string, identity: string): Promise<void>;
}

export function isEngineEmbeddingIdentity(value: unknown): value is string {
  return identitySchema.safeParse(value).success;
}

export function createKnowledgeEngineIdentityObservations(directory: string, now: () => number = Date.now): KnowledgeEngineIdentityObservations {
  const path = join(directory, "engine-embedding-identity-v1.json");
  const logger = createServiceLogger("knowledge");
  async function read(): Promise<z.infer<typeof fileSchema> | undefined> {
    let content: string;
    try {
      content = await readFile(path, "utf8");
    } catch (error) {
      if ((error as { code?: unknown }).code !== "ENOENT") logger.warn("Engine embedding identity file is unreadable; treating encoders as unverified");
      return undefined;
    }
    const parsed = (() => {
      try {
        return fileSchema.safeParse(JSON.parse(content));
      } catch {
        return undefined;
      }
    })();
    if (!parsed?.success) {
      logger.warn("Engine embedding identity file is invalid; treating encoders as unverified");
      return undefined;
    }
    return parsed.data;
  }
  return {
    async get(model) {
      return (await read())?.encoders[model]?.identity;
    },
    async record(model, identity) {
      if (!isEngineEmbeddingIdentity(identity)) return;
      await withFileLock(path, async () => {
        const file = (await read()) ?? { schemaVersion: 1 as const, encoders: {} };
        if (file.encoders[model]?.identity === identity) return;
        file.encoders[model] = { identity, observedAt: now() };
        await atomicWritePrivateTextFile(path, JSON.stringify(file));
      });
    },
  };
}

/** Process-lifetime observations for hosts and tests without a knowledge directory. */
export function createMemoryEngineIdentityObservations(): KnowledgeEngineIdentityObservations {
  const encoders = new Map<string, string>();
  return {
    get: async (model) => encoders.get(model),
    record: async (model, identity) => {
      if (isEngineEmbeddingIdentity(identity)) encoders.set(model, identity);
    },
  };
}
