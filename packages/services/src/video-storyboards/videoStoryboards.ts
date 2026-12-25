// Video storyboards on the Local Host that owns the workspace (specs/video-storyboards-row2643.md).
import {
  ServiceChannels,
  type MediaWorkspaceRef,
  type StoryboardGenerateRequest,
  type StoryboardJoinRequest,
  type StoryboardPlanRequest,
  type StoryboardRef,
  type StoryboardUpdateShotsRequest,
  type VideoStoryboard,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface StoryboardRouteView {
  readonly routeId: string;
  readonly label: string;
  readonly kind: "local";
  readonly model: string;
  /** False for the built-in FFmpeg synthetic renderer; true only for a declared video model route. */
  readonly generative: boolean;
  readonly maxClipSeconds: number;
  readonly supportsLastFrameConditioning: boolean;
  readonly available: boolean;
  readonly reason?: string;
}

export type StoryboardActionResult =
  | { readonly ok: true; readonly storyboard: VideoStoryboard }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface IVideoStoryboardService {
  /** Video routes usable for storyboard generation with honest availability and conditioning flags. */
  listRoutes(request: { workspace: MediaWorkspaceRef }): Promise<StoryboardRouteView[]>;
  /** Local chat models available on the Orvlet Engine for optional story-to-shot planning. */
  listPlannerModels(request: { workspace: MediaWorkspaceRef }): Promise<string[]>;
  /** Saved storyboards of this workspace, newest updated first. */
  list(request: { workspace: MediaWorkspaceRef }): Promise<VideoStoryboard[]>;
  /** Reads one storyboard of this workspace. */
  get(request: StoryboardRef): Promise<VideoStoryboard | null>;
  /** Plans a one-paragraph story into a validated ordered shot list (<=120 s total) and saves it. */
  plan(request: StoryboardPlanRequest): Promise<StoryboardActionResult>;
  /** Saves reordered or edited shots (prompts, durations <=120 s total, route) before final join. */
  updateShots(request: StoryboardUpdateShotsRequest): Promise<StoryboardActionResult>;
  /** Generates shots sequentially with last-frame extraction & conditioning handoff, or regenerates one shot. */
  startGeneration(request: StoryboardGenerateRequest): Promise<StoryboardActionResult>;
  /** Joins all ready shot clips in the current storyboard order into one playable MP4 (<=120 s). */
  joinClip(request: StoryboardJoinRequest): Promise<StoryboardActionResult>;
  /** Cancels an active generation or join, killing child processes and cleaning up partial files. */
  cancel(request: StoryboardRef): Promise<StoryboardActionResult>;
  /** Deletes a storyboard and its workspace files (refused while running). */
  remove(request: StoryboardRef): Promise<{ readonly ok: boolean; readonly message?: string }>;
}

export const IVideoStoryboardService = createServiceDescriptor<IVideoStoryboardService>(
  ServiceChannels.VideoStoryboards,
);
