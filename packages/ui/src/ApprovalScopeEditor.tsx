// Editable approval scope (specs/tool-approvals.md, "Editable approval scope"): the inline editor
// under a permission panel. The user widens or narrows the "Always allow" rule and sees, for exactly
// the text in the field, what the host's runtime matcher says: whether it is valid, whether it
// matches this request and which recent calls it would allow. Save is enabled only for a preview
// of the displayed text.
import { useEffect, useId, useRef, useState } from "react";
import { CheckIcon, XIcon } from "lucide-react";
import type { OrvletApprovalScopePreviewResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { scopeSubjectOf } from "@/lib/approvalScope.js";
import { logger } from "@/logger.js";

const PREVIEW_DEBOUNCE_MS = 150;

interface PreviewState {
  pattern: string;
  result: OrvletApprovalScopePreviewResult | null;
  error?: string;
}

export function ApprovalScopeEditor({
  toolName,
  input,
  initialPattern,
  recentInputs,
  preview,
  disabled,
  onSave,
  onCancel,
}: {
  toolName: string;
  input: unknown;
  initialPattern: string;
  recentInputs: readonly unknown[];
  preview: (ruleContent: string) => Promise<OrvletApprovalScopePreviewResult>;
  disabled?: boolean;
  onSave: (ruleContent: string) => void;
  onCancel: () => void;
}) {
  const fieldId = useId();
  const [pattern, setPattern] = useState(initialPattern);
  const [state, setState] = useState<PreviewState | null>(null);
  const [presets, setPresets] = useState<string[]>([]);
  const latestRef = useRef(0);

  useEffect(() => {
    const request = latestRef.current + 1;
    latestRef.current = request;
    const timer = window.setTimeout(() => {
      preview(pattern)
        .then((result) => {
          if (latestRef.current !== request) return;
          setState({ pattern, result });
          if (result.presets.length > 0) setPresets(result.presets);
        })
        .catch((error: unknown) => {
          if (latestRef.current !== request) return;
          logger.warn("[approval-scope] preview failed", { error: error instanceof Error ? error.message : String(error) });
          setState({ pattern, result: null, error: "Could not check this rule." });
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [pattern, preview]);

  const current = state && state.pattern === pattern ? state : null;
  const result = current?.result ?? null;
  const canSave = Boolean(result?.editable && result.valid && result.matchesCurrent && !disabled);
  const subject = scopeSubjectOf(toolName, input);

  return (
    <div className="space-y-2 rounded-xl border border-border bg-card px-3 py-2" data-testid="approval-scope-editor">
      <label htmlFor={fieldId} className="block text-ui-sm font-medium text-foreground">
        {`Rule for ${toolName} (saved for this project)`}
      </label>
      <Input
        id={fieldId}
        value={pattern}
        spellCheck={false}
        autoFocus
        aria-describedby={`${fieldId}-status`}
        data-testid="approval-scope-pattern"
        className="font-mono text-ui-base"
        onChange={(event) => setPattern(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter" && canSave) {
            event.preventDefault();
            onSave(pattern);
          } else if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      {presets.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" aria-label="Suggested rules">
          {presets.map((preset) => (
            <button
              key={preset}
              type="button"
              className="rounded-md border border-border px-2 py-0.5 font-mono text-ui-sm text-foreground-subtle hover:bg-hover hover:text-foreground"
              data-testid="approval-scope-preset"
              aria-pressed={preset === pattern}
              onClick={() => setPattern(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
      ) : null}
      <p id={`${fieldId}-status`} role="status" className="text-ui-sm text-foreground-subtle" data-testid="approval-scope-status">
        {!current
          ? "Checking…"
          : current.error
            ? current.error
            : !result?.editable || !result.valid
              ? (result?.message ?? "This rule cannot be saved.")
              : "* matches any characters, including spaces and /. The rule allows exactly what is listed below as allowed."}
      </p>
      {result && result.editable ? (
        <ul className="space-y-1" aria-label="What this rule would allow" data-testid="approval-scope-matches">
          <MatchRow label={subject} note="This request" allowed={result.valid && result.matchesCurrent} />
          {recentInputs.map((recent, index) => (
            <MatchRow
              key={`${index}:${scopeSubjectOf(toolName, recent)}`}
              label={scopeSubjectOf(toolName, recent)}
              note="Earlier in this task"
              allowed={result.valid && result.recentMatches[index] === true}
            />
          ))}
        </ul>
      ) : null}
      <div className="flex justify-end gap-1.5">
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!canSave}
          data-testid="approval-scope-save"
          onClick={() => canSave && onSave(pattern)}
        >
          Save rule and allow
        </Button>
      </div>
    </div>
  );
}

function MatchRow({ label, note, allowed }: { label: string; note: string; allowed: boolean }) {
  return (
    <li className="flex min-w-0 items-start gap-2 text-ui-sm" data-scope-allowed={allowed ? "true" : "false"}>
      {allowed ? (
        <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-foreground" aria-hidden="true" />
      ) : (
        <XIcon className="mt-0.5 size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 break-all font-mono text-foreground">{label || "(no subject)"}</span>
      <span className="shrink-0 text-foreground-subtle">{`${note}: ${allowed ? "would be allowed" : "would still ask"}`}</span>
    </li>
  );
}
