// Export a tracked-revision .docx (specs/docx-tracked-revisions-row1480.md, wave 4): the input is
// explicit revision data supplied by the caller; this control never invents revisions.
import { useState } from "react";
import { FileDiffIcon } from "lucide-react";
import type { TrackedRevisionInput } from "@orvlet/shared/docx-tracked-revisions";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export function TrackedRevisionExportButton({
  input,
  fileName,
}: {
  input: TrackedRevisionInput;
  fileName: string;
}) {
  const platform = useOptionalPlatform();
  const [busy, setBusy] = useState(false);
  if (!platform?.exportTrackedRevisionDocx) return null;

  const run = async () => {
    setBusy(true);
    try {
      const result = await platform.exportTrackedRevisionDocx?.(input, fileName);
      if (!result) return;
      if (!result.ok) {
        toast(result.problem, { variant: "warning" });
        return;
      }
      toast(`Tracked-revision document saved to ${result.export.outputPath}`);
    } catch (error) {
      logger.warn("[office] tracked-revision export failed", error);
      toast("Orvlet could not write that tracked-revision document.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button size="xs" variant="ghost" disabled={busy} data-testid="export-tracked-revision-docx" onClick={() => void run()}>
      <FileDiffIcon className="size-3.5" />
      {busy ? "Exporting…" : "Export with tracked revisions"}
    </Button>
  );
}
