// Local Host side of the activity ledger (specs/activity-ledger.md): appends the activity of each finished turn of a local
// project to one private JSONL file, answers searches, and signs exports with the audit key. Nothing leaves this Mac.
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { acquireFileLock } from "@orvlet/shared/node";
import type { Event } from "@orvlet/rpc";
import { canonicalLedgerExport, deriveActivityEntries, matchesLedgerQuery, type ActivityEntry } from "@orvlet/shared/activityLedger";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { OrvletTaskIndexTerminalEvent } from "../orvlet-agent/orvletTaskIndexSyncer.js";
import { projectKey, type HistoryAgent } from "../memory/projectHistoryHost.js";
import type { AuditSigningKeyStore } from "../audit/auditSigningKey.js";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { IActivityLedgerService, type ActivityLedgerExport, type ActivityLedgerQuery } from "./activityLedgerContract.js";

export { IActivityLedgerService } from "./activityLedgerContract.js";

const MAX_ENTRIES = 20_000;
const LEDGER_LOCK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
const LEDGER_LOCK_OWNERLESS_GRACE_MS = 100;
const LEDGER_LOCK_MAX_WAIT_MS = 8_000;

/** The file operations the ledger uses; tests count them. */
export interface ActivityLedgerFileSystem {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  appendFile(path: string, data: string, options: { mode: number }): Promise<void>;
  writeFile(path: string, data: string, options: { mode: number; flag: string }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: boolean }): Promise<void>;
  stat(path: string, options: { bigint: true }): Promise<{ ino: bigint; size: bigint; mtimeNs: bigint }>;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export type ActivityLedgerServiceImpl = IActivityLedgerService & { whenIdle(): Promise<void>; dispose(): void };

export function createActivityLedgerService(options: {
  filePath: string;
  terminalEvents: Event<OrvletTaskIndexTerminalEvent>;
  agent: HistoryAgent;
  keys: Pick<AuditSigningKeyStore, "get" | "sign">;
  now?: () => number;
  logger?: { warn(message: string, details?: Record<string, unknown>): void };
  /** Entries kept on disk and listed (default 20,000). */
  maxEntries?: number;
  fileSystem?: ActivityLedgerFileSystem;
}): ActivityLedgerServiceImpl {
  const now = options.now ?? Date.now;
  const fs: ActivityLedgerFileSystem = options.fileSystem ?? (nodeFs as unknown as ActivityLedgerFileSystem);
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  // The file is trimmed back to maxEntries only once it passes this, so a full ledger is not rewritten every turn.
  const trimAbove = maxEntries + Math.max(1, Math.floor(maxEntries / 20));
  const pending = new Set<Promise<unknown>>();
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  // The parsed file, valid while its inode, size and modification time are unchanged. Each window's Host may append
  // to the same file, so every read checks the stat first; a rename (trim, forget) changes the inode.
  let cache: { key: string; entries: ActivityEntry[] } | null = null;

  async function fileKey(): Promise<string> {
    try {
      const info = await fs.stat(options.filePath, { bigint: true });
      return `${info.ino}:${info.size}:${info.mtimeNs}`;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return "missing";
      throw error;
    }
  }

  function parse(text: string): ActivityEntry[] {
    return text
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as ActivityEntry];
        } catch {
          return [];
        }
      });
  }

  async function readAll(): Promise<ActivityEntry[]> {
    let key: string;
    try {
      // The stat comes before the read: a write in between only makes the next stat differ (a re-read), never a stale hit.
      key = await fileKey();
    } catch {
      cache = null;
      return [];
    }
    if (cache?.key === key) return cache.entries;
    if (key === "missing") {
      cache = { key, entries: [] };
      return cache.entries;
    }
    try {
      const entries = parse(await fs.readFile(options.filePath, "utf8"));
      cache = { key, entries };
      return entries;
    } catch {
      cache = null;
      return [];
    }
  }

  async function withLedgerLock<T>(work: () => Promise<T>): Promise<T> {
    const release = await acquireFileLock(
      options.filePath,
      LEDGER_LOCK_RETRY_DELAYS_MS,
      LEDGER_LOCK_OWNERLESS_GRACE_MS,
      LEDGER_LOCK_MAX_WAIT_MS,
    );
    try {
      return await work();
    } finally {
      await release();
    }
  }

  /** Replaces the file in one rename (mode 0600) so a reader never sees a partial file. */
  async function rewrite(entries: readonly ActivityEntry[]): Promise<void> {
    cache = null;
    const temp = `${options.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await fs.writeFile(temp, entries.length ? `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n` : "", { mode: 0o600, flag: "wx" });
      await fs.rename(temp, options.filePath);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function record(event: OrvletTaskIndexTerminalEvent): Promise<void> {
    const target = event.target;
    const identity = target.workspaceIdentity?.trim();
    if (target.remoteSessionId || (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))) return;
    if (event.kind !== "turn.completed") return;
    const snapshot = await options.agent.readSession({ ...target, runtimePolicy: "existing-only" });
    let last = -1;
    snapshot.messages.forEach((message, index) => {
      if (message.info.role === "user") last = index;
    });
    if (last < 0) return;
    const entries = deriveActivityEntries({
      taskId: target.sessionId,
      workspaceKey: projectKey(target),
      at: now(),
      parts: snapshot.messages.slice(last + 1).flatMap((message) => message.parts) as never,
    });
    if (entries.length === 0) return;
    await serialize(() =>
      withLedgerLock(async () => {
        const current = await readAll();
        const before = cache?.key;
        const known = new Set(current.map((entry) => entry.id));
        const fresh = entries.filter((entry) => !known.has(entry.id));
        if (fresh.length === 0) return;
        const text = `${fresh.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
        await fs.appendFile(options.filePath, text, { mode: 0o600 });
        const combined = [...current, ...fresh];
        if (combined.length > trimAbove) {
          // Older entries are past the listed window already; drop them from disk (specs/activity-ledger.md).
          await rewrite(combined.slice(-maxEntries));
          return;
        }
        // Keep the cache only when the file grew by exactly this append (no other Host wrote in between).
        const after = await fileKey().catch(() => "missing");
        const [beforeIno, beforeSize] = before?.split(":") ?? [];
        const [afterIno, afterSize] = after.split(":");
        const grewByThisAppend =
          before !== undefined &&
          (before === "missing"
            ? afterSize === String(Buffer.byteLength(text))
            : afterIno === beforeIno && afterSize === String(BigInt(beforeSize ?? "0") + BigInt(Buffer.byteLength(text))));
        cache = grewByThisAppend ? { key: after, entries: combined } : null;
      }),
    );
  }

  const subscription = options.terminalEvents((event) => {
    const run = record(event).catch((error: unknown) =>
      options.logger?.warn("Activity ledger could not record a turn", { error: error instanceof Error ? error.message : String(error) }),
    );
    pending.add(run);
    void run.finally(() => pending.delete(run));
  });

  const select = async (query: ActivityLedgerQuery | undefined) => {
    const all = (await readAll()).slice(-maxEntries).reverse();
    return all.filter((entry) => matchesLedgerQuery(entry, query ?? {}));
  };

  async function signHash(hash: Uint8Array): Promise<{ signature: Uint8Array; material: Awaited<ReturnType<typeof options.keys.get>> }> {
    const material = await options.keys.get();
    if (material.backend === "software-ed25519") {
      const key = createPrivateKey({ key: Buffer.from(material.privateKeyDer), format: "der", type: "pkcs8" });
      return { signature: cryptoSign(null, Buffer.from(hash), key), material };
    }
    return { signature: await options.keys.sign(material.keyId, hash), material };
  }

  return {
    async listActivity(query) {
      const matched = await select(query);
      return { entries: matched.slice(0, Math.min(query?.limit ?? 200, 1000)), total: matched.length };
    },
    async exportActivity(query): Promise<ActivityLedgerExport> {
      const matched = (await select(query)).reverse();
      const text = canonicalLedgerExport(matched, now());
      const hash = createHash("sha256").update(text).digest();
      const { signature, material } = await signHash(hash);
      return {
        text,
        hashHex: hash.toString("hex"),
        signatureBase64: Buffer.from(signature).toString("base64"),
        keyId: material.keyId,
        publicKeyBase64: Buffer.from(material.publicKeyDer).toString("base64"),
        backend: material.backend,
        count: matched.length,
      };
    },
    async forgetActivity({ entryId }) {
      return serialize(() =>
        withLedgerLock(async () => {
          const all = await readAll();
          const kept = all.filter((entry) => entry.id !== entryId);
          if (kept.length === all.length) return { removed: false };
          await rewrite(kept);
          return { removed: true };
        }),
      );
    },
    async whenIdle() {
      while (pending.size > 0) await Promise.allSettled(pending);
    },
    dispose() {
      subscription.dispose();
    },
  };
}
