import { useMemo } from "react";
import { CheckIcon, Code2Icon, EyeIcon, Link2Icon, ListIcon } from "lucide-react";
import { buildArtifactViewLink, type ArtifactView } from "@orvlet/shared/artifact-views";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { CodeViewer } from "@/components/ui/code-viewer.js";

/** Rendered / Source toggle of an HTML artifact (specs/artifacts.md, "Rendered and source views", row 1789). */
export function ArtifactSourceToggle({ showingSource, onChange }: { showingSource: boolean; onChange: (showSource: boolean) => void }) {
  return (
    <div className="inline-flex rounded border border-border" role="group" aria-label="HTML view">
      <Button size="xs" variant={showingSource ? "ghost" : "secondary"} aria-pressed={!showingSource} data-testid="artifact-view-rendered" onClick={() => onChange(false)}>
        <EyeIcon className="size-3.5" /> Rendered
      </Button>
      <Button size="xs" variant={showingSource ? "secondary" : "ghost"} aria-pressed={showingSource} data-testid="artifact-view-source" onClick={() => onChange(true)}>
        <Code2Icon className="size-3.5" /> Source
      </Button>
    </div>
  );
}

/** The source of an HTML artifact version, read only. Nothing in it runs. */
export function ArtifactHtmlSource({ code }: { code: string }) {
  return (
    <div className="h-full overflow-auto" data-testid="artifact-html-source">
      <CodeViewer code={code} language="html" showLineNumbers wrapLongLines />
    </div>
  );
}

/**
 * Views of a multi-view artifact with a copyable link for each (specs/artifacts.md, "Views and
 * links", row 1867): the link is `orvlet://shortcuts/open-artifact?...#anchor`.
 */
export function ArtifactViewsMenu(props: {
  views: ArtifactView[];
  activeAnchor: string | null;
  onSelect: (anchor: string) => void;
  link: { taskId: string; workspace: string; artifactId: string };
}) {
  const { views, activeAnchor, onSelect, link } = props;
  const platform = useOptionalPlatform();
  const copy = useMemo(
    () => async (anchor: string) => {
      const text = buildArtifactViewLink({ ...link, anchor });
      try {
        if (platform?.writeClipboardText) await platform.writeClipboardText(text);
        else await navigator.clipboard.writeText(text);
        toast("Link copied");
      } catch {
        toast("Could not copy the link");
      }
    },
    [link, platform],
  );
  if (views.length === 0) return null;
  return (
    <details className="relative" data-testid="artifact-views">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded px-2 py-1 text-ui-xs hover:bg-muted">
        <ListIcon className="size-3.5" /> Views ({views.length})
      </summary>
      <ul className="absolute left-0 z-20 mt-1 max-h-72 w-72 overflow-auto rounded border border-border bg-popover p-1 shadow-md">
        {views.map((view) => (
          <li key={view.anchor} className="flex items-center gap-1">
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1 rounded px-2 py-1 text-left text-ui-xs hover:bg-muted"
              data-testid={`artifact-view-${view.anchor}`}
              onClick={() => onSelect(view.anchor)}
            >
              {activeAnchor === view.anchor ? <CheckIcon className="size-3 shrink-0" /> : <span className="size-3 shrink-0" />}
              <span className="truncate">{view.label}</span>
            </button>
            <Button size="icon-sm" variant="ghost" aria-label={`Copy link to ${view.label}`} data-testid={`artifact-view-copy-${view.anchor}`} onClick={() => void copy(view.anchor)}>
              <Link2Icon className="size-3.5" />
            </Button>
          </li>
        ))}
      </ul>
    </details>
  );
}
