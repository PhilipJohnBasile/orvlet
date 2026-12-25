/**
 * Start with limits / Change limits for the Ollama server Orvlet starts
 * (specs/ollama-server-limits-row-626.md): OLLAMA_NUM_PARALLEL, OLLAMA_MAX_LOADED_MODELS and
 * OLLAMA_MAX_QUEUE. Empty fields leave the variable unset so Ollama's own default applies.
 */
import { useState, type FormEvent } from "react";
import { Loader2Icon } from "lucide-react";
import {
  OLLAMA_SERVER_LIMIT_FIELDS,
  type OllamaManagedServerStatus,
  type OllamaServerLimitKey,
  type OllamaServerLimits,
} from "@orvlet/shared/ollama-managed-server";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { describe } from "./localModelsShared.js";

type LimitTexts = Record<OllamaServerLimitKey, string>;

/** Parses the fields; an error names the first field outside its range. */
export function parseOllamaServerLimits(
  texts: LimitTexts,
): { ok: true; limits: OllamaServerLimits } | { ok: false; error: string } {
  const limits: { -readonly [K in OllamaServerLimitKey]?: number } = {};
  for (const field of OLLAMA_SERVER_LIMIT_FIELDS) {
    const text = texts[field.key].trim();
    if (!text) continue;
    const value = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < field.min || value > field.max) {
      return { ok: false, error: `${field.label} must be a whole number from ${field.min} to ${field.max}, or empty.` };
    }
    limits[field.key] = value;
  }
  return { ok: true, limits };
}

function initialTexts(status: OllamaManagedServerStatus): { texts: LimitTexts; source?: string } {
  const fromLastStart = status.limits !== undefined;
  const values = status.limits ?? status.inherited;
  const texts = Object.fromEntries(
    OLLAMA_SERVER_LIMIT_FIELDS.map((field) => [field.key, values[field.key] === undefined ? "" : String(values[field.key])]),
  ) as LimitTexts;
  const anyValue = OLLAMA_SERVER_LIMIT_FIELDS.some((field) => values[field.key] !== undefined);
  const source = !anyValue
    ? undefined
    : fromLastStart
      ? "Filled in with the limits of the last server Orvlet started."
      : "Filled in from these variables in your environment.";
  return { texts, ...(source ? { source } : {}) };
}

export function OllamaServerLimitsDialog({
  status,
  mode,
  onClose,
  onSubmit,
}: {
  status: OllamaManagedServerStatus;
  /** "change" restarts Orvlet's running server with the new limits. */
  mode: "start" | "change";
  onClose: () => void;
  onSubmit: (limits: OllamaServerLimits) => Promise<void>;
}) {
  const [initial] = useState(() => initialTexts(status));
  const [texts, setTexts] = useState<LimitTexts>(initial.texts);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = parseOllamaServerLimits(texts);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await onSubmit(parsed.limits);
      onClose();
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setBusy(false);
    }
  };

  const failedOutput = status.state === "failed" ? status.logTail : undefined;
  return (
    <Dialog open onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}>
      <DialogContent
        className="max-h-[calc(100vh-2rem)] w-[min(520px,calc(100vw-2rem))] overflow-y-auto"
        data-testid="ollama-server-limits-dialog"
      >
        <DialogTitle>{mode === "change" ? "Change Ollama limits" : "Start Ollama with limits"}</DialogTitle>
        <DialogDescription>
          Ollama reads these settings only when it starts, and its API does not report them. Orvlet runs{" "}
          <span className="font-mono">{status.executablePath ?? "ollama"} serve</span> on{" "}
          <span className="font-mono">{status.baseUrl}</span> and stops it when you press Stop or quit Orvlet. Empty
          fields use Ollama's own default.
        </DialogDescription>
        {/* noValidate: the ranges are checked below with a message naming the field and its range. */}
        <form className="space-y-3" noValidate onSubmit={(event) => void submit(event)}>
          {OLLAMA_SERVER_LIMIT_FIELDS.map((field) => (
            <label key={field.key} className="block space-y-1.5 text-ui-sm font-medium">
              {field.label} <span className="font-mono text-ui-xs font-normal text-foreground-subtle">{field.env}</span>
              <Input
                type="number"
                inputMode="numeric"
                min={field.min}
                max={field.max}
                value={texts[field.key]}
                placeholder="Ollama default"
                aria-label={field.label}
                data-testid={`ollama-server-limit-${field.key}`}
                disabled={busy}
                onChange={(event) => setTexts((previous) => ({ ...previous, [field.key]: event.target.value }))}
              />
              <span className="block text-ui-xs font-normal text-foreground-subtle">
                {field.description} {field.min}–{field.max.toLocaleString("en-US")}.
              </span>
            </label>
          ))}
          {initial.source ? <p className="text-ui-xs text-foreground-subtle">{initial.source}</p> : null}
          {mode === "change" ? (
            <p className="text-ui-xs text-foreground-subtle">
              Orvlet stops its Ollama server and starts it again; requests in progress end.
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          {error && failedOutput && failedOutput.length > 0 ? (
            <details className="text-ui-xs text-foreground-subtle">
              <summary>Ollama's last output</summary>
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono">
                {failedOutput.join("\n")}
              </pre>
            </details>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy} data-testid="ollama-server-limits-submit">
              {busy ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
              {mode === "change" ? "Restart Ollama" : "Start Ollama"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
