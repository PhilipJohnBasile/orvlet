/**
 * One reorderable shot row inside Settings → Media → Storyboard (specs/video-storyboards-row2643.md).
 * Supports HTML5 drag-and-drop, keyboard shortcuts (Alt+ArrowUp / Alt+ArrowDown), explicit Move up /
 * Move down buttons, inline prompt & duration edits, per-shot regeneration, and continuity badges.
 */
import type { DragEvent, KeyboardEvent } from "react";
import { ArrowDown, ArrowUp, GripVertical, RefreshCw, Trash2 } from "lucide-react";
import {
  isShotContinuityAligned,
  VIDEO_STORYBOARD_MAX_SHOT_SECONDS,
  VIDEO_STORYBOARD_MIN_SHOT_SECONDS,
  type StoryboardShot,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";

export interface StoryboardShotRowProps {
  shot: StoryboardShot;
  shots: readonly StoryboardShot[];
  index: number;
  disabled: boolean;
  isDragging: boolean;
  isDropTarget: boolean;
  canRegenerate: boolean;
  onMove: (fromIndex: number, toIndex: number) => void;
  onChangePrompt: (shotId: string, prompt: string) => void;
  onChangeDuration: (shotId: string, durationSeconds: number) => void;
  onRegenerate: (shotId: string) => void;
  onRemove: (shotId: string) => void;
  onDragStart: (index: number, event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (index: number, event: DragEvent<HTMLDivElement>) => void;
  onDrop: (index: number, event: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

const STATUS_LABEL: Record<StoryboardShot["status"], string> = {
  planned: "Planned",
  generating: "Generating…",
  ready: "Ready",
  failed: "Failed",
  canceled: "Canceled",
};

const STATUS_CLASS: Record<StoryboardShot["status"], string> = {
  planned: "bg-surface text-foreground-subtle border-border",
  generating: "bg-selected text-foreground border-border",
  ready: "bg-surface text-success border-border",
  failed: "bg-surface text-destructive border-border",
  canceled: "bg-surface text-warning border-border",
};

export function StoryboardShotRow({
  shot,
  shots,
  index,
  disabled,
  isDragging,
  isDropTarget,
  canRegenerate,
  onMove,
  onChangePrompt,
  onChangeDuration,
  onRegenerate,
  onRemove,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: StoryboardShotRowProps) {
  const aligned = isShotContinuityAligned(shots, index);
  const previousShot = index > 0 ? shots[index - 1] : undefined;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || !event.altKey) return;
    if (event.key === "ArrowUp" && index > 0) {
      event.preventDefault();
      onMove(index, index - 1);
    } else if (event.key === "ArrowDown" && index < shots.length - 1) {
      event.preventDefault();
      onMove(index, index + 1);
    }
  };

  let continuityText: string;
  let continuityTone = "text-foreground-subtle";
  if (index === 0) {
    if (shot.status === "ready" && shot.continuity.conditionedFromShotId) {
      continuityText = `Originally conditioned from ${shot.continuity.conditionedFromShotId} — regenerate to start fresh, or join in this order.`;
      continuityTone = "text-warning";
    } else if (shot.continuity.conditionedFromFramePath) {
      continuityText = `Opening shot conditioned from ${shot.continuity.conditionedFromFramePath}.`;
    } else {
      continuityText = "Opening shot (starts fresh).";
    }
  } else if (shot.status === "ready") {
    if (aligned && shot.continuity.conditionedFromFrameSha256) {
      continuityText = `Conditioned from Shot ${index} (${previousShot?.id}) last frame · sha256 ${shot.continuity.conditionedFromFrameSha256.slice(0, 10)}`;
      continuityTone = "text-success";
    } else {
      const source = shot.continuity.conditionedFromShotId ?? "fresh start";
      continuityText = `Order changed since generation (built from ${source}) — regenerate to re-condition from Shot ${index}, or join in this order.`;
      continuityTone = "text-warning";
    }
  } else {
    continuityText = `Will start from the extracted last frame of Shot ${index} (${previousShot?.id}).`;
  }

  return (
    <div
      role="listitem"
      tabIndex={0}
      draggable={!disabled}
      onKeyDown={handleKeyDown}
      onDragStart={(event) => onDragStart(index, event)}
      onDragOver={(event) => onDragOver(index, event)}
      onDrop={(event) => onDrop(index, event)}
      onDragEnd={onDragEnd}
      data-testid="storyboard-shot-row"
      data-shot-id={shot.id}
      data-shot-index={index}
      data-shot-status={shot.status}
      data-continuity-aligned={aligned ? "true" : "false"}
      className={`border-t border-border px-4 py-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        isDropTarget ? "bg-selected" : isDragging ? "bg-surface opacity-70" : "bg-background"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="inline-flex items-center gap-1 text-ui-sm font-medium text-foreground"
          title="Drag to reorder or press Alt+Up / Alt+Down"
        >
          <GripVertical className="size-4 text-foreground-subtlest" aria-hidden="true" />
          Shot {index + 1}
        </span>
        <span className="min-w-0 truncate text-ui-sm text-foreground-subtle">{shot.title}</span>
        <Badge variant="outline" className={STATUS_CLASS[shot.status]} data-testid={`storyboard-shot-status-${shot.id}`}>
          {STATUS_LABEL[shot.status]}
        </Badge>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <label className="flex items-center gap-1 text-ui-xs text-foreground-subtle">
            <span>Seconds</span>
            <Input
              type="number"
              min={VIDEO_STORYBOARD_MIN_SHOT_SECONDS}
              max={VIDEO_STORYBOARD_MAX_SHOT_SECONDS}
              step={0.5}
              aria-label={`Duration for shot ${index + 1} in seconds`}
              data-testid={`storyboard-shot-duration-${shot.id}`}
              value={String(shot.durationSeconds)}
              disabled={disabled}
              onChange={(event) => {
                const parsed = Number(event.target.value);
                if (Number.isFinite(parsed) && parsed > 0) onChangeDuration(shot.id, parsed);
              }}
              className="h-7 w-20 text-ui-sm"
            />
          </label>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled || index === 0}
            aria-label={`Move shot ${index + 1} up`}
            title="Move up (Alt+Up)"
            data-testid={`storyboard-shot-up-${shot.id}`}
            onClick={() => onMove(index, index - 1)}
          >
            <ArrowUp className="size-4" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled || index === shots.length - 1}
            aria-label={`Move shot ${index + 1} down`}
            title="Move down (Alt+Down)"
            data-testid={`storyboard-shot-down-${shot.id}`}
            onClick={() => onMove(index, index + 1)}
          >
            <ArrowDown className="size-4" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || !canRegenerate}
            data-testid={`storyboard-shot-regenerate-${shot.id}`}
            title={
              canRegenerate
                ? "Generate or regenerate this shot conditioned on the previous shot's last frame"
                : "Generate the previous shot first so its last frame is available"
            }
            onClick={() => onRegenerate(shot.id)}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Regenerate
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled || shots.length <= 1}
            aria-label={`Remove shot ${index + 1}`}
            data-testid={`storyboard-shot-remove-${shot.id}`}
            onClick={() => onRemove(shot.id)}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="mt-2">
        <Textarea
          aria-label={`Prompt for shot ${index + 1}`}
          data-testid={`storyboard-shot-prompt-${shot.id}`}
          value={shot.prompt}
          disabled={disabled}
          rows={2}
          onChange={(event) => onChangePrompt(shot.id, event.target.value)}
          className="w-full text-ui-sm"
        />
      </div>

      <div className="mt-2 space-y-1">
        {shot.cameraNote || shot.continuityNote ? (
          <div className="text-ui-xs text-foreground-subtle">
            {shot.cameraNote ? <span>Camera: {shot.cameraNote}</span> : null}
            {shot.cameraNote && shot.continuityNote ? <span> · </span> : null}
            {shot.continuityNote ? <span>Continuity: {shot.continuityNote}</span> : null}
          </div>
        ) : null}
        <div className={`text-ui-xs ${continuityTone}`} data-testid={`storyboard-shot-continuity-${shot.id}`}>
          {continuityText}
        </div>
        {shot.clipPath ? (
          <div className="font-mono text-ui-xs text-foreground-subtlest" data-testid={`storyboard-shot-artifact-${shot.id}`}>
            clip {shot.clipPath}
            {shot.lastFramePath ? ` · last frame ${shot.lastFramePath}` : ""}
          </div>
        ) : null}
        {shot.error ? (
          <div role="alert" className="text-ui-sm text-destructive" data-testid={`storyboard-shot-error-${shot.id}`}>
            {shot.error}
          </div>
        ) : null}
      </div>
    </div>
  );
}
