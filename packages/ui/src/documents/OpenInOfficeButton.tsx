// "Open in Word / Excel / PowerPoint" for a document on this Mac (specs/office-document-bridge.md).
// Shown only when the task's own workspace (its identity and remote session, from the conversation
// row) is a local project and the matching Office app is installed.
import { useEffect, useState } from "react";
import { ExternalLinkIcon } from "lucide-react";
import { officeAppForPath, type OfficeAppId } from "@orvlet/shared/office-apps";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

let installedOfficeApps: Promise<OfficeAppId[]> | null = null;

/** Whether the button is offered: a local project, a known Office type, its app installed. Pure. */
export function officeHandoffTarget(input: {
  path: string | null;
  localWorkspace: boolean;
  installed: readonly OfficeAppId[];
}): { appId: OfficeAppId; label: string } | null {
  if (!input.path || !input.path.startsWith("/") || !input.localWorkspace) return null;
  const app = officeAppForPath(input.path);
  if (!app || !input.installed.includes(app.id)) return null;
  return { appId: app.id, label: `Open in ${app.name.replace(/^Microsoft /u, "")}` };
}

export function OpenInOfficeButton({ path, localWorkspace }: { path: string | null; localWorkspace: boolean }) {
  const platform = useOptionalPlatform();
  const [installed, setInstalled] = useState<OfficeAppId[]>([]);
  useEffect(() => {
    if (!platform?.getInstalledOfficeApps) return;
    let disposed = false;
    installedOfficeApps ??= platform.getInstalledOfficeApps().catch(() => []);
    void installedOfficeApps.then((apps) => {
      if (!disposed) setInstalled(apps);
    });
    return () => {
      disposed = true;
    };
  }, [platform]);
  const target = officeHandoffTarget({ path, localWorkspace, installed });
  if (!target || !path || !platform?.openInOfficeApp) return null;
  const open = () => {
    void platform
      .openInOfficeApp?.(path, target.appId)
      .then((result) => {
        if (result && !result.ok) toast(result.problem, { variant: "warning" });
      })
      .catch((error: unknown) => logger.warn("[office] opening the document failed", error));
  };
  return (
    <Button size="xs" variant="ghost" data-testid="open-in-office" onClick={open}>
      <ExternalLinkIcon className="size-3.5" />
      {target.label}
    </Button>
  );
}
