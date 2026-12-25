import { z } from "zod";
import type { GitWorktreeCreateResult } from "./git.js";

const workspace = { workspacePath: z.string().min(1), workspaceIdentity: z.string().optional() };
export const gitWorktreeParkingCaptureRequestSchema = z.object({
  ...workspace, worktreePath: z.string().min(1), worktreeIdentity: z.string().optional(), confirm: z.literal(true),
}).strict();
export type GitWorktreeParkingCaptureRequest = z.infer<typeof gitWorktreeParkingCaptureRequestSchema>;
export const gitWorktreeParkingRecoveryRequestSchema = z.object({
  ...workspace, recoveryId: z.string().uuid(), confirm: z.literal(true),
}).strict();
export type GitWorktreeParkingRecoveryRequest = z.infer<typeof gitWorktreeParkingRecoveryRequestSchema>;
export const gitWorktreeParkingListRequestSchema = z.object(workspace).strict();
export type GitWorktreeParkingListRequest = z.infer<typeof gitWorktreeParkingListRequestSchema>;
export interface GitWorktreeParkingCaptureSummary {
  recoveryId: string;
  createdAt: string;
  branch: string;
  sourceWorktreePath: string;
  sourceWorkspaceIdentity: string;
  state: "captured" | "recovered" | "incomplete" | "interrupted" | "parked" | "restoring" | "restored";
  recoveredWorktreePath?: string;
  reclaimAllowed: false;
}
export interface GitWorktreeParkingListResult {
  captures: GitWorktreeParkingCaptureSummary[];
  issues: Array<{ recoveryId: string; message: string }>;
}
export interface GitWorktreeParkingRecoveryResult {
  recoveryId: string;
  checkout: GitWorktreeCreateResult;
  alreadyRecovered: boolean;
  reclaimAllowed: false;
}
