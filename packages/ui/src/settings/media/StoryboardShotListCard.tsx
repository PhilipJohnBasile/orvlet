/**
 * Duration budget bar, validation alerts, and reorderable shot list card for
 * Settings → Media → Storyboard (specs/video-storyboards-row2643.md).
 */
import type { DragEvent } from "react";
import { Plus } from "lucide-react";
import {
  formatStoryboardDuration,
  VIDEO_STORYBOARD_MAX_SHOTS,
  VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
  type StoryboardShot,
  type StoryboardValidationIssue,
  type VideoStoryboard,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StoryboardShotRow } from "./StoryboardShotRow.js";

export interface StoryboardShotListCardProps {
  storyboard: VideoStoryboard;
  shots: readonly StoryboardShot[];
  totalSeconds: number;
  overCap: boolean;
  dirty: boolean;
  disabled: boolean;
  validationIssues: readonly StoryboardValidationIssue[];
  dragIndex: number | null;
  dropIndex: number | null;
  onMove: (fromIndex: number, toIndex: number) => void;
  onChangePrompt: (shotId: string, prompt: string) => void;
  onChangeDuration: (shotId: string, durationSeconds: number) => void;
  onRegenerate: (shotId: string) => void;
  onRemove: (shotId: string) => void;
  onAddShot: () => void;
  onSaveEdits: () => void;
  onDragStart: (index: number, event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (index: number, event: DragEvent<HTMLDivElement>) => void;
  onDrop: (index: number, event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

export function StoryboardShotListCard({
  storyboard,
  shots,
  totalSeconds,
  overCap,
  dirty,
  disabled,
  validationIssues,
  dragIndex,
  dropIndex,
  onMove,
  onChangePrompt,
  onChangeDuration,
  onRegenerate,
  onRemove,
  onAddShot,
  onSaveEdits,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: StoryboardShotListCardProps) {
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-ui-base font-medium text-foreground" data-testid="storyboard-active-title">
              {storyboard.title}
            </div>
            <div className="text-ui-xs text-foreground-subtle">
              {storyboard.width}×{storyboard.height} · {storyboard.fps} fps · {shots.length} shot{shots.length === 1 ? "" : "s"} ·{" "}
              {storyboard.plannerSource === "model" && storyboard.plannerModel
                ? `Planned with ${storyboard.plannerModel}`
                : "Planned locally (deterministic)"}
            </div>
          </div>
          <div
            className={`text-ui-sm font-medium ${overCap ? "text-destructive" : "text-foreground"}`}
            data-testid="storyboard-duration-budget"
            data-total-seconds={totalSeconds}
            data-over-cap={overCap ? "true" : "false"}
          >
            {formatStoryboardDuration(totalSeconds)} / 2:00 ({totalSeconds.toFixed(1)} s of 120 s max)
          </div>
        </div>
        <Progress
          value={Math.min(100, (totalSeconds / VIDEO_STORYBOARD_MAX_TOTAL_SECONDS) * 100)}
          indicatorClassName={overCap ? "bg-destructive" : "bg-primary"}
        />
        {storyboard.plannerNote ? (
          <div className="text-ui-xs text-foreground-subtle" data-testid="storyboard-planner-note">
            {storyboard.plannerNote}
          </div>
        ) : null}
        {validationIssues.length > 0 ? (
          <div role="alert" className="space-y-1 text-ui-sm text-destructive" data-testid="storyboard-validation-issues">
            {validationIssues.map((issue) => (
              <div key={`${issue.code}-${issue.shotId ?? "all"}`}>{issue.message}</div>
            ))}
          </div>
        ) : null}
      </div>

      <div role="list" aria-label="Storyboard shots" data-testid="storyboard-shot-list">
        {shots.map((shot, index) => (
          <StoryboardShotRow
            key={shot.id}
            shot={shot}
            shots={shots}
            index={index}
            disabled={disabled}
            isDragging={dragIndex === index}
            isDropTarget={dropIndex === index && dragIndex !== null && dragIndex !== index}
            canRegenerate={index === 0 || Boolean(shots[index - 1]?.lastFramePath)}
            onMove={onMove}
            onChangePrompt={onChangePrompt}
            onChangeDuration={onChangeDuration}
            onRegenerate={onRegenerate}
            onRemove={onRemove}
            onDragStart={onDragStart}
            onDragOver={onDragOver}
            onDrop={onDrop}
            onDragEnd={onDragEnd}
          />
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="storyboard-add-shot"
          disabled={disabled || shots.length >= VIDEO_STORYBOARD_MAX_SHOTS || totalSeconds + 1 > VIDEO_STORYBOARD_MAX_TOTAL_SECONDS}
          onClick={onAddShot}
        >
          <Plus className="size-4" aria-hidden="true" />
          Add shot
        </Button>
        {dirty ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="storyboard-save-edits"
            disabled={disabled || validationIssues.length > 0}
            onClick={onSaveEdits}
          >
            Save shot edits
          </Button>
        ) : null}
        <span className="ml-auto text-ui-xs text-foreground-subtlest">
          Reorder shots with drag-and-drop, Move up / Move down, or Alt+Arrow keys before joining.
        </span>
      </div>
    </SettingsGroupCard>
  );
}
