// "Export HTML" on a prototype frame (specs/design-mode.md, row 2896): checks the page is self-contained and saves it through the
// guarded save dialog. A page with remote references is not saved; the problems are shown instead.
import { useRef, useState } from "react";
import { DownloadIcon } from "lucide-react";
import { toStandaloneHtml } from "@orvlet/shared/design-export-html";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";

export function DesignExportHtmlButton({ path, source }: { path: string; source: string | undefined }) {
  const platform = usePlatform();
  const [busy, setBusy] = useState(false);
  const latest = useRef(source);
  latest.current = source;
  const save = platform.saveFileGuarded;
  const click = async () => {
    if (!save || source === undefined || busy) return;
    const checked = toStandaloneHtml(source);
    if (!checked.ok) {
      toast(`Not exported: ${checked.problems[0]}${checked.problems.length > 1 ? ` (+${checked.problems.length - 1} more)` : ""}`, { variant: "warning" });
      return;
    }
    setBusy(true);
    try {
      const name = (path.split(/[\\/]/).pop() ?? "design.html").replace(/\.html?$/iu, "") + ".html";
      const result = await save({ data: new TextEncoder().encode(checked.html).buffer, suggestedName: name }, async () => latest.current === source);
      if (result.success) toast("HTML saved.");
      else if (!result.canceled) toast(result.error === "stale_scene" ? "The design changed. Export it again." : "HTML export failed.", { variant: "warning" });
    } catch (error) {
      toast(error instanceof Error ? error.message : "HTML export failed.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="xs" variant="outline" disabled={busy || !save || source === undefined} data-testid="design-export-html" onClick={() => void click()}>
      <DownloadIcon className="size-3.5" /> Export HTML
    </Button>
  );
}
