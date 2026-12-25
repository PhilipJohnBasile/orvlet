// Media finishing on the Local Host that owns the project (specs/media-finishing.md, "Local Host service").
import { ServiceChannels, type MediaWorkspaceRef } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { VerifyStatus } from "./job.js";
import type { FinishingManifest, FinishingOperationInput, HistoryEntry, ValidationCheck } from "./types.js";

export interface FinishingRouteView {
  readonly id: string;
  readonly kind: "local" | "model";
  readonly label: string;
  readonly available: boolean;
  readonly reason?: string;
  /** Model routes: the model and the scales it offers. */
  readonly model?: { readonly id: string; readonly license: string; readonly weightsSha256: string };
  readonly scales?: readonly number[];
}

export type FinishingJobView =
  | { readonly jobId: string; readonly state: "running"; readonly sourcePath: string; readonly routeId: string; readonly startedAt: number }
  | { readonly jobId: string; readonly state: "succeeded"; readonly sourcePath: string; readonly routeId: string; readonly startedAt: number; readonly outputPath: string; readonly manifestPath: string; readonly manifest: FinishingManifest }
  | { readonly jobId: string; readonly state: "failed" | "canceled"; readonly sourcePath: string; readonly routeId: string; readonly startedAt: number; readonly stage: string; readonly message: string; readonly checks?: readonly ValidationCheck[] };

export interface IMediaFinishingService {
  listRoutes(request: { workspace: MediaWorkspaceRef }): Promise<FinishingRouteView[]>;
  /** Starts one job; the export goes next to the source inside the project. */
  start(request: { workspace: MediaWorkspaceRef; sourcePath: string; operations: FinishingOperationInput[]; routeId: string }): Promise<FinishingJobView>;
  status(request: { workspace: MediaWorkspaceRef; jobId: string }): Promise<FinishingJobView | null>;
  cancel(request: { workspace: MediaWorkspaceRef; jobId: string }): Promise<FinishingJobView | null>;
  /** `finishing-history.json` of a project folder (relative path; "" is the project root). */
  history(request: { workspace: MediaWorkspaceRef; folder: string }): Promise<HistoryEntry[]>;
  verify(request: { workspace: MediaWorkspaceRef; manifestPath: string }): Promise<{ status: VerifyStatus; detail: string }>;
}

export const IMediaFinishingService = createServiceDescriptor<IMediaFinishingService>(ServiceChannels.MediaFinishing);
