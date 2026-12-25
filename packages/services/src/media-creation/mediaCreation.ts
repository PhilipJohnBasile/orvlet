// Media creation jobs on the Local Host that owns the workspace (specs/media-creation-jobs.md,
// "Local Host service").
import {
  ServiceChannels,
  type MediaCreationSubmitRequest,
  type MediaJobRef,
  type MediaWorkspaceRef,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { MediaJobRecord, MediaRouteCapabilities, MediaSubmitResult } from "./mediaCreationTypes.js";

export type MediaRouteView = MediaRouteCapabilities & { readonly available: boolean; readonly reason?: string };

export interface IMediaCreationService {
  /** Routes of this Host with their availability; rebuilt on every call. */
  listRoutes(request: { workspace: MediaWorkspaceRef }): Promise<MediaRouteView[]>;
  submit(request: MediaCreationSubmitRequest): Promise<MediaSubmitResult>;
  /** Jobs of the workspace, newest first. */
  list(request: { workspace: MediaWorkspaceRef }): Promise<MediaJobRecord[]>;
  get(request: MediaJobRef): Promise<MediaJobRecord | null>;
  /** One provider status read for an external job; a local job is returned as it is. */
  refresh(request: MediaJobRef): Promise<MediaJobRecord | null>;
  cancel(request: MediaJobRef): Promise<MediaJobRecord | null>;
  /**
   * Runs a failed, interrupted or canceled local job again on a route that keeps finished parts (a
   * windowed video route makes only the windows that are missing, specs/video-long-windows.md).
   */
  /** Local music tool routes that can transcribe an audio file of the project (specs/local-music-yue2.md). */
  listTranscribeRoutes(request: { workspace: MediaWorkspaceRef }): Promise<{ routeId: string; label: string }[]>;
  /** One transcription of a project audio file on such a route; no job is created. */
  transcribe(request: { workspace: MediaWorkspaceRef; routeId: string; audioPath: string }): Promise<
    { ok: true; routeId: string; text: string; seconds: number } | { ok: false; message: string }
  >;
  retry(request: MediaJobRef): Promise<{ ok: true; job: MediaJobRecord } | { ok: false; message: string }>;
}

export const IMediaCreationService = createServiceDescriptor<IMediaCreationService>(ServiceChannels.MediaCreation);
