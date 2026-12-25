// An artifact tab that can show a second artifact of the same task next to it
// (specs/artifacts.md, "Side by side"). Each view is a full FileArtifactView with its own versions,
// live reload and sandbox mount.
import { XIcon } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button } from "@/components/ui/button.js";
import type { ArtifactSidePaneTab, FileArtifactTarget } from "./artifactSidePaneTab.js";
import { clampSideBySideRatio, sideBySideRatioForKey } from "./sideBySideLayout.js";
import { FileArtifactView } from "./FileArtifactView.js";
import { ArtifactSideBySidePicker } from "./ArtifactSideBySidePicker.js";

export function ArtifactSideBySide(props: { tab: ArtifactSidePaneTab; target: FileArtifactTarget; isVisible: boolean }) {
  const { tab, target, isVisible } = props;
  const [companion, setCompanion] = useState<FileArtifactTarget | null>(null);
  const [ratio, setRatio] = useState(0.5);
  const containerRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  useEffect(() => {
    if (companion?.path === target.path) setCompanion(null);
  }, [companion?.path, target.path]);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging.current || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    if (rect.width > 0) setRatio(clampSideBySideRatio((event.clientX - rect.left) / rect.width));
  };
  const onPointerUp = () => {
    dragging.current = false;
  };

  const picker = <ArtifactSideBySidePicker key={JSON.stringify([tab.workspacePath, tab.workspaceIdentity, tab.remoteSessionId, tab.taskId, target.path])} tab={tab} currentPath={target.path} onPick={setCompanion} />;
  if (!companion) {
    return <FileArtifactView tab={tab} target={target} isVisible={isVisible} toolbarExtra={picker} />;
  }
  return (
    <div ref={containerRef} className="flex h-full min-h-0" data-testid="artifact-side-by-side">
      <div className="h-full min-w-0" style={{ width: `${ratio * 100}%` }}>
        <FileArtifactView tab={tab} target={target} isVisible={isVisible} />
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize side-by-side artifacts"
        aria-valuemin={20}
        aria-valuemax={80}
        aria-valuenow={Math.round(ratio * 100)}
        tabIndex={0}
        className="w-1 shrink-0 cursor-col-resize bg-border hover:bg-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={(event) => {
          const next = sideBySideRatioForKey(ratio, event.key);
          if (next !== null) {
            event.preventDefault();
            setRatio(next);
          }
        }}
      />
      <div className="h-full min-w-0 flex-1">
        <FileArtifactView
          tab={tab}
          target={companion}
          isVisible={isVisible}
          toolbarExtra={
            <Button size="xs" variant="ghost" data-testid="artifact-side-by-side-close" onClick={() => setCompanion(null)}>
              <XIcon className="size-3.5" /> Close
            </Button>
          }
        />
      </div>
    </div>
  );
}
