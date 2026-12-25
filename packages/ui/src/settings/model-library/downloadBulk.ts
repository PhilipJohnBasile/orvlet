// Bulk Pause / Resume / Cancel for the model Downloads panel (row 2393, specs/orvlet-engine.md "Model library, Browse and Downloads").
import { isOrvletEngineDownloadActive, type OrvletEngineDownload } from "@orvlet/shared";

export type DownloadBulkAction = "pause" | "resume" | "cancel";

/** The downloads a bulk action applies to: pause the running ones, resume paused, failed or cancelled ones, cancel anything unfinished. */
export function downloadBulkTargets(downloads: readonly OrvletEngineDownload[], action: DownloadBulkAction): OrvletEngineDownload[] {
  return downloads.filter((download) => {
    if (action === "pause") return isOrvletEngineDownloadActive(download);
    if (action === "resume") return download.phase === "paused" || download.phase === "failed" || download.phase === "cancelled";
    return download.phase !== "completed" && download.phase !== "cancelled";
  });
}
