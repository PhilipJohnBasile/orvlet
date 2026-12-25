// "Export PNG" (1x/2x/3x) and "Export PDF" on a prototype frame (specs/design-mode.md, row 2896b). The frame's own <webview> is captured
// (capturePage) or printed (printToPDF) and the bytes go through the guarded save dialog. Bytes are checked before the dialog opens.
import { useRef, useState } from "react";
import { ImageIcon, FileTextIcon } from "lucide-react";
import {
  DESIGN_EXPORT_SCALES,
  checkDesignExportBytes,
  designPdfName,
  designPdfPageSize,
  designPngName,
  designPngSize,
  type DesignExportKind,
  type DesignExportScale,
} from "@orvlet/shared/design-export-image";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

interface CapturedImage {
  getSize?: () => { width: number; height: number };
  toDataURL?: () => string;
  toPNG?: () => Uint8Array;
}
type ExportWebview = HTMLElement & {
  capturePage?: () => Promise<CapturedImage>;
  printToPDF?: (options: Record<string, unknown>) => Promise<Uint8Array>;
};

async function toScaledPng(image: CapturedImage, device: { width: number; height: number }, scale: DesignExportScale): Promise<Uint8Array> {
  const target = designPngSize(device.width, device.height, scale);
  const url = image.toDataURL?.();
  if (!url) {
    const png = image.toPNG?.();
    if (!png) throw new Error("The capture returned no image.");
    return png;
  }
  const element = new Image();
  element.src = url;
  await element.decode();
  const canvas = document.createElement("canvas");
  canvas.width = target.width;
  canvas.height = target.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable.");
  context.imageSmoothingQuality = "high";
  context.drawImage(element, 0, 0, target.width, target.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("The PNG could not be encoded.");
  return new Uint8Array(await blob.arrayBuffer());
}

export function DesignExportImageControls(props: {
  path: string;
  source: string | undefined;
  device: { width: number; height: number };
  webviewRef: { current: HTMLElement | null };
}) {
  const platform = usePlatform();
  const [busy, setBusy] = useState(false);
  const [scale, setScale] = useState<DesignExportScale>(1);
  const latest = useRef(props.source);
  latest.current = props.source;
  const save = platform.saveFileGuarded;
  const run = async (kind: DesignExportKind) => {
    const webview = props.webviewRef.current as ExportWebview | null;
    const snapshot = props.source;
    if (!save || !webview || snapshot === undefined || busy) return;
    setBusy(true);
    try {
      let bytes: Uint8Array;
      if (kind === "png") {
        if (!webview.capturePage) throw new Error("This preview cannot be captured.");
        bytes = await toScaledPng(await webview.capturePage(), props.device, scale);
      } else {
        if (!webview.printToPDF) throw new Error("This preview cannot be printed.");
        bytes = await webview.printToPDF({ printBackground: true, pageSize: designPdfPageSize(props.device.width, props.device.height), margins: { marginType: "none" } });
      }
      const problem = checkDesignExportBytes(kind, bytes);
      if (problem) {
        toast(problem, { variant: "warning" });
        return;
      }
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const suggestedName = kind === "png" ? designPngName(props.path, scale) : designPdfName(props.path);
      const result = await save({ data, suggestedName }, async () => latest.current === snapshot);
      if (result.success) toast(`${kind.toUpperCase()} saved.`);
      else if (!result.canceled) toast(result.error === "stale_scene" ? "The design changed. Export it again." : `${kind.toUpperCase()} export failed.`, { variant: "warning" });
    } catch (error) {
      toast(error instanceof Error ? error.message : "Export failed.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  const disabled = busy || !save || props.source === undefined;
  return (
    <span className="inline-flex items-center gap-1" data-testid="design-export-image">
      <Select value={String(scale)} onValueChange={(nextValue) => setScale(Number(nextValue) as DesignExportScale)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="PNG scale" data-testid="design-export-scale">
<SelectValue />
</SelectTrigger>
<SelectContent>
        {DESIGN_EXPORT_SCALES.map((value) => (
          <SelectItem value={String(value)} key={value}>{value}x</SelectItem>
        ))}
      </SelectContent>
</Select>
      <Button size="xs" variant="outline" disabled={disabled} data-testid="design-export-png" onClick={() => void run("png")}>
        <ImageIcon className="size-3.5" /> Export PNG
      </Button>
      <Button size="xs" variant="outline" disabled={disabled} data-testid="design-export-pdf" onClick={() => void run("pdf")}>
        <FileTextIcon className="size-3.5" /> Export PDF
      </Button>
    </span>
  );
}
