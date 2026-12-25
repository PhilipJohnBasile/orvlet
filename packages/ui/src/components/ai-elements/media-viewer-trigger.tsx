// Opens one image or video of a file preview in the shared full-screen media viewer
// (specs/media-viewer.md). The viewer is read-only and reads only the source it is given.
import { Maximize2Icon } from "lucide-react";
import { useState } from "react";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function MediaViewerTrigger({
  src,
  title,
  mediaType,
}: {
  src: string;
  title: string;
  mediaType?: string;
}) {
  const { intl } = useOrvletIntl();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        aria-label={intl.formatMessage({ id: "mediaViewer.open" })}
        className="absolute right-3 top-3 z-10 rounded-full border border-border bg-background/90 text-foreground shadow-sm"
        data-testid="media-viewer-open"
        onClick={() => setOpen(true)}
        size="icon-sm"
        variant="ghost"
      >
        <Maximize2Icon />
      </Button>
      <ImagePreviewDialog
        dialogTestId="media-viewer"
        imageTestId="media-viewer-image"
        initialIndex={0}
        items={[{ src, alt: title, filename: title, ...(mediaType ? { mediaType } : {}) }]}
        onOpenChange={setOpen}
        open={open}
      />
    </>
  );
}
