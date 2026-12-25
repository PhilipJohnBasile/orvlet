// Browser-safe Bitwarden service contract; the Host implementation owns all secret access.
import type { BitwardenVaultStatus, BitwardenVaultUnlockResult, BitwardenVaultEntryView, BitwardenVaultAddResult, BitwardenVaultWriteResult } from "@orvlet/shared/bitwarden-vault";
import { createServiceDescriptor } from "../descriptors.js";

export const BITWARDEN_VAULT_SERVICE_CHANNEL = "bitwarden-vault";

/** What the Settings window may call: manage references and the session, never resolve a value. */
export interface IBitwardenVaultService {
  getStatus(): Promise<BitwardenVaultStatus>;
  unlock(session: string): Promise<BitwardenVaultUnlockResult>;
  lock(): Promise<void>;
  /** Forgets resolved values; the session stays. */
  refresh(): Promise<void>;
  listEntries(): Promise<BitwardenVaultEntryView[]>;
  addEntry(input: { name: string; field: string }): Promise<BitwardenVaultAddResult>;
  removeEntry(id: string): Promise<BitwardenVaultWriteResult>;
  setCliPath(path: string): Promise<BitwardenVaultWriteResult>;
}

export const IBitwardenVaultService = createServiceDescriptor<IBitwardenVaultService>(BITWARDEN_VAULT_SERVICE_CHANNEL);


/** Local-first availability is explicit, never inferred from a matching filesystem path. */
export function canUseLocalBitwardenVault(input: { serviceAuthorityMode?: string; runtimeSurface?: string }): boolean {
  return input.runtimeSurface === "desktop_local_host" && input.serviceAuthorityMode !== "desktop-attached-remote";
}

export function createUnavailableBitwardenVaultService(): IBitwardenVaultService {
  return {
    getStatus: async () => ({ available: false, unlocked: false, expiresAt: null, entries: 0, cliPath: "bw", indexReadable: true }),
    listEntries: async () => [], unlock: async () => ({ ok: false, code: "unavailable" }),
    lock: async () => {}, refresh: async () => {},
    addEntry: async () => ({ ok: false, message: "The Bitwarden vault is available only in the desktop Local Host." }),
    removeEntry: async () => ({ ok: false, message: "The Bitwarden vault is unavailable on this Host." }),
    setCliPath: async () => ({ ok: false, message: "The Bitwarden vault is unavailable on this Host." }),
  };
}
