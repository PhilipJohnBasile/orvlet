/**
 * Generation, cancel, final clip join controls, and rendered artifact summary for
 * Settings → Media → Storyboard (specs/video-storyboards-row2643.md).
 */
import { Film, Loader2, Play, Square } from "lucide-react";
import { formatStoryboardDuration, type VideoStoryboard } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export interface StoryboardRenderPanelProps {
  storyboard: VideoStoryboard;
  isRunning: boolean;
  canGenerate: boolean;
  canJoin: boolean;
  finalClipStale: boolean;
  onGenerate: () => void;
  onJoin: () => void;
  onCancel: () => void;
}

export function StoryboardRenderPanel({
  storyboard,
  isRunning,
  canGenerate,
  canJoin,
  finalClipStale,
  onGenerate,
  onJoin,
  onCancel,
}: StoryboardRenderPanelProps) {
  return (
    <SettingsGroupCard>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <Button type="button" data-testid="storyboard-generate-button" disabled={!canGenerate} onClick={onGenerate}>
          {storyboard.status === "generating" ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Play className="size-4" aria-hidden="true" />
          )}
          Generate shots sequentially
        </Button>
        <Button type="button" variant="outline" data-testid="storyboard-join-button" disabled={!canJoin} onClick={onJoin}>
          {storyboard.status === "joining" ? (
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Film className="size-4" aria-hidden="true" />
          )}
          Join final clip
        </Button>
        {isRunning ? (
          <Button type="button" variant="destructive" data-testid="storyboard-cancel-button" onClick={onCancel}>
            <Square className="size-3.5" aria-hidden="true" />
            Cancel
          </Button>
        ) : null}
      </div>

      <div
        className="border-t border-border px-4 py-2 text-ui-sm text-foreground-subtle"
        data-testid="storyboard-status"
        data-storyboard-status={storyboard.status}
      >
        <span className="font-medium text-foreground">Status: {storyboard.status}</span>
        {storyboard.progressMessage ? <span> · {storyboard.progressMessage}</span> : null}
        {storyboard.error ? <div className="mt-1 text-destructive">{storyboard.error}</div> : null}
      </div>

      {storyboard.finalClip ? (
        <div className="space-y-1.5 border-t border-border px-4 py-3" data-testid="storyboard-final-clip">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">Final joined clip</span>
            <Badge variant="outline" className="text-ui-xs">
              {formatStoryboardDuration(storyboard.finalClip.durationSeconds)} ({storyboard.finalClip.frames} frames)
            </Badge>
            {finalClipStale ? (
              <Badge variant="outline" className="text-warning" data-testid="storyboard-final-stale">
                Shots changed since join — re-join to apply new order
              </Badge>
            ) : null}
          </div>
          <div className="font-mono text-ui-xs text-foreground" data-testid="storyboard-final-path">
            {storyboard.finalClip.path}
          </div>
          <div className="text-ui-xs text-foreground-subtle" data-testid="storyboard-final-order">
            Joined shot order: {storyboard.finalClip.shotOrder.join(" → ")} · {storyboard.finalClip.width}×{storyboard.finalClip.height} @ {storyboard.finalClip.fps} fps · {storyboard.finalClip.bytes} bytes · sha256 {storyboard.finalClip.sha256.slice(0, 12)}
          </div>
          <div className="font-mono text-ui-xs text-foreground-subtlest">
            Provenance: {storyboard.finalClip.provenancePath}
          </div>
        </div>
      ) : null}
    </SettingsGroupCard>
  );
}
