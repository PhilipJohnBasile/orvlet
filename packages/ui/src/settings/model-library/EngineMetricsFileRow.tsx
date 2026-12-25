// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Model library → per-request metrics file (specs/orvlet-engine-server-hardening.md, row 2268). Off
// unless an absolute path is saved; the engine then appends one JSON line per request (token counts, time to
// first token, decode rate; never text).
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";

export function EngineMetricsFileRow() {
  const { settings, update } = useSettings();
  const saved = settings?.orvletEngineMetricsFile ?? "";
  const [draft, setDraft] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(saved), [saved]);
  const trimmed = draft.trim();
  const valid = trimmed === "" || trimmed.startsWith("/");
  const save = async (value: string) => {
    setError(null);
    try {
      await update({ orvletEngineMetricsFile: value });
    } catch (saveError) {
      logger.warn("[ModelLibrary] saving the metrics file failed", saveError);
      setError("Could not save the metrics file.");
    }
  };
  return (
    <div className="space-y-1" data-testid="engine-metrics-file-settings">
      <p className="text-ui-base font-medium text-foreground">Per-request metrics file</p>
      <p className="text-ui-sm text-foreground-subtle">
        When a file is chosen, the engine adds one line to it for every request: tokens in and out, time to first token and decode speed.
        No prompts or answers are written. Leave it empty to write nothing.
      </p>
      <div className="flex items-center gap-2">
        <Input
          aria-label="Metrics file path"
          data-testid="engine-metrics-file-input"
          placeholder="/Users/you/engine-metrics.jsonl"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          aria-invalid={!valid}
        />
        <Button type="button" size="sm" variant="outline" disabled={!valid || trimmed === saved} data-testid="engine-metrics-file-save" onClick={() => void save(trimmed)}>
          {trimmed === "" ? "Turn off" : "Save"}
        </Button>
      </div>
      {!valid ? <p className="text-ui-sm text-destructive">Use a full path that starts with /.</p> : null}
      {error ? <p className="text-ui-sm text-destructive" role="alert">{error}</p> : null}
    </div>
  );
}
