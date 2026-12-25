import { useState } from "react";
import type { RegistryEntry } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { formatBytes } from "./modelLibraryShared.js";
import type { TrainCall } from "./trainCall.js";

export function TrainBundleRegistry({ call, disabled }: { call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const [registry, setRegistry] = useState<{ path: string; entries: readonly RegistryEntry[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function browse() {
    setBusy(true);
    setError(undefined);
    try {
      const path = await platform.selectDirectory();
      if (!path) return;
      setRegistry(undefined);
      const result = await call({ op: "listRegistry", path });
      if (!result.ok || !result.registryEntries) throw new Error(result.error ?? "Could not read this registry.");
      setRegistry({ path, entries: result.registryEntries });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read this registry.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2" aria-label="Bundle registry">
      <Button type="button" size="sm" variant="outline" disabled={disabled || busy} onClick={() => void browse()}>
        {busy ? "Browsing…" : "Browse registry…"}
      </Button>
      {busy ? <p role="status" className="text-ui-sm text-foreground-subtle">Opening registry…</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      {registry ? (
        <div className="space-y-2">
          <p className="break-all text-ui-sm text-foreground-subtle">{registry.path}</p>
          {registry.entries.length ? (
            <>
              <p className="text-ui-sm text-foreground-subtle">Choose the listed folder with Import bundle to verify its files and signer.</p>
              <ul className="divide-y divide-border rounded-md border border-[var(--color-card-border)]" aria-label="Published bundles">
                {registry.entries.map((entry, index) => (
                  <li key={`${entry.bundle}:${index}`} className="space-y-1 break-words px-3 py-2">
                    <p className="text-ui-base font-medium">{entry.name}</p>
                    <p className="text-ui-sm text-foreground-subtle">{entry.kind} · {entry.files} files · {formatBytes(entry.bytes)} · {new Date(entry.publishedAt).toLocaleString("en-US")}</p>
                    <p className="break-all font-mono text-ui-sm text-foreground-subtle">{entry.bundle}</p>
                    <p className="break-all text-ui-sm text-foreground-subtle">Signer {entry.signerFingerprint}</p>
                  </li>
                ))}
              </ul>
            </>
          ) : <p className="text-ui-sm text-foreground-subtle">No bundles are listed in this registry.</p>}
        </div>
      ) : null}
    </section>
  );
}
