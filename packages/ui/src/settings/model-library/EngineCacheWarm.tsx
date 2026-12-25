import { useEffect, useRef, useState } from "react";
import type { OrvletEngineWarmReceipt } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useServices } from "@/hooks/useServices.js";

/** Explicit prefill of a user-supplied prefix; the native engine owns every cache entry. */
export function EngineCacheWarm({ model, running, onChanged }: { model?: string; running: boolean; onChanged(): void }) {
  const { providerSettingsService } = useServices();
  const [prompt, setPrompt] = useState("");
  const [cacheKey, setCacheKey] = useState("manual-warm");
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<OrvletEngineWarmReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => { revision.current += 1; inFlight.current = false; setReceipt(null); setError(null); setBusy(false); return () => { revision.current += 1; }; }, [model, running, providerSettingsService]);
  const warm = async () => {
    if (!model || !running || inFlight.current) return;
    const attempt = ++revision.current;
    inFlight.current = true;
    setBusy(true); setReceipt(null); setError(null);
    try {
      const result = await providerSettingsService.warmOrvletEngineCache({ model, prompt, cacheKey });
      if (attempt !== revision.current) return;
      setReceipt(result); onChanged();
    } catch (cause) {
      if (attempt === revision.current) setError(cause instanceof Error ? cause.message : "The prompt cache was not warmed.");
    } finally { if (attempt === revision.current) { inFlight.current = false; setBusy(false); } }
  };
  return <div className="space-y-2 border-t border-border pt-3" data-testid="engine-cache-warm">
    <p className="text-ui-sm font-medium">Warm prompt cache</p>
    <p className="text-ui-xs text-foreground-subtle">Prefill one user message for the loaded model without generating an answer. Later API requests can reuse this prefix with the same cache key and compatible messages. Task cache keys remain separate.</p>
    <label className="block text-ui-sm">Cache key<Input aria-label="Warm cache key" value={cacheKey} maxLength={256} disabled={busy} onChange={(event) => setCacheKey(event.target.value)} /></label>
    <label className="block text-ui-sm">Prompt<Textarea aria-label="Warm cache prompt" value={prompt} maxLength={262144} disabled={busy} onChange={(event) => setPrompt(event.target.value)} /></label>
    <Button size="sm" variant="outline" disabled={!running || !model || busy || !prompt || !cacheKey} onClick={() => void warm()}>{busy ? "Warming…" : "Warm cache"}</Button>
    {receipt ? <p role="status" className="text-ui-sm">Prefilled {receipt.prompt_tokens} tokens; {receipt.cached_tokens} already cached; {receipt.kept_tokens} kept. Generated {receipt.output_tokens} tokens. Partition {receipt.partition}.</p> : null}
    {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
  </div>;
}
