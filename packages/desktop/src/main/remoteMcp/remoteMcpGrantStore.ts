// The sealed grant file of the remote MCP endpoint (specs/remote-mcp-oauth.md, "Ownership and
// time"): `{ version: 1, sealed }` where `sealed` is the OS-backed credential encryption of the
// registration key and the grants (token hashes only, never tokens). Writes are serialized and
// atomic; an unreadable or invalid file is reported and never overwritten.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ensureSingleLink } from "@orvlet/shared/node";
import { z } from "zod";
import { MCP_ACCESS_READ_ONLY_GRANT, mcpAccessGrantSchema } from "@orvlet/shared/mcp-access";
import type { EncryptionPort } from "../remoteControl/remoteControlStore.js";

export const REMOTE_MCP_GRANTS_FILE_NAME = "remote-mcp-grants.json";

const hash = z.string().regex(/^[0-9a-f]{64}$/u);

const grantSchema = z
  .object({
    grantId: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
    clientId: z.string().min(1).max(4096),
    clientName: z.string().min(1).max(200),
    redirectUri: z.string().min(1).max(512),
    returnOrigin: z.string().min(1).max(512),
    resource: z.string().min(1).max(512),
    approvedBy: z.union([
      z.object({ kind: z.literal("pairingCode") }).strict(),
      z.object({ kind: z.literal("browserSession"), deviceName: z.string().max(200) }).strict(),
    ]),
    approvedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
    accessHash: hash.nullable(),
    accessExpiresAt: z.number().int().nonnegative(),
    refreshHash: hash.nullable(),
    retiredRefreshHashes: z.array(hash).max(16),
    /** Access mode and scope (row 3061). Files written before it read as read-only with an empty scope. */
    access: mcpAccessGrantSchema.default(() => ({ ...MCP_ACCESS_READ_ONLY_GRANT, workspaces: [], launched: [] })),
  })
  .strict();

const persistedSchema = z
  .object({
    registrationKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
    grants: z.array(grantSchema).max(200),
  })
  .strict();

const fileSchema = z.object({ version: z.literal(1), sealed: z.string().min(1) }).strict();

export type RemoteMcpGrantRecord = z.infer<typeof grantSchema>;
export type RemoteMcpPersistedState = z.infer<typeof persistedSchema>;

export type RemoteMcpLoadResult =
  | { kind: "loaded"; state: RemoteMcpPersistedState }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };

export class RemoteMcpGrantStore {
  private writeChain: Promise<void> = Promise.resolve();
  /** Set when the file on disk could not be read; then nothing is ever written over it. */
  private refusedReason: string | null = null;

  constructor(
    private readonly filePath: string,
    private readonly encryption: EncryptionPort,
  ) {}

  async load(): Promise<RemoteMcpLoadResult> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      return this.refuse("The approved MCP clients file could not be read.");
    }
    let envelope: z.infer<typeof fileSchema>;
    try {
      envelope = fileSchema.parse(JSON.parse(raw));
    } catch {
      return this.refuse("The approved MCP clients file is not valid.");
    }
    try {
      return { kind: "loaded", state: persistedSchema.parse(JSON.parse(await this.encryption.decrypt(envelope.sealed))) };
    } catch {
      return this.refuse("Approved MCP clients could not be read with this Mac's keychain.");
    }
  }

  private refuse(reason: string): RemoteMcpLoadResult {
    this.refusedReason = reason;
    return { kind: "unreadable", reason };
  }

  /** Serialized, atomic write of the whole state. Rejects (writing nothing) when sealing fails. */
  save(state: RemoteMcpPersistedState): Promise<void> {
    const run = async () => {
      if (this.refusedReason) throw new Error(this.refusedReason);
      const sealed = await this.encryption.encrypt(JSON.stringify(persistedSchema.parse(state)));
      const content = `${JSON.stringify(fileSchema.parse({ version: 1, sealed }), null, 2)}\n`;
      await mkdir(dirname(this.filePath), { recursive: true });
      const write = async () => {
        const temporary = `${this.filePath}.${randomUUID()}.tmp`;
        try {
          // Exclusive creation: a planted name is never written through.
          await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
          await rename(temporary, this.filePath);
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => undefined);
          throw error;
        }
      };
      await write();
      await ensureSingleLink(this.filePath, write);
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }
}
