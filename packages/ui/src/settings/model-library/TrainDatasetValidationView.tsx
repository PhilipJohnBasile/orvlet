/** The accepted-dataset validation report shown under "Choose dataset" (specs/train-and-export.md, "Datasets"). */
import type { TrainingResult } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { formatBytes } from "./modelLibraryShared.js";

export function TrainDatasetValidationView({ validation }: { validation: NonNullable<TrainingResult["validation"]> }) {
  return (
    <div className="space-y-1 text-ui-sm" data-testid="train-dataset-validation" data-ok={validation.ok}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={validation.ok ? "secondary" : "destructive"}>{validation.ok ? "Valid" : `${validation.errorCount} errors`}</Badge>
        {validation.format ? <Badge variant="outline">{validation.format}</Badge> : null}
        <span className="text-foreground-subtle">
          {validation.examples.toLocaleString("en-US")} examples · about {validation.estimatedTokens.toLocaleString("en-US")} tokens
          (estimated; exact counts appear when training starts) · longest about {validation.longestEstimatedTokens.toLocaleString("en-US")}
          {validation.bytes !== undefined ? ` · ${formatBytes(validation.bytes)}` : ""}
        </span>
      </div>
      {validation.errors.map((issue) => (
        <p key={`${issue.line}-${issue.message}`} className="text-ui-xs text-destructive">
          Line {issue.line}: {issue.message}
        </p>
      ))}
      {validation.preview.map((item) => (
        <pre key={item.line} className="max-h-24 overflow-auto whitespace-pre-wrap rounded bg-muted px-2 py-1 font-mono text-ui-xs text-foreground-subtle">
          {item.text}
        </pre>
      ))}
    </div>
  );
}
