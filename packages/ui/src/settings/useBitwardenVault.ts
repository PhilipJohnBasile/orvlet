// Settings → Secrets → Bitwarden vault (row 3241; specs/bitwarden-vault-row3241.md). The hook holds
// only form and display state; the Host owner holds the session, the references and every value.
import { useCallback, useEffect, useRef, useState } from "react";
import type { IBitwardenVaultService } from "@orvlet/services/credential/bitwardenVaultContract";
import type {
  BitwardenVaultEntryView,
  BitwardenVaultStatus,
  BitwardenVaultUnlockCode,
} from "@orvlet/shared/bitwarden-vault";
import { useServices } from "@/hooks/useServices.js";

function unlockProblem(code: BitwardenVaultUnlockCode): string {
  if (code === "invalid-session") return "That is not a valid Bitwarden session key.";
  if (code === "locked") return "The Bitwarden vault is locked. Unlock it in your own bw CLI and paste the new session.";
  if (code === "unauthenticated") return "The bw CLI is not logged in. Log in with your own bw CLI first.";
  return "The bw CLI could not be started. Check the CLI path and that Bitwarden is installed.";
}

export function useBitwardenVault() {
  const services = useServices();
  const vault = (services as unknown as { bitwardenVaultService?: IBitwardenVaultService }).bitwardenVaultService;
  const servicePresent = Boolean(vault && typeof vault.getStatus === "function");
  const currentVault = useRef(vault);
  currentVault.current = vault;
  const verified = useRef<{ vault: IBitwardenVaultService; status: BitwardenVaultStatus } | undefined>(undefined);
  const loadSequence = useRef(0);
  const [unsupported, setUnsupported] = useState(false);
  const [status, setStatus] = useState<BitwardenVaultStatus | null>(null);
  const [entries, setEntries] = useState<BitwardenVaultEntryView[]>([]);
  const [loading, setLoading] = useState(servicePresent);
  const ownerKnown = verified.current?.vault === vault;
  const available = servicePresent && !unsupported && (!ownerKnown || verified.current?.status.available === true);
  const canManage = useCallback(() => Boolean(vault && currentVault.current === vault &&
    verified.current?.vault === vault && verified.current.status.available === true), [vault]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (currentVault.current !== vault) return;
    const sequence = ++loadSequence.current;
    verified.current = undefined;
    setUnsupported(false);
    if (!vault) {
      setStatus(null); setEntries([]); setLoading(false); return;
    }
    setLoading(true);
    try {
      const [nextStatus, nextEntries] = await Promise.all([vault.getStatus(), vault.listEntries()]);
      if (currentVault.current !== vault || sequence !== loadSequence.current) return;
      verified.current = { vault, status: nextStatus };
      setStatus(nextStatus); setEntries(nextEntries); setProblem(null);
    } catch (error) {
      if (currentVault.current !== vault || sequence !== loadSequence.current) return;
      if (error instanceof Error && error.name === "Unknown channel") {
        setUnsupported(true); setStatus(null); setEntries([]); setProblem(null);
      } else setProblem("The Bitwarden vault service did not answer.");
    } finally {
      if (currentVault.current === vault && sequence === loadSequence.current) setLoading(false);
    }
  }, [vault]);

  useEffect(() => {
    currentVault.current = vault;
    void load();
    return () => { if (currentVault.current === vault) { currentVault.current = undefined; loadSequence.current++; } };
  }, [canManage, load, vault]);

  const unlock = useCallback(
    async (session: string) => {
      if (!vault || !canManage()) return;
      setBusy(true);
      setProblem(null);
      setMessage(null);
      try {
        const result = await vault.unlock(session);
        if (result.ok) setMessage("Unlocked. The session ends after 30 minutes without use.");
        else setProblem(unlockProblem(result.code));
      } catch {
        setProblem("The Bitwarden vault service did not answer.");
      } finally {
        setBusy(false);
        await load();
      }
    },
    [canManage, load, vault],
  );

  const lock = useCallback(async () => {
    if (!vault || !canManage()) return;
    setBusy(true);
    setProblem(null);
    try {
      await vault.lock();
      setMessage("Locked. Resolved values were forgotten.");
    } catch {
      setProblem("The Bitwarden vault service did not answer.");
    } finally {
      setBusy(false);
      await load();
    }
  }, [canManage, load, vault]);

  const refreshValues = useCallback(async () => {
    if (!vault || !canManage()) return;
    setBusy(true);
    setProblem(null);
    try {
      await vault.refresh();
      setMessage("Refreshed. The next approved call asks Bitwarden again.");
    } catch {
      setProblem("The Bitwarden vault service did not answer.");
    } finally {
      setBusy(false);
      await load();
    }
  }, [canManage, load, vault]);

  const add = useCallback(
    async (name: string, field: string) => {
      if (!vault || !canManage()) return false;
      setBusy(true);
      setProblem(null);
      setMessage(null);
      try {
        const result = await vault.addEntry({ name, field });
        if (!result.ok) {
          setProblem(result.message);
          return false;
        }
        setMessage("Reference saved. Copy its placeholder into a message when an approved tool call needs it.");
        await load();
        return true;
      } catch {
        setProblem("The reference could not be saved.");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [canManage, load, vault],
  );

  const remove = useCallback(
    async (id: string) => {
      if (!vault || !canManage()) return;
      setBusy(true);
      setProblem(null);
      try {
        const result = await vault.removeEntry(id);
        if (!result.ok) setProblem(result.message);
        else setMessage("Reference removed.");
        await load();
      } catch {
        setProblem("The reference could not be removed.");
      } finally {
        setBusy(false);
      }
    },
    [canManage, load, vault],
  );

  const saveCliPath = useCallback(
    async (path: string) => {
      if (!vault || !canManage()) return;
      setBusy(true);
      setProblem(null);
      try {
        const result = await vault.setCliPath(path);
        if (!result.ok) setProblem(result.message);
        else setMessage("CLI path saved.");
        await load();
      } catch {
        setProblem("The CLI path could not be saved.");
      } finally {
        setBusy(false);
      }
    },
    [canManage, load, vault],
  );

  const copyPlaceholder = useCallback(async (placeholder: string) => {
    setProblem(null);
    try {
      await navigator.clipboard.writeText(placeholder);
      setMessage("Placeholder copied. Paste it where the tool call needs the secret.");
    } catch {
      setProblem("The clipboard is not available.");
    }
  }, []);

  return {
    available,
    status: ownerKnown ? status : null,
    entries: ownerKnown ? entries : [],
    loading,
    busy: busy || loading || !ownerKnown,
    message,
    problem,
    unlock,
    lock,
    refreshValues,
    add,
    remove,
    saveCliPath,
    copyPlaceholder,
  };
}
