// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Install & Restart journey and its durable result (specs/manual-in-app-updates.md, "Install and
// restart journey"). Shared by Main (which runs the install) and the renderer (which shows it).
import { z } from "zod";

export const INSTALL_STEPS = ["verify", "prepare", "replace", "relaunch"] as const;
export type InstallStep = (typeof INSTALL_STEPS)[number];
export type InstallStepState = "pending" | "running" | "done" | "failed";

export const INSTALL_STEP_LABELS: Record<InstallStep, string> = {
  verify: "Verify the download",
  prepare: "Open the update",
  replace: "Replace the app",
  relaunch: "Restart Orvlet",
};

export const installJourneySchema = z.strictObject({
  fromVersion: z.string(),
  toVersion: z.string(),
  steps: z.strictObject({
    verify: z.enum(["pending", "running", "done", "failed"]),
    prepare: z.enum(["pending", "running", "done", "failed"]),
    replace: z.enum(["pending", "running", "done", "failed"]),
    relaunch: z.enum(["pending", "running", "done", "failed"]),
  }),
  log: z.array(z.string().max(500)).max(200),
  /** The installer cannot be dismissed while the journey is running. */
  dismissable: z.boolean(),
});
export type InstallJourney = z.infer<typeof installJourneySchema>;

export const installResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("success"), fromVersion: z.string(), toVersion: z.string(), finishedAt: z.string() }),
  z.strictObject({
    status: z.literal("failed"),
    fromVersion: z.string(),
    toVersion: z.string(),
    step: z.enum(INSTALL_STEPS),
    cause: z.string(),
    finishedAt: z.string(),
  }),
]);
export type InstallResult = z.infer<typeof installResultSchema>;

/** Reply to starting an install: the journey ran (its result follows) or could not start. */
export const installStartResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), problem: z.string() }),
]);
export type InstallStartResult = z.infer<typeof installStartResultSchema>;
