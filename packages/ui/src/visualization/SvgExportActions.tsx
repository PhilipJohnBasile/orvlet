import { useCallback, useState } from "react";
import { CopyIcon, FileCodeIcon, FileDownIcon, ImageIcon, PackageIcon } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { IArtifactService } from "@orvlet/services";
import type { ArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { prepareSvgForImage, safeFileStem, svgToPng } from "./svgImage.js";
import { visualHtmlDocument } from "./visualKeep.js";

export interface ExportableSvg {
  /** SVG with a solid background, for export. */
  svg: string;
  title?: string;
  /** Background painted under the PNG. */
  background: string;
}

/** Copy SVG, Save SVG and Save PNG for a rendered chart or diagram (specs/inline-visualization.md). */
export function SvgExportActions(props: { exportable: ExportableSvg | null; fallbackName: string }) {
  const opener = useArtifactOpener();
  // Saving as an artifact needs the task's workspace services; only a window with an artifact
  // opener (the desktop conversation) resolves them.
  return opener?.available ? <WithArtifactService {...props} opener={opener} /> : <SvgExportButtons {...props} opener={null} artifactService={undefined} />;
}

function WithArtifactService(props: { exportable: ExportableSvg | null; fallbackName: string; opener: ArtifactOpener }) {
  const services = useWorkspaceServices(props.opener.workspacePath, props.opener.remoteSessionId, props.opener.workspaceIdentity);
  return <SvgExportButtons {...props} artifactService={services.artifactService} />;
}

function SvgExportButtons({
  exportable,
  fallbackName,
  opener,
  artifactService,
}: {
  exportable: ExportableSvg | null;
  fallbackName: string;
  opener: ArtifactOpener | null;
  artifactService: IArtifactService | undefined;
}) {
  const platform = useOptionalPlatform();
  const [busy, setBusy] = useState(false);
  const canKeepAsArtifact = Boolean(opener?.available && opener.taskId && opener.workspacePath && artifactService?.createVisualArtifact);

  const save = useCallback(
    async (bytes: Blob, name: string) => {
      if (platform?.saveFile) {
        const result = await platform.saveFile({ data: await bytes.arrayBuffer(), suggestedName: name });
        if (result.canceled) return;
        if (!result.success || !result.path) throw new Error(result.error || "The file could not be saved.");
        toast(`Saved to ${result.path}`);
        return;
      }
      const url = URL.createObjectURL(bytes);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    },
    [platform],
  );

  const run = useCallback(
    async (action: "copy" | "svg" | "png" | "copyImage" | "html" | "artifact") => {
      if (!exportable || busy) return;
      setBusy(true);
      try {
        const stem = safeFileStem(exportable.title, fallbackName);
        const prepared = prepareSvgForImage(exportable.svg);
        if (action === "copy") {
          await navigator.clipboard.writeText(prepared.svg);
          toast("SVG copied");
        } else if (action === "copyImage") {
          // Row 1850: the chart as a PNG on the clipboard.
          if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("The clipboard cannot hold an image here.");
          const png = await svgToPng(prepared, 2, exportable.background);
          await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
          toast("Image copied");
        } else if (action === "html" || action === "artifact") {
          const html = visualHtmlDocument({ svg: prepared.svg, title: exportable.title, background: exportable.background });
          if (action === "html") {
            await save(new Blob([html], { type: "text/html" }), `${stem}.html`);
          } else {
            if (!opener?.taskId || !opener.workspacePath || !artifactService?.createVisualArtifact) {
              throw new Error("Open the task in its project to save this as an artifact.");
            }
            const saved = await artifactService.createVisualArtifact({
              taskId: opener.taskId,
              workspacePath: opener.workspacePath,
              ...(opener.workspaceIdentity ? { workspaceIdentity: opener.workspaceIdentity } : {}),
              title: stem,
              format: "html",
              content: html,
            });
            opener.open({ kind: "file", path: saved.path, title: saved.artifact.title });
            toast(`Saved as artifact ${saved.artifact.title}`);
          }
        } else if (action === "svg") {
          await save(new Blob([prepared.svg], { type: "image/svg+xml" }), `${stem}.svg`);
        } else {
          await save(await svgToPng(prepared, 2, exportable.background), `${stem}.png`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[visualization] export failed", { action, error: message });
        toast(`Export failed: ${message}`);
      } finally {
        setBusy(false);
      }
    },
    [artifactService, busy, exportable, fallbackName, opener, save],
  );

  const buttons: Array<{ action: "copy" | "svg" | "png" | "copyImage" | "html" | "artifact"; label: string; icon: typeof CopyIcon }> = [
    { action: "copyImage", label: "Copy as image", icon: ImageIcon },
    { action: "copy", label: "Copy SVG", icon: CopyIcon },
    { action: "svg", label: "Download as SVG", icon: FileCodeIcon },
    { action: "html", label: "Download as HTML", icon: FileDownIcon },
    { action: "png", label: "Save PNG", icon: ImageIcon },
    ...(canKeepAsArtifact ? [{ action: "artifact" as const, label: "Save as artifact", icon: PackageIcon }] : []),
  ];
  return (
    <>
      {buttons.map(({ action, label, icon: Icon }) => (
        <ControlHintTooltip key={action} title={label} side="top">
          <Button
            aria-label={label}
            className="shrink-0"
            data-testid={`svg-export-${action}`}
            disabled={!exportable || busy}
            onClick={() => void run(action)}
            size="icon-md"
            type="button"
            variant="ghost"
          >
            <Icon className="size-3.5" />
          </Button>
        </ControlHintTooltip>
      ))}
    </>
  );
}
