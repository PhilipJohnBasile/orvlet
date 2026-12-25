import { type MotionDocument } from "./motionDocument.js";
import { type MotionDisclosure } from "./motionFrame.js";
// ---------------------------------------------------------------------------------------------
// Service results

export interface MotionVersionEntry {
  hash: string;
  parent: string | null;
  createdAt: number;
  reason: "create" | "edit";
}
export interface MotionExportRecord {
  versionHash: string;
  path: string;
  sha256: string;
  bytes: number;
  frames: number;
  fps: number;
  width: number;
  height: number;
  durationMs: number;
  exportedAt: number;
}
export interface MotionExportResult {
  record: MotionExportRecord;
  path: string;
  bytes: number;
  sha256: string;
  frames: number;
  fps: number;
  width: number;
  height: number;
  durationMs: number;
  /** Disclosures the caller accepted; empty when none applied. */
  acceptedDisclosures: MotionDisclosure[];
}
export interface MotionState {
  docId: string;
  /** The version the state describes: the head, or the requested older version. */
  versionHash: string;
  headHash: string;
  document: MotionDocument;
  versions: MotionVersionEntry[];
  canUndo: boolean;
  canRedo: boolean;
  exports: MotionExportRecord[];
  /** `create` only: false when the same request already produced this document. */
  created?: boolean;
}
export interface MotionSummary {
  docId: string;
  title: string;
  headHash: string;
  updatedAt: number;
  durationMs: number;
}

/** Thrown (by message prefix over RPC) when an edit targets a version that is no longer the head. */
export const MOTION_STALE_PREFIX = "Motion edit is stale";
export const MOTION_CONFLICT_PREFIX = "Motion edit conflicts";

