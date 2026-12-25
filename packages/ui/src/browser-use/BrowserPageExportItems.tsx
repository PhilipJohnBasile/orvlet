import { DropdownMenuItem } from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { canExportBrowserPage, exportBrowserPage, type BrowserPageExportWebview } from "./browserPageExport.js";

export function BrowserPageExportItems({ webview, url }: { webview: BrowserPageExportWebview; url: string }) {
  const platform = usePlatform();
  if (!canExportBrowserPage(url) || !platform.captureBrowserGuestPage || !platform.saveFile) return null;
  return (
    <>
      {(["png", "pdf"] as const).map(kind => (
        <DropdownMenuItem
          key={kind}
          data-testid={`browser-export-${kind}`}
          onSelect={() => {
            void exportBrowserPage({
              kind, webview, preferMainPdfCapture: true,
              captureGuestPage: request => platform.captureBrowserGuestPage!(request),
              saveFile: request => platform.saveFile!(request),
            }).then(result => {
              if (result.status === "failed") toast("The page could not be saved.", { variant: "warning" });
            });
          }}
        >
          Save page as {kind.toUpperCase()}…
        </DropdownMenuItem>
      ))}
    </>
  );
}
