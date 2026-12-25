/**
 * Train → Model Studio → Fine-tuning API (specs/model-studio-finetune-api-row2813.md, row 2813): an OpenAI-compatible
 * `/v1/files` and `/v1/fine_tuning/jobs` endpoint on loopback for scripts, off until turned on, with keys of its own.
 */
import { useCallback, useEffect, useState } from "react";
import type { FineTuneApiView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import type { TrainCall } from "./trainCall.js";

export function TrainStudioFineTuneApi({ call }: { call: TrainCall }) {
  const [view, setView] = useState<FineTuneApiView | undefined>();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const apply = useCallback(async (request: Parameters<TrainCall>[0]) => {
    setError(null);
    try {
      const r = await call(request);
      if (!r.ok || !r.fineTuneApi) throw new Error(r.error ?? "The request failed.");
      setView(r.fineTuneApi);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [call]);
  useEffect(() => { void apply({ op: "getFineTuneApi" }); }, [apply]);
  if (!view) return null;
  return (
    <div className="space-y-2" data-testid="train-ftapi" data-enabled={view.enabled}>
      <div className="text-ui-sm font-medium text-foreground">Fine-tuning API</div>
      <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
        <Checkbox checked={view.enabled} aria-label="Accept OpenAI-style fine-tuning requests" onCheckedChange={(on) => void apply({ op: "setFineTuneApi", enabled: on === true })} />
        Accept OpenAI-style fine-tuning requests on this Mac (loopback only, needs a key below)
      </label>
      {view.baseUrl ? <p className="text-ui-xs text-foreground" data-testid="train-ftapi-url">Base URL: {view.baseUrl}. Files: POST /files; jobs: POST /fine_tuning/jobs, GET and cancel by id. Jobs appear in Train like any other.</p> : null}
      <div className="flex flex-wrap items-end gap-2">
        <Input value={name} aria-label="API key name" placeholder="Key name" className="w-44" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={!name.trim()} data-testid="train-ftapi-create-key" onClick={() => void apply({ op: "createFineTuneApiKey", name: name.trim() }).then(() => setName(""))}>Create key</Button>
      </div>
      {view.newKey ? <p className="text-ui-xs text-foreground" data-testid="train-ftapi-new-key">New key (shown once): <code>{view.newKey}</code></p> : null}
      <ul className="space-y-0.5 text-ui-xs text-foreground-subtle">
        {view.keys.map((key) => (
          <li key={key.id} data-testid="train-ftapi-key">{key.name} ({key.id}){key.lastUsedAt ? `, last used ${new Date(key.lastUsedAt).toLocaleString("en-US")}` : ", never used"} <Button type="button" size="sm" variant="ghost" onClick={() => void apply({ op: "revokeFineTuneApiKey", id: key.id })}>Revoke</Button></li>
        ))}
      </ul>
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
