// Publish receipt… (specs/publishing.md, "Benchmark receipt"): the benchmark receipt goes to a gist
// or folder the user owns, only after the Publish dialog's preview and an explicit Publish click.
import { useState } from "react";
import { Share2Icon } from "lucide-react";
import {
  benchmarkPublishFiles,
  benchmarkPublishSubject,
  benchmarkPublishTitle,
} from "@orvlet/shared/benchmark-publication";
import type { OrvletEngineBenchmarkReceipt } from "@orvlet/shared/orvlet-engine-runtime";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { PublishDialog } from "@/publishing/PublishDialog.js";

export function BenchmarkPublishButton({ receipt }: { receipt: OrvletEngineBenchmarkReceipt }) {
  const publishingService = useOptionalBaseWorkspaceServices()?.publishingService;
  const platform = usePlatform();
  const [open, setOpen] = useState(false);
  if (!publishingService) return null;
  return (
    <>
      <Button type="button" size="sm" variant="outline" data-testid="orvlet-engine-benchmark-publish" onClick={() => setOpen(true)}>
        <Share2Icon data-icon="inline-start" aria-hidden="true" />
        Publish receipt…
      </Button>
      <PublishDialog
        open={open}
        onOpenChange={setOpen}
        title={benchmarkPublishTitle(receipt)}
        subject={benchmarkPublishSubject(receipt)}
        loadFiles={async () => benchmarkPublishFiles(receipt)}
        service={publishingService}
        platform={platform}
      />
    </>
  );
}
