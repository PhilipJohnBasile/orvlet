// Secure Enclave SSH keys in Settings (specs/ssh-agent-secure-enclave-v153-row-1155.md): lists the
// keys through the platform and creates one on an explicit click. Public facts only.
import { useCallback, useEffect, useState } from "react";
import type { SshSecureEnclaveKeysResult } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export interface SshSecureEnclaveKeysState {
  /** False when this platform has no Secure Enclave key command (web, Linux, Windows). */
  available: boolean;
  result: SshSecureEnclaveKeysResult | null;
  creating: boolean;
  /** The last create attempt's error, when it failed. */
  createError: string | null;
  create(): Promise<void>;
}

export function useSshSecureEnclaveKeys(): SshSecureEnclaveKeysState {
  const platform = useOptionalPlatform();
  const available = typeof platform?.manageSshSecureEnclaveKeys === "function";
  const [result, setResult] = useState<SshSecureEnclaveKeysResult | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    if (!platform?.manageSshSecureEnclaveKeys) return;
    let active = true;
    platform.manageSshSecureEnclaveKeys({ action: "list" }).then(
      (next) => {
        if (active) setResult(next);
      },
      (error: unknown) => logger.warn("[settings] listing Secure Enclave SSH keys failed", { error: String(error) }),
    );
    return () => {
      active = false;
    };
  }, [platform]);

  const create = useCallback(async () => {
    if (!platform?.manageSshSecureEnclaveKeys) return;
    setCreating(true);
    setCreateError(null);
    try {
      const next = await platform.manageSshSecureEnclaveKeys({ action: "generate" });
      if (next.ok) setResult(next);
      else {
        setCreateError(next.error);
        setResult((current) => (current?.ok ? { ...current, canCreate: next.canCreate, notice: next.notice } : next));
      }
    } catch (error) {
      logger.warn("[settings] creating a Secure Enclave SSH key failed", { error: String(error) });
      setCreateError("The Secure Enclave key could not be created.");
    } finally {
      setCreating(false);
    }
  }, [platform]);

  return { available, result, creating, createError, create };
}
