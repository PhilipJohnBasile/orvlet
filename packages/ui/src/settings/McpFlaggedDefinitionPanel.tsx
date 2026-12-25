import { useState } from "react";
import type { OrvletMcpInspectResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

/** Sets or clears "Expose anyway" for one flagged definition; null clears it. */
export type SetToolExposure = (toolName: string, definitionHash: string | null, signals: string[]) => Promise<void>;

/**
 * A tool definition flagged as a possible prompt injection (specs/prompt-injection-warnings.md,
 * "MCP tool definitions"): its signals and fields, whether the model is offered it, and the
 * explicit override bound to this definition's hash.
 */
export function FlaggedDefinitionPanel({
  tool,
  onSetToolExposure,
  onChanged,
}: {
  tool: OrvletMcpInspectResult["tools"][number];
  onSetToolExposure?: SetToolExposure;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const scan = tool.definitionScan;
  if (!scan?.flagged) return null;
  const labels = scan.signals.map((signal) => signal.label);
  const change = async (hash: string | null) => {
    if (!onSetToolExposure) return;
    setBusy(true);
    setFailure(null);
    try {
      await onSetToolExposure(tool.name, hash, labels);
      onChanged();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3"
      data-testid={`mcp-inspector-flagged-${tool.name}`}
      role="group"
      aria-label={`${tool.name}: possible prompt injection`}
    >
      <p className="text-ui-base font-medium text-foreground">
        {scan.exposed ? "Exposed anyway: offered to the model" : "Possible prompt injection: not offered to the model"}
      </p>
      <ul className="list-disc space-y-0.5 pl-5 text-ui-sm text-foreground-subtle" aria-label="Signals">
        {labels.map((label) => (
          <li key={label}>{label}</li>
        ))}
      </ul>
      {scan.fields.length > 0 ? (
        <p className="text-ui-sm text-foreground-subtle">Found in: {scan.fields.map((field) => field.field).join(", ")}</p>
      ) : null}
      <p className="font-mono text-ui-sm text-foreground-subtle">Definition {scan.definitionHash.slice(0, 16)}</p>
      {scan.staleOverride ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid={`mcp-inspector-stale-${tool.name}`}>
          You exposed an earlier version of this tool. Its definition changed, so it is hidden again.
        </p>
      ) : null}
      {onSetToolExposure ? (
        scan.exposed ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void change(null)}>
            Stop exposing
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void change(scan.definitionHash)}>
            Expose anyway
          </Button>
        )
      ) : (
        <p className="text-ui-sm text-foreground-subtle">This server's settings are managed elsewhere.</p>
      )}
      {failure ? (
        <p className="text-ui-sm text-destructive" role="alert">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
