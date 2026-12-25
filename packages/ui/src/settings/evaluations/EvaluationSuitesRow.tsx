// Settings → Evaluations → Add benchmark suite (specs/evaluations.md, "Benchmark suites"): writes a
// bundled case file into the project through the Host (`orvlet eval --add-suite`).
import { useState } from "react";
import { PackagePlus } from "lucide-react";
import type { IEvaluationService } from "@orvlet/services";
import { EVALUATION_SUITES } from "@orvlet/shared/evaluation-suites";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function EvaluationSuitesRow({
  service,
  workspacePath,
  existingCaseNames,
  onAdded,
}: {
  service: Pick<IEvaluationService, "addSuite">;
  workspacePath: string;
  existingCaseNames: readonly string[];
  onAdded: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <SettingsRow
      label="Add benchmark suite"
      description="Writes the suite's case file to .orvlet/evals/ in this project; it then runs like your own cases. Nothing is downloaded."
      control={
        <div className="flex flex-wrap justify-end gap-2" data-evaluation-suites="">
          {EVALUATION_SUITES.map((suite) => {
            const added = existingCaseNames.some((name) => name.startsWith(`${suite.id} `));
            return (
              <Button
                key={suite.id}
                size="sm"
                variant="outline"
                title={suite.description}
                disabled={busy !== null || added}
                data-evaluation-suite={suite.id}
                onClick={() => {
                  setBusy(suite.id);
                  void service
                    .addSuite({ workspacePath, suite: suite.id })
                    .then(({ path }) => {
                      toast(`Added ${suite.title}: ${path}`);
                      onAdded();
                    })
                    .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), { variant: "warning" }))
                    .finally(() => setBusy(null));
                }}
              >
                <PackagePlus className="size-3.5" />
                {added ? `${suite.title} added` : suite.title}
              </Button>
            );
          })}
        </div>
      }
    />
  );
}
