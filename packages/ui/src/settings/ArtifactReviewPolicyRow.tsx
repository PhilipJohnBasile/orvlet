// Settings → Command sandbox → Artifact review (specs/review-feedback.md, section 2): whether the
// agent pauses for a review after it writes an artifact file in this project. The runtime enforces
// it; this row only edits the stored policy.
import { useEffect, useId, useState } from "react";
import {
  ARTIFACT_REVIEW_DEFAULT_MIN_LINES,
  ARTIFACT_REVIEW_MAX_MIN_LINES,
  type ArtifactReviewPolicy,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

type Mode = ArtifactReviewPolicy["mode"];

const MODE_LABELS: Record<Mode, string> = {
  always: "Always ask me to review artifacts before the agent continues",
  overLines: "Review only for changes over N lines",
  never: "Never",
};

/** Parses the lines field; null when it is not a whole number in range. */
export function parseMinChangedLines(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= 1 && value <= ARTIFACT_REVIEW_MAX_MIN_LINES ? value : null;
}

export function ArtifactReviewPolicyRow({
  policy,
  onSave,
}: {
  policy: ArtifactReviewPolicy | null;
  onSave: (policy: ArtifactReviewPolicy) => Promise<string | null>;
}) {
  const groupId = useId();
  const [mode, setMode] = useState<Mode>(policy?.mode ?? "never");
  const [lines, setLines] = useState(String(policy?.mode === "overLines" ? policy.minChangedLines : ARTIFACT_REVIEW_DEFAULT_MIN_LINES));
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!policy) return;
    setMode(policy.mode);
    if (policy.mode === "overLines") setLines(String(policy.minChangedLines));
  }, [policy]);

  const parsedLines = parseMinChangedLines(lines);
  const next: ArtifactReviewPolicy | null =
    mode === "overLines" ? (parsedLines === null ? null : { mode, minChangedLines: parsedLines }) : { mode };
  const unchanged = JSON.stringify(next) === JSON.stringify(policy ?? { mode: "never" });

  return (
    <div className="space-y-2" data-testid="settings-artifact-review">
      <p id={groupId} className="text-ui-base font-medium text-foreground">
        Artifact review
      </p>
      <p className="text-ui-sm text-foreground-subtle">
        After the agent writes an HTML, SVG, Markdown or Mermaid file with Write or Edit, it can stop and wait until you
        review it. Full access still stops. Patches and shell commands that write files are not covered.
      </p>
      <div role="radiogroup" aria-labelledby={groupId} className="space-y-1">
        {(["always", "overLines", "never"] as const).map((value) => (
          <label key={value} className="flex items-center gap-2 text-ui-base text-foreground">
            <input
              type="radio"
              name={`${groupId}-mode`}
              value={value}
              checked={mode === value}
              data-testid={`settings-artifact-review-${value}`}
              onChange={() => setMode(value)}
            />
            {MODE_LABELS[value]}
            {value === "overLines" ? (
              <Input
                aria-label="Number of changed lines"
                inputMode="numeric"
                value={lines}
                disabled={mode !== "overLines"}
                className="h-7 w-24 text-ui-base"
                data-testid="settings-artifact-review-lines"
                onChange={(event) => setLines(event.target.value)}
              />
            ) : null}
          </label>
        ))}
      </div>
      {mode === "overLines" && parsedLines === null ? (
        <p className="text-ui-sm text-destructive">{`Enter a whole number from 1 to ${ARTIFACT_REVIEW_MAX_MIN_LINES}.`}</p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          disabled={saving || !next || unchanged || !policy}
          data-testid="settings-artifact-review-save"
          onClick={async () => {
            if (!next) return;
            setSaving(true);
            const error = await onSave(next);
            setSaving(false);
            setMessage(error ?? "Saved.");
          }}
        >
          Save
        </Button>
        {message ? <span className="text-ui-sm text-foreground-subtle">{message}</span> : null}
      </div>
    </div>
  );
}
