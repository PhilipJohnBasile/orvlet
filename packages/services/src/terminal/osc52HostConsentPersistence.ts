// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Persisted per-host SSH OSC 52 clipboard consent store owned by the Host terminal service
// (specs/dec-2026-audit-council-upgrades.md, ledger row #3453).
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  Osc52HostConsentStore,
  type Osc52ConsentRequest,
  type Osc52ConsentVerdict,
} from "./terminalReplySecurity.js";

interface StoredOsc52ConsentFile {
  v: 1;
  hosts: Record<string, "allow" | "deny">;
}

export interface PersistedOsc52HostConsentStore {
  evaluate(request: Osc52ConsentRequest): Promise<Osc52ConsentVerdict>;
  setHostDecision(hostId: string, decision: "allow" | "deny"): Promise<Record<string, "allow" | "deny">>;
  clearHostDecision(hostId: string): Promise<Record<string, "allow" | "deny">>;
  list(): Promise<Record<string, "allow" | "deny">>;
}

function parseStoredHosts(raw: unknown): Record<string, "allow" | "deny"> {
  if (!raw || typeof raw !== "object") return {};
  const hosts = (raw as Partial<StoredOsc52ConsentFile>).hosts;
  if (!hosts || typeof hosts !== "object" || Array.isArray(hosts)) return {};
  const valid: Record<string, "allow" | "deny"> = {};
  for (const [host, decision] of Object.entries(hosts)) {
    if (decision === "allow" || decision === "deny") {
      valid[host] = decision;
    }
  }
  return valid;
}

/**
 * Serialized async store backed by an atomic JSON file when `filePath` is provided,
 * or strictly in-memory when `filePath` is omitted. Never performs synchronous I/O.
 */
export function createPersistedOsc52HostConsentStore(options?: {
  filePath?: string;
  onError?: (message: string) => void;
}): PersistedOsc52HostConsentStore {
  const filePath = options?.filePath;
  let store: Osc52HostConsentStore | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch((error: unknown) =>
      options?.onError?.(error instanceof Error ? error.message : String(error)),
    );
    return next;
  };

  async function load(): Promise<Osc52HostConsentStore> {
    if (store) return store;
    if (!filePath) {
      store = new Osc52HostConsentStore();
      return store;
    }
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
      store = new Osc52HostConsentStore(parseStoredHosts(parsed));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        options?.onError?.("The SSH OSC 52 consent file could not be read; starting with empty host policies.");
      }
      store = new Osc52HostConsentStore();
    }
    return store;
  }

  async function save(current: Osc52HostConsentStore): Promise<void> {
    if (!filePath) return;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    const payload: StoredOsc52ConsentFile = { v: 1, hosts: current.snapshot() };
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
  }

  return {
    evaluate: (request) =>
      serial(async () => {
        const current = await load();
        return current.evaluate(request);
      }),
    setHostDecision: (hostId, decision) =>
      serial(async () => {
        const current = await load();
        current.setHostDecision(hostId, decision);
        await save(current);
        return current.snapshot();
      }),
    clearHostDecision: (hostId) =>
      serial(async () => {
        const current = await load();
        if (current.clearHostDecision(hostId)) {
          await save(current);
        }
        return current.snapshot();
      }),
    list: () =>
      serial(async () => {
        const current = await load();
        return current.snapshot();
      }),
  };
}
