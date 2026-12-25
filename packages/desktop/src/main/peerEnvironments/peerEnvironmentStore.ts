// Persistence for saved peer environments (specs/peer-environments.md): `{settings folder}/peer-environments.json`.
// Names, routes, certificate pins and choices are plain; each environment's device token is sealed with
// the OS-backed credential encryption. Writes are atomic; nothing is written when sealing fails.
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  LINK_ACCESS_MODES,
  PLACEMENT_PREFERENCES,
  routeSchema,
  SOURCE_CONTROL_SHARE_LEVELS,
} from "@orvlet/shared/peer-environments";

export interface EncryptionPort {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

const linkSchema = z
  .object({
    access: z.enum(LINK_ACCESS_MODES),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative().optional(),
    maxExpiresAt: z.number().int().nonnegative().optional(),
    renewedAt: z.number().int().nonnegative().optional(),
    revokedAt: z.number().int().nonnegative().optional(),
    /** The id the other machine knows this link by. */
    remoteLinkId: z.string().min(1).max(64).optional(),
  })
  .strict();

const environmentSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(64),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    pairedAt: z.number().int().nonnegative(),
    routes: z.array(routeSchema).min(1).max(16),
    sealedToken: z.string().min(1),
    link: linkSchema.optional(),
    placement: z.enum(PLACEMENT_PREFERENCES).default("normal"),
    sourceControl: z.enum(SOURCE_CONTROL_SHARE_LEVELS).default("off"),
  })
  .strict();
export type StoredEnvironment = z.infer<typeof environmentSchema>;

const fileSchema = z
  .object({
    version: z.literal(1),
    linksEnabled: z.boolean().default(false),
    autoBalance: z.boolean().default(false),
    localPlacement: z.enum(PLACEMENT_PREFERENCES).default("normal"),
    sharesSourceControl: z.enum(SOURCE_CONTROL_SHARE_LEVELS).default("off"),
    /** Shared labels of grouped checkouts, keyed by the lower-cased project name (row 3063). */
    groupLabels: z.record(z.string().min(1).max(200), z.string().min(1).max(80)).default({}),
    environments: z.array(environmentSchema).max(32),
  })
  .strict();
export type PeerEnvironmentFile = z.infer<typeof fileSchema>;

export function emptyPeerEnvironmentFile(): PeerEnvironmentFile {
  return { version: 1, linksEnabled: false, autoBalance: false, localPlacement: "normal", sharesSourceControl: "off", groupLabels: {}, environments: [] };
}

export class PeerEnvironmentStore {
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    readonly encryption: EncryptionPort,
  ) {}

  async load(): Promise<{ file: PeerEnvironmentFile; error: string | null }> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: emptyPeerEnvironmentFile(), error: null };
      return { file: emptyPeerEnvironmentFile(), error: "The saved environments could not be read." };
    }
    try {
      return { file: fileSchema.parse(JSON.parse(text)), error: null };
    } catch {
      // The original bytes stay in place; the next explicit change writes a new file.
      return { file: emptyPeerEnvironmentFile(), error: "The saved environments file is not valid and was left unchanged." };
    }
  }

  save(file: PeerEnvironmentFile): Promise<void> {
    const next = this.writing.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(fileSchema.parse(file), null, 2), { mode: 0o600 });
      try {
        await rename(temp, this.path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    });
    this.writing = next.catch(() => undefined);
    return next;
  }
}
