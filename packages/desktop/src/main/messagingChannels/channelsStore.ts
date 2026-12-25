// `{home}/.orvlet/v2/messaging-channels.json` (specs/messaging-channels.md, "Storage"): channel
// settings and chat links in the clear, bot tokens sealed with the OS-backed credential encryption
// (Keychain on macOS). Writes are serialized and atomic (mode 0600); nothing is written when
// encryption fails. Electron-free.
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { ensureSingleLink } from "@orvlet/shared/node";
import { dirname } from "node:path";
import { z } from "zod";
import {
  MESSAGING_CHANNELS_MAX_CHANNELS,
  MESSAGING_CHANNELS_MAX_LINKS,
  messagingChannelConfigSchema,
  type MessagingChannelConfig,
} from "@orvlet/shared/messaging-channels";

export interface ChannelTokens {
  botToken: string;
  appToken?: string;
  /** A WeChat login's message host (row 1620). */
  baseUrl?: string;
  /** A WeChat login's bot id (row 1620). */
  accountId?: string;
}

export interface EncryptionPort {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

/** The longest saved WeChat `get_updates_buf` (row 1620). */
export const MESSAGING_CHANNELS_MAX_CURSOR_CHARS = 16_384;

const linkSchema = z
  .object({
    channelId: z.string().min(1).max(128),
    // Teams conversation ids are long (specs/messaging-channels.md, "Storage").
    chatId: z.string().min(1).max(512),
    taskId: z.string().min(1).max(128),
    workspace: z.string().max(4_096),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type ChannelLink = z.infer<typeof linkSchema>;

const fileSchema = z
  .object({
    version: z.literal(1),
    channels: z.array(messagingChannelConfigSchema).max(MESSAGING_CHANNELS_MAX_CHANNELS),
    links: z.array(linkSchema).max(MESSAGING_CHANNELS_MAX_LINKS),
    /** A WeChat channel's saved getupdates cursor (row 1620): a position, not a credential. */
    cursors: z.record(z.string().min(1).max(128), z.string().max(MESSAGING_CHANNELS_MAX_CURSOR_CHARS)).optional(),
    sealed: z.string().nullable(),
  })
  .strict();

const tokensSchema = z.record(
  z.string(),
  z
    .object({
      botToken: z.string().min(1),
      appToken: z.string().min(1).optional(),
      baseUrl: z.string().min(1).max(2_048).optional(),
      accountId: z.string().min(1).max(256).optional(),
    })
    .strict(),
);

export interface ChannelsData {
  channels: MessagingChannelConfig[];
  links: ChannelLink[];
  tokens: Record<string, ChannelTokens>;
  /** Saved WeChat getupdates cursors by channel id (row 1620); absent means none. */
  cursors?: Record<string, string>;
}

export type ChannelsLoadResult =
  | { kind: "loaded"; data: ChannelsData }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };

export class ChannelsStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    readonly filePath: string,
    private readonly encryption: EncryptionPort,
  ) {}

  async load(): Promise<ChannelsLoadResult> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      return { kind: "unreadable", reason: "The messaging channels file could not be read." };
    }
    let parsed: z.infer<typeof fileSchema>;
    try {
      parsed = fileSchema.parse(JSON.parse(raw));
    } catch {
      return { kind: "unreadable", reason: "The messaging channels file is not valid." };
    }
    let tokens: Record<string, ChannelTokens> = {};
    if (parsed.sealed) {
      try {
        tokens = tokensSchema.parse(JSON.parse(await this.encryption.decrypt(parsed.sealed)));
      } catch {
        return { kind: "unreadable", reason: "The saved bot tokens could not be read with this Mac's keychain." };
      }
    }
    return {
      kind: "loaded",
      data: { channels: parsed.channels, links: parsed.links, tokens, ...(parsed.cursors ? { cursors: parsed.cursors } : {}) },
    };
  }

  /** Keeps a copy of a file that cannot be read before anything replaces it. */
  async backupUnreadable(now: number): Promise<void> {
    try {
      await copyFile(this.filePath, `${this.filePath}.unreadable-${now}`);
    } catch {
      // Nothing to keep.
    }
  }

  /** Serialized, atomic write. Rejects (and writes nothing) when encryption fails. */
  save(data: ChannelsData): Promise<void> {
    const run = async () => {
      const tokenEntries = Object.entries(data.tokens).filter(([id]) => data.channels.some((channel) => channel.id === id));
      const sealed = tokenEntries.length
        ? await this.encryption.encrypt(JSON.stringify(tokensSchema.parse(Object.fromEntries(tokenEntries))))
        : null;
      const cursorEntries = Object.entries(data.cursors ?? {}).filter(([id, cursor]) => cursor && data.channels.some((channel) => channel.id === id));
      const file = fileSchema.parse({
        version: 1,
        channels: data.channels,
        links: data.links.slice(-MESSAGING_CHANNELS_MAX_LINKS),
        ...(cursorEntries.length > 0 ? { cursors: Object.fromEntries(cursorEntries) } : {}),
        sealed,
      });
      await mkdir(dirname(this.filePath), { recursive: true });
      const temporary = `${this.filePath}.${randomUUID()}.tmp`;
      // Exclusive creation: a planted name is never written through (specs/command-sandbox.md).
      try {
        await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        await rename(temporary, this.filePath);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
      await ensureSingleLink(this.filePath, async () => {
        const again = `${this.filePath}.${randomUUID()}.tmp`;
        await writeFile(again, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        await rename(again, this.filePath);
      });
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }
}
