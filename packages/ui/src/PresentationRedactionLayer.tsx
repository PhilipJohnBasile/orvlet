// Mounted once per window (specs/app-ui-refresh-2026-10.md §1): while presentation mode is on, hides
// email addresses and this computer's home-folder path from the text the window shows.
import { useEffect } from "react";
import { useWorkspaceHomePath } from "@/hooks/useWorkspaceHomePath.js";
import { startPresentationRedaction } from "@/lib/presentationRedactionDom.js";
import { usePresentationMode } from "@/lib/presentationMode.js";

export function PresentationRedactionLayer({ workspacePath }: { workspacePath: string }) {
  const active = usePresentationMode();
  const homePath = useWorkspaceHomePath({ workspacePath });
  useEffect(() => {
    if (!active || typeof document === "undefined") return undefined;
    return startPresentationRedaction(document.body, () => ({ homeDirs: homePath ? [homePath] : [] }));
  }, [active, homePath]);
  return null;
}
