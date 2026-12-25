// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * The game playtest service protocol (specs/game-engine-playtest-loop.md, "In the app", row 1529):
 * one validated request union crosses the artifact service to the Local Host that owns the
 * workspace; the Host answers with session records. Pure.
 */
import { z } from "zod";
import type { EvidenceKind, PlaytestBudget, PlaytestRunState, ProjectDetection } from "./game-engine-playtest.js";

/**
 * The versioned adapter manifest: the exact engine series (and explicit `<major>.<minor>+` floors)
 * each adapter supports. Godot 4.8+ is the modern baseline (native Apple Silicon arm64 builds,
 * Metal driver, .NET 10), alongside the previously verified 4.4 series; Unity has no executed lane.
 */
export const GAME_PLAYTEST_ADAPTER_MANIFEST: { readonly version: 1; readonly supported: { readonly godot: readonly string[]; readonly unity: readonly string[] } } = {
  version: 1,
  supported: { godot: ["4.8+", "4.4"], unity: [] },
};

/** The default bounded playtest: ten scripted input events over 60 frames, 20 s wall clock, seed 7. */
export const GAME_PLAYTEST_DEFAULT_BUDGET: PlaytestBudget = { seconds: 20, inputEvents: 10, frames: 60, seed: 7, networkAllowed: false };

/** A replacement script is read once and bounded. */
export const GAME_PLAYTEST_MAX_PROPOSAL_BYTES = 256 * 1024;

const id = z.string().regex(/^gp-[a-f0-9]{8}$/u);
const absolutePath = z
  .string()
  .min(2)
  .max(4096)
  .refine((value) => value.startsWith("/") && !value.includes("\0"), "an absolute path");

export const gamePlaytestRequestSchema = z.discriminatedUnion("kind", [
  /** Whether a Godot binary is found (explicit, ORVLET_GODOT_PATH, PATH), without running it. */
  z.object({ kind: z.literal("status"), binaryPath: absolutePath.optional() }).strict(),
  z.object({ kind: z.literal("list") }).strict(),
  z.object({ kind: z.literal("read"), sessionId: id }).strict(),
  z
    .object({
      kind: z.literal("start"),
      projectRoot: absolutePath,
      binaryPath: absolutePath.optional(),
      budget: z
        .object({
          seconds: z.number().int().min(1).max(600),
          inputEvents: z.number().int().min(1).max(10_000),
          frames: z.number().int().min(1).max(1_000_000),
          seed: z.number().int().min(0).max(2_147_483_647),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("proposeRepair"),
      sessionId: id,
      /** Project-relative script the repair replaces, e.g. `player.gd`. */
      path: z.string().min(1).max(1024),
      /** The file whose content is the proposed script (read once). */
      replacementFile: absolutePath,
    })
    .strict(),
  /** The user's decision in the review: only `approve: true` applies the proposal. */
  z.object({ kind: z.literal("decideRepair"), sessionId: id, approve: z.boolean() }).strict(),
  z.object({ kind: z.literal("cancel"), sessionId: id }).strict(),
]);
export type GamePlaytestRequest = z.input<typeof gamePlaytestRequestSchema>;
export type GamePlaytestParsedRequest = z.output<typeof gamePlaytestRequestSchema>;

export type GamePlaytestSessionState =
  | "first-run"
  | "no-defect"
  | "playtest-failed"
  | "defect-observed"
  | "awaiting-approval"
  | "repair-rejected"
  | "repeat-run"
  | "repair-verified"
  | "repair-unverified"
  | "edit-refused"
  | "refused"
  | "cancelled"
  | "interrupted";

export interface GamePlaytestRunView {
  runId: string;
  state: PlaytestRunState;
  exitCode: number | null;
  inputEvents: string[];
  defects: Array<{ defectId: string; path?: string; frame?: number; seed?: number }>;
  scriptErrors: Array<{ message: string; path?: string; line?: number }>;
  playtestOk: boolean;
  framesObserved?: number;
  evidence: EvidenceKind[];
  startedAt: string;
  endedAt?: string;
}

export interface GamePlaytestSession {
  id: string;
  taskId: string;
  /** `workspaceIdentity?.trim() || workspacePath`. */
  workspace: string;
  projectRoot: string;
  createdAt: string;
  updatedAt: string;
  state: GamePlaytestSessionState;
  detail: string;
  binary?: { path: string; source: "explicit" | "env" | "path"; version: string };
  detection?: ProjectDetection;
  budget: PlaytestBudget;
  runs: GamePlaytestRunView[];
  proposal?: {
    path: string;
    replacementFile: string;
    beforeSha256: string;
    afterSha256: string;
    before: string;
    after: string;
    proposedAt: string;
    decision?: { approved: boolean; at: string };
  };
  edit?: { applied: boolean; reason?: string; idempotencyKey: string; beforeSha256?: string; afterSha256?: string; checkpointPath?: string };
  verification?: { ok: boolean; reason?: string };
}

export type GamePlaytestResponse =
  | {
      kind: "status";
      binary: { ok: true; path: string; source: "explicit" | "env" | "path" } | { ok: false; detail: string };
      supported: { godot: readonly string[]; unity: readonly string[] };
    }
  | { kind: "sessions"; sessions: GamePlaytestSession[] }
  | { kind: "session"; session: GamePlaytestSession }
  | { kind: "cancelled"; cancelled: boolean };
