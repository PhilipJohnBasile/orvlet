// Settings → Model library → trusted browser origins for the local API (row 2375, specs/orvlet-engine-serving.md
// "Trusted origins"). A web page can call the engine only from an origin on this list, and it still needs the key.
import { useEffect, useState } from "react";
import { normalizeTrustedOrigin } from "@orvlet/shared/trusted-origins";
import { Button } from "@/components/ui/button.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";

/** The draft's lines as origins, or the first line that is not a plain http(s) origin. Pure, so it can be tested. */
export function parseTrustedOriginDraft(draft: string): { origins: string[] } | { badLine: string } {
  const origins: string[] = [];
  for (const line of draft.split("\n").map((entry) => entry.trim()).filter(Boolean)) {
    const origin = normalizeTrustedOrigin(line);
    if (!origin) return { badLine: line };
    if (!origins.includes(origin)) origins.push(origin);
  }
  return { origins };
}

export function EngineTrustedOriginsRow() {
  const { settings, update } = useSettings();
  const saved = settings?.orvletEngineTrustedOrigins ?? [];
  const [draft, setDraft] = useState(saved.join("\n"));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(saved.join("\n")), [saved.join("\n")]);
  const parsed = parseTrustedOriginDraft(draft);
  const save = async () => {
    if ("badLine" in parsed) return;
    setError(null);
    try {
      await update({ orvletEngineTrustedOrigins: parsed.origins });
    } catch (saveError) {
      logger.warn("[ModelLibrary] saving the trusted origins failed", saveError);
      setError("Could not save the trusted origins.");
    }
  };
  return (
    <div className="space-y-1" data-testid="engine-trusted-origins-settings">
      <p className="text-ui-base font-medium text-foreground">Trusted browser origins</p>
      <p className="text-ui-sm text-foreground-subtle">
        A web page can call the local API only from an origin listed here, one per line (for example http://localhost:5173).
        It still needs an API key. Leave the list empty to refuse every browser request.
      </p>
      <textarea
        aria-label="Trusted browser origins, one per line"
        data-testid="engine-trusted-origins-input"
        className="min-h-16 w-full rounded-md border border-border bg-background p-1 font-mono text-ui-xs"
        placeholder="http://localhost:5173"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        aria-invalid={"badLine" in parsed}
      />
      {"badLine" in parsed ? (
        <p className="text-ui-sm text-destructive" data-testid="engine-trusted-origins-error">
          {parsed.badLine} is not an origin. Use http:// or https:// followed by a host and optional port, with no path.
        </p>
      ) : null}
      {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
      <Button type="button" size="sm" variant="outline" disabled={"badLine" in parsed || parsed.origins.join("\n") === saved.join("\n")} data-testid="engine-trusted-origins-save" onClick={() => void save()}>
        Save
      </Button>
    </div>
  );
}
