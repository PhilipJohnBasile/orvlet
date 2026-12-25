// Multi-shot video projects of local projects (specs/video-creation.md, "Desktop"): the Local Host
// runs the `orvlet video` command for the window; the command owns the project file.
import { ServiceChannels, type MediaWorkspaceRef } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface VideoProjectTarget {
  workspace: MediaWorkspaceRef;
  /** The project folder, relative to the workspace (for example `video`). */
  projectDir: string;
}

/** One `orvlet video` call: its JSON answer, or the text it printed for a change. */
export type VideoCommandResult =
  | { readonly ok: true; readonly message: string; readonly data?: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type VideoRenderJob =
  | { readonly jobId: string; readonly state: "running"; readonly progress: readonly string[] }
  | { readonly jobId: string; readonly state: "succeeded"; readonly progress: readonly string[]; readonly result: unknown }
  | { readonly jobId: string; readonly state: "failed" | "canceled"; readonly progress: readonly string[]; readonly code: string; readonly message: string };

export type VideoProjectChange =
  | { kind: "init"; title: string; fps: number; size: string; provider?: string }
  | { kind: "shot-add"; color: string; seconds: number; prompt?: string; references?: string[] }
  | { kind: "shot-set"; id: string; color?: string; seconds?: number; prompt?: string; references?: string[] }
  | { kind: "shot-remove"; id: string }
  | { kind: "shot-move"; id: string; to: number }
  | { kind: "cue-add"; shotId: string; at: number; seconds: number; hz: number; gain?: number; label?: string }
  | { kind: "cue-remove"; id: string }
  | { kind: "reference-add"; file: string; label: string; license: string; providers: string[]; referenceKind: "likeness" | "object" | "style"; allowShared: boolean; allowRemix: boolean }
  | { kind: "reference-revoke"; id: string }
  | { kind: "provider"; providerId: string }
  | { kind: "visibility"; visibility: "private" | "shared" }
  | { kind: "restore"; revisionId: string };

export interface IVideoProjectService {
  /** The project's timeline, references, providers and draft state (`orvlet video show --json`). */
  show(request: VideoProjectTarget): Promise<VideoCommandResult>;
  history(request: VideoProjectTarget): Promise<VideoCommandResult>;
  change(request: VideoProjectTarget & { change: VideoProjectChange }): Promise<VideoCommandResult>;
  startRender(request: VideoProjectTarget): Promise<VideoRenderJob>;
  renderStatus(request: VideoProjectTarget & { jobId: string }): Promise<VideoRenderJob | null>;
  cancelRender(request: VideoProjectTarget & { jobId: string }): Promise<VideoRenderJob | null>;
  /** Publishes the current draft atomically to `out` (relative to the workspace). `hdr` streams it to an EXR frame folder or an HLG MP4 and answers with `data.hdr`, the run summary with peak memory (row 2642). */
  exportDraft(request: VideoProjectTarget & { out: string; hdr?: "exr" | "hlg" }): Promise<VideoCommandResult>;
  verify(request: VideoProjectTarget): Promise<VideoCommandResult>;
}

export const IVideoProjectService = createServiceDescriptor<IVideoProjectService>(ServiceChannels.VideoProjects);
