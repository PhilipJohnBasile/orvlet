// The Host's single owner of the Bitwarden vault references (row 3241;
// specs/bitwarden-vault-row3241.md). The persistent state is only the encrypted reference index
// (`bitwarden-vault:index` in the existing credential store). The CLI session and every resolved
// value live in this module's memory only; nothing here logs a name, a value or the session.
import { randomBytes } from "node:crypto";
import {
  BITWARDEN_VAULT_IDLE_MS,
  BITWARDEN_VAULT_INDEX_KEY,
  BITWARDEN_VAULT_MAX_ENTRIES,
  bitwardenEntryView,
  emptyBitwardenVaultIndex,
  isBitwardenFieldSelector,
  isBitwardenItemName,
  parseBitwardenVaultIndex,
  type BitwardenFieldSelector,
  type BitwardenVaultEntry,
  type BitwardenVaultIndex,
} from "@orvlet/shared/bitwarden-vault";
import { createBitwardenCli, type BitwardenCli } from "@orvlet/shared/bitwarden-cli-node";
import type { ICredentialService } from "./credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";

import type { IBitwardenVaultService } from "./bitwardenVaultContract.js";
export { IBitwardenVaultService, BITWARDEN_VAULT_SERVICE_CHANNEL } from "./bitwardenVaultContract.js";

/** Host-only: the approved-call route asks this; it is never registered for the renderer. */
export interface BitwardenVaultOwner extends IBitwardenVaultService {
  resolveApprovedPlaceholder(id: string): Promise<string | undefined>;
}

export interface BitwardenVaultLogger {
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface BitwardenVaultOwnerOptions {
  credentials: Pick<ICredentialService, "load" | "save" | "delete">;
  cli?: BitwardenCli;
  now?: () => number;
  idleMs?: number;
  logger?: BitwardenVaultLogger;
}

interface LoadedIndex {
  readable: boolean;
  index: BitwardenVaultIndex;
}

export function createBitwardenVaultOwner(options: BitwardenVaultOwnerOptions): BitwardenVaultOwner {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? BITWARDEN_VAULT_IDLE_MS;
  const ownsCli = options.cli === undefined;
  let cli: BitwardenCli = options.cli ?? createBitwardenCli();
  let configuredCliPath: string | undefined = ownsCli ? "bw" : undefined;
  const serviceLogger = createServiceLogger("bitwardenVault");
  const logger: BitwardenVaultLogger =
    options.logger ?? {
      warn: (message, details) => serviceLogger.warn(undefined, message, details ?? {}),
    };

  let cached: LoadedIndex | undefined;
  let loadingIndex: Promise<LoadedIndex> | undefined;
  let session: string | undefined;
  let generation = 0;
  let expiresAt: number | null = null;
  const values = new Map<string, string>();
  const pending = new Map<string, Promise<string | undefined>>();
  let queue: Promise<unknown> = Promise.resolve();

  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };

  const dropSession = (): void => {
    generation++;
    session = undefined;
    expiresAt = null;
    values.clear();
    pending.clear();
  };

  const loadIndex = (): Promise<LoadedIndex> => {
    if (cached) return Promise.resolve(cached);
    if (loadingIndex) return loadingIndex;
    loadingIndex = (async (): Promise<LoadedIndex> => {
      let raw: string | null;
      try {
        raw = await options.credentials.load(BITWARDEN_VAULT_INDEX_KEY);
      } catch {
        cached = { readable: false, index: emptyBitwardenVaultIndex() };
        return cached;
      }
      const parsed = parseBitwardenVaultIndex(raw);
      cached = parsed.ok
        ? { readable: true, index: parsed.index }
        : { readable: false, index: emptyBitwardenVaultIndex() };
      return cached;
    })().finally(() => { loadingIndex = undefined; });
    return loadingIndex;
  };

  const saveIndex = async (index: BitwardenVaultIndex): Promise<boolean> => {
    try {
      await options.credentials.save(BITWARDEN_VAULT_INDEX_KEY, JSON.stringify(index));
      const readBack = await options.credentials.load(BITWARDEN_VAULT_INDEX_KEY);
      const parsed = parseBitwardenVaultIndex(readBack);
      if (!parsed.ok) return false;
      if (JSON.stringify(parsed.index) !== JSON.stringify(index)) return false;
      cached = { readable: true, index: parsed.index };
      return true;
    } catch {
      cached = undefined;
      return false;
    }
  };

  const entryById = async (id: string): Promise<BitwardenVaultEntry | undefined> => {
    if (!/^[a-f0-9]{16}$/u.test(id)) return undefined;
    const loaded = await loadIndex();
    if (!loaded.readable) return undefined;
    return loaded.index.entries.find((entry) => entry.id === id);
  };

  /** The saved CLI path is applied lazily, so the owner always runs the executable the user chose. */
  const activeCli = async (): Promise<BitwardenCli> => {
    const loaded = await loadIndex();
    const path = loaded.index.cliPath ?? "bw";
    if (ownsCli && configuredCliPath !== path) {
      cli = createBitwardenCli({ bwPath: path });
      configuredCliPath = path;
    }
    return cli;
  };

  const sessionUsable = (): string | undefined => {
    if (!session || expiresAt === null) return undefined;
    if (expiresAt <= now()) {
      dropSession();
      return undefined;
    }
    return session;
  };

  const readOnce = async (entry: BitwardenVaultEntry, currentSession: string, currentGeneration: number): Promise<string | undefined> => {
    const selectedCli = await activeCli();
    if (generation !== currentGeneration || sessionUsable() !== currentSession) return undefined;
    const result = await selectedCli.readItem({
      name: entry.name,
      field: entry.field as BitwardenFieldSelector,
      session: currentSession,
    });
    // Fencing: Lock, expiry or a new Unlock while the process ran must win over its late answer.
    if (generation !== currentGeneration || session !== currentSession || sessionUsable() !== currentSession) return undefined;
    if (result.ok) {
      values.set(entry.id, result.value);
      expiresAt = now() + idleMs;
      return result.value;
    }
    // A locked, expired or refused session is dropped; nothing is retried. A newer Unlock wins.
    if ((result.code === "locked" || result.code === "unauthenticated") && session === currentSession) dropSession();
    logger.warn("Bitwarden vault retrieval did not resolve", { code: result.code });
    return undefined;
  };

  return {
    async getStatus() {
      const loaded = await loadIndex();
      sessionUsable();
      return {
        available: true,
        unlocked: session !== undefined,
        expiresAt,
        entries: loaded.readable ? loaded.index.entries.length : 0,
        cliPath: loaded.readable ? (loaded.index.cliPath ?? "bw") : "bw",
        indexReadable: loaded.readable,
      };
    },

    unlock(input) {
      return serialize(async () => {
        const candidate = typeof input === "string" ? input.trim() : "";
        dropSession();
        if (candidate === "") return { ok: false, code: "invalid-session" };
        const result = await (await activeCli()).status(candidate);
        if (!result.ok) {
          if (result.code === "malformed") return { ok: false, code: "invalid-session" };
          return { ok: false, code: result.code === "timeout" ? "unavailable" : result.code };
        }
        if (result.status !== "unlocked") {
          return { ok: false, code: result.status === "locked" ? "locked" : "unauthenticated" };
        }
        session = candidate;
        expiresAt = now() + idleMs;
        return { ok: true };
      });
    },

    lock() {
      return serialize(async () => {
        dropSession();
      });
    },

    refresh() {
      return serialize(async () => {
        generation++;
        pending.clear();
        values.clear();
      });
    },

    listEntries() {
      return serialize(async () => {
        const loaded = await loadIndex();
        return loaded.readable ? loaded.index.entries.map(bitwardenEntryView) : [];
      });
    },

    addEntry(input) {
      return serialize(async () => {
        const name = typeof input?.name === "string" ? input.name : "";
        const field = typeof input?.field === "string" ? input.field : "";
        if (!isBitwardenItemName(name)) {
          return { ok: false, message: "The item name must be 1 to 200 characters, with no surrounding space or leading dash." };
        }
        if (!isBitwardenFieldSelector(field)) {
          return { ok: false, message: "Choose password, username, notes or one named custom field." };
        }
        const loaded = await loadIndex();
        if (!loaded.readable) {
          return { ok: false, message: "The saved Bitwarden references could not be read, so nothing was changed." };
        }
        const existing = loaded.index.entries.find((entry) => entry.name === name && entry.field === field);
        if (existing) return { ok: true, entry: bitwardenEntryView(existing) };
        if (loaded.index.entries.length >= BITWARDEN_VAULT_MAX_ENTRIES) {
          return { ok: false, message: `At most ${BITWARDEN_VAULT_MAX_ENTRIES} named secrets can be kept.` };
        }
        let id = randomBytes(8).toString("hex");
        while (loaded.index.entries.some((entry) => entry.id === id)) id = randomBytes(8).toString("hex");
        const entry: BitwardenVaultEntry = { id, name, field };
        const saved = await saveIndex({ ...loaded.index, entries: [...loaded.index.entries, entry] });
        if (!saved) {
          return { ok: false, message: "The reference could not be saved in the encrypted credential store." };
        }
        return { ok: true, entry: bitwardenEntryView(entry) };
      });
    },

    removeEntry(id) {
      return serialize(async () => {
        const loaded = await loadIndex();
        if (!loaded.readable) {
          return { ok: false, message: "The saved Bitwarden references could not be read, so nothing was removed." };
        }
        const entries = loaded.index.entries.filter((entry) => entry.id !== id);
        if (entries.length === loaded.index.entries.length) return { ok: true };
        const saved = await saveIndex({ ...loaded.index, entries });
        if (!saved) return { ok: false, message: "The reference could not be removed from the encrypted credential store." };
        generation++;
        pending.clear();
        values.delete(id);
        return { ok: true };
      });
    },

    setCliPath(input) {
      return serialize(async () => {
        const path = typeof input === "string" ? input.trim() : "";
        if (path.length > 1_000 || /[\u0000-\u001f\u007f]/u.test(path)) {
          return { ok: false, message: "The Bitwarden CLI path is not valid." };
        }
        const loaded = await loadIndex();
        if (!loaded.readable) {
          return { ok: false, message: "The saved Bitwarden references could not be read, so nothing was changed." };
        }
        const { cliPath: _previous, ...rest } = loaded.index;
        const next: BitwardenVaultIndex = {
          version: 2,
          ...(path ? { cliPath: path } : {}),
          entries: rest.entries,
        };
        const saved = await saveIndex(next);
        if (!saved) return { ok: false, message: "The CLI path could not be saved." };
        dropSession();
        if (ownsCli) {
          cli = createBitwardenCli({ bwPath: path || "bw" });
          configuredCliPath = path || "bw";
        }
        return { ok: true };
      });
    },

    async resolveApprovedPlaceholder(id) {
      const entry = await entryById(id);
      if (!entry) return undefined;
      const currentSession = sessionUsable();
      if (!currentSession) return undefined;
      const cachedValue = values.get(id);
      if (cachedValue !== undefined) return cachedValue;
      const inFlight = pending.get(id);
      if (inFlight) return inFlight;
      const lookup = readOnce(entry, currentSession, generation);
      pending.set(id, lookup);
      return lookup.finally(() => {
        // A newer lookup (after a new Unlock) must not be removed by this older one.
        if (pending.get(id) === lookup) pending.delete(id);
      });
    },
  };
}

/** The renderer projection: status and reference management only; no value can be resolved. */
export function createRendererBitwardenVaultService(owner: BitwardenVaultOwner): IBitwardenVaultService {
  return {
    getStatus: () => owner.getStatus(),
    unlock: (session) => owner.unlock(session),
    lock: () => owner.lock(),
    refresh: () => owner.refresh(),
    listEntries: () => owner.listEntries(),
    addEntry: (input) => owner.addEntry(input),
    removeEntry: (id) => owner.removeEntry(id),
    setCliPath: (path) => owner.setCliPath(path),
  };
}

/**
 * The existing approved-call route's Host answer: a pasted secret wins, then a vault reference.
 * This function is called by `resolvePastedSecret` only from the post-approval fill step.
 */
export function createApprovedSecretResolver(options: {
  pasted: (id: string) => Promise<string | null>;
  vault?: Pick<BitwardenVaultOwner, "resolveApprovedPlaceholder">;
}): (id: string) => Promise<string | undefined> {
  return async (id) => {
    if (!/^[a-f0-9]{16}$/u.test(id)) return undefined;
    const pasted = await options.pasted(id).catch(() => null);
    if (pasted !== null && pasted !== "") return pasted;
    return options.vault?.resolveApprovedPlaceholder(id);
  };
}
