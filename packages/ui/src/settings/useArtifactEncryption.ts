// Artifact and review encryption status and commands (specs/encrypted-storage.md, "Artifact and
// review encryption"). The Local Host owns the key, the marker and the conversion; this hook only
// reads the status and asks for changes through the encrypted-storage service.
import { useCallback, useEffect, useState } from "react";
import type { ArtifactEncryptionStatus } from "@orvlet/services";
import { useOptionalServices } from "@/hooks/useServices.js";

export function useArtifactEncryption() {
  const service = useOptionalServices()?.encryptedStorageService ?? null;
  const [status, setStatus] = useState<ArtifactEncryptionStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  // An older Host has no artifact encryption: the row is then not shown.
  const supported = Boolean(service && typeof service.getArtifactStatus === "function");

  useEffect(() => {
    if (!service || !supported) return undefined;
    let disposed = false;
    service
      .getArtifactStatus()
      .then((next) => {
        if (!disposed) setStatus(next);
      })
      .catch((cause: unknown) => {
        if (!disposed) setError(errorText(cause));
      });
    const subscription = service.onDidChangeArtifactStatus((next) => setStatus(next));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service, supported]);

  const run = useCallback(async (action: () => Promise<ArtifactEncryptionStatus>) => {
    setError(null);
    try {
      setStatus(await action());
    } catch (cause) {
      setError(errorText(cause));
    }
  }, []);
  return { service: supported ? service : null, status, error, run };
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

/** What is selected, in words ("artifact versions and review comments"). */
export function describeArtifactEncryptionScopes(scopes: ArtifactEncryptionStatus["scopes"]): string {
  if (scopes.artifacts && scopes.reviewComments) return "Artifact versions and review comments";
  if (scopes.artifacts) return "Artifact versions";
  if (scopes.reviewComments) return "Review comments";
  return "Nothing";
}

/** The status line of the settings row. */
export function describeArtifactEncryption(status: ArtifactEncryptionStatus | null): string {
  if (!status) return "Checking…";
  const conversion = status.conversion;
  if (conversion) {
    const verb =
      conversion.reason === "encrypt" ? "Encrypting" : conversion.reason === "decrypt" ? "Decrypting" : "Rotating the key";
    if (conversion.running) {
      return conversion.total > 0 ? `${verb}… ${conversion.done} of ${conversion.total} files` : `${verb}…`;
    }
    return conversion.lastError ? `${verb} stopped: ${conversion.lastError}` : `${verb} paused.`;
  }
  if (status.mode === "plaintext") return "Off. Artifacts and review comments are stored as plain files.";
  if (!status.keyAvailable) {
    return "Key unavailable. Encrypted artifacts and review comments can't be read until the key is back in your Keychain.";
  }
  const created = status.keyCreatedAt
    ? ` Key created ${new Date(status.keyCreatedAt).toLocaleDateString("en-US", { dateStyle: "medium" })}.`
    : "";
  return `On. ${describeArtifactEncryptionScopes(status.scopes)} are encrypted.${created}`;
}
