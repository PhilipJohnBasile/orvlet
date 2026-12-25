/**
 * Story-to-shot planning card for Settings → Media → Storyboard (specs/video-storyboards-row2643.md).
 */
import { Sparkles } from "lucide-react";
import type { StoryboardRouteView } from "@orvlet/services";
import type { VideoStoryboard } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export const DETERMINISTIC_PLANNER_VALUE = "__deterministic__";

export interface StoryboardPlannerCardProps {
  story: string;
  title: string;
  targetSeconds: string;
  routeId: string;
  plannerModel: string;
  routes: readonly StoryboardRouteView[];
  plannerModels: readonly string[];
  storyboards: readonly VideoStoryboard[];
  activeId: string | null;
  disabled: boolean;
  error: string | null;
  notice: string | null;
  onChangeStory: (value: string) => void;
  onChangeTitle: (value: string) => void;
  onChangeTargetSeconds: (value: string) => void;
  onChangeRouteId: (value: string) => void;
  onChangePlannerModel: (value: string) => void;
  onSelectStoryboard: (id: string) => void;
  onPlan: () => void;
}

export function StoryboardPlannerCard({
  story,
  title,
  targetSeconds,
  routeId,
  plannerModel,
  routes,
  plannerModels,
  storyboards,
  activeId,
  disabled,
  error,
  notice,
  onChangeStory,
  onChangeTitle,
  onChangeTargetSeconds,
  onChangeRouteId,
  onChangePlannerModel,
  onSelectStoryboard,
  onPlan,
}: StoryboardPlannerCardProps) {
  const selectedRoute = routes.find((entry) => entry.routeId === routeId);

  return (
    <SettingsGroupCard>
      <div className="px-4 py-3">
        <div className="text-ui-base font-medium text-foreground">Plan a video storyboard</div>
        <div className="mt-1 text-ui-sm text-foreground-subtle">
          Write a one-paragraph story to plan sequential shots up to 2:00. Each shot starts from the extracted last frame of the previous shot, and you can reorder shots before joining the final clip.
        </div>
      </div>
      <SettingsRow
        label="Story paragraph"
        description="Describe the visual progression from opening to closing beat."
        controlLayout="stacked"
        control={
          <Textarea
            aria-label="Story paragraph"
            data-testid="storyboard-story-input"
            value={story}
            onChange={(event) => onChangeStory(event.target.value)}
            rows={3}
            disabled={disabled}
            placeholder="A lantern lights up on a misty pier at dawn. A wooden boat pushes away into the calm harbor. Sunlight breaks over the lighthouse as the boat glides toward the open sea."
            className="w-full"
          />
        }
      />
      <SettingsRow
        label="Video route"
        description={
          selectedRoute
            ? `${selectedRoute.model} · max ${selectedRoute.maxClipSeconds} s/shot${selectedRoute.generative ? " · generative" : " · synthetic FFmpeg"}`
            : "Choose a route that supports first-frame conditioning."
        }
        controlLayout="wide"
        control={
          <Select value={routeId} onValueChange={onChangeRouteId} disabled={disabled}>
            <SelectTrigger aria-label="Storyboard video route" data-testid="storyboard-route-select" className="min-w-70">
              <SelectValue placeholder="Choose a video route" />
            </SelectTrigger>
            <SelectContent>
              {routes.map((entry) => (
                <SelectItem key={entry.routeId} value={entry.routeId} disabled={!entry.available}>
                  {entry.label}
                  {entry.available ? "" : ` (unavailable: ${entry.reason ?? "unavailable"})`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Planning options"
        description="Optional title, target total duration (1–120 s), and optional local chat planner model."
        controlLayout="stacked"
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Storyboard title"
              data-testid="storyboard-title-input"
              value={title}
              onChange={(event) => onChangeTitle(event.target.value)}
              disabled={disabled}
              placeholder="Optional title"
              className="min-w-52"
            />
            <Input
              aria-label="Target duration in seconds"
              data-testid="storyboard-target-seconds"
              value={targetSeconds}
              onChange={(event) => onChangeTargetSeconds(event.target.value)}
              disabled={disabled}
              placeholder="Seconds (<=120)"
              className="w-32"
            />
            <Select value={plannerModel} onValueChange={onChangePlannerModel} disabled={disabled}>
              <SelectTrigger aria-label="Story planner" data-testid="storyboard-planner-select" className="min-w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DETERMINISTIC_PLANNER_VALUE}>Local deterministic planner</SelectItem>
                {plannerModels.map((modelId) => (
                  <SelectItem key={modelId} value={modelId}>
                    Local chat model: {modelId}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              data-testid="storyboard-plan-button"
              disabled={disabled || !story.trim()}
              onClick={onPlan}
            >
              <Sparkles className="size-4" aria-hidden="true" />
              Plan shots
            </Button>
          </div>
        }
      />
      {storyboards.length > 1 ? (
        <SettingsRow
          label="Saved storyboards"
          controlLayout="wide"
          control={
            <Select value={activeId ?? ""} onValueChange={onSelectStoryboard} disabled={disabled}>
              <SelectTrigger aria-label="Saved storyboards" data-testid="storyboard-saved-select" className="min-w-70">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {storyboards.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.title} ({item.shots.length} shots)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      ) : null}
      {error ? (
        <div role="alert" className="border-t border-border px-4 py-2 text-ui-sm text-destructive" data-testid="storyboard-error">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="border-t border-border px-4 py-2 text-ui-sm text-foreground-subtle" data-testid="storyboard-notice">
          {notice}
        </div>
      ) : null}
    </SettingsGroupCard>
  );
}
