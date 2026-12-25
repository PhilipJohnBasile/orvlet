// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Consented guardian and learner profiles (specs/guardian-learner-profiles.md, row 1513). Pure rules:
// the enrollment file, the controls a guardian may set, quiet hours, the run admission a policy
// implies, and undo. No I/O and no clock of its own. Nothing here infers age: the learner says they
// are a learner, and both people consent before any control applies.
import { z } from "zod";

export const GUARDIAN_CONTROL_VALUES = {
  voice: ["allowed", "off"],
  memory: ["allowed", "off"],
  images: ["allowed", "off"],
  study: ["optional", "required"],
} as const;

export const guardianControlsSchema = z
  .object({
    voice: z.enum(GUARDIAN_CONTROL_VALUES.voice),
    memory: z.enum(GUARDIAN_CONTROL_VALUES.memory),
    images: z.enum(GUARDIAN_CONTROL_VALUES.images),
    study: z.enum(GUARDIAN_CONTROL_VALUES.study),
  })
  .strict();
export type GuardianControls = z.infer<typeof guardianControlsSchema>;

export const GUARDIAN_DEFAULT_CONTROLS: GuardianControls = { voice: "allowed", memory: "allowed", images: "allowed", study: "optional" };

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u, "Use HH:MM (24-hour).");
export const guardianQuietHoursSchema = z
  .object({ start: clock, end: clock })
  .strict()
  .refine((value) => value.start !== value.end, "Quiet hours need different start and end times.");
export type GuardianQuietHours = z.infer<typeof guardianQuietHoursSchema>;

export const guardianPolicySchema = z
  .object({
    revision: z.number().int().nonnegative(),
    controls: guardianControlsSchema,
    quietHours: guardianQuietHoursSchema.nullable(),
    setBy: z.enum(["guardian", "enrollment"]),
    setAt: z.number().int().nonnegative(),
  })
  .strict();
export type GuardianPolicy = z.infer<typeof guardianPolicySchema>;

export const GUARDIAN_UNLINK_NOTICES = ["notify", "silent"] as const;
export type GuardianUnlinkNotice = (typeof GUARDIAN_UNLINK_NOTICES)[number];

export const guardianNoticeSchema = z
  .object({
    id: z.string().min(1).max(64),
    at: z.number().int().nonnegative(),
    kind: z.enum(["unlinked", "policyChanged", "policyUndone"]),
    text: z.string().min(1).max(500),
    /** For the guardian: pending until their client reads it, delivered once it did; learnerOnly is never sent. */
    delivery: z.enum(["pending", "delivered", "learnerOnly"]),
  })
  .strict();
export type GuardianNotice = z.infer<typeof guardianNoticeSchema>;

export const GUARDIAN_HISTORY_LIMIT = 20;
export const GUARDIAN_NOTICE_LIMIT = 50;
export const GUARDIAN_NAME_MAX = 60;

const nameSchema = z.string().trim().min(1).max(GUARDIAN_NAME_MAX);

export const guardianEnrollmentSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{8,40}$/u),
    learnerName: nameSchema,
    guardianName: nameSchema,
    /** invited: the learner created it; linked: the guardian accepted too; unlinked: ended. */
    status: z.enum(["invited", "linked", "unlinked"]),
    createdAt: z.number().int().nonnegative(),
    linkedAt: z.number().int().nonnegative().optional(),
    unlinkedAt: z.number().int().nonnegative().optional(),
    unlinkedBy: z.enum(["learner", "guardian"]).optional(),
    /** Chosen by the learner when they create the link, shown to both, fixed for this link. */
    unlinkNotice: z.enum(GUARDIAN_UNLINK_NOTICES),
  })
  .strict();
export type GuardianEnrollment = z.infer<typeof guardianEnrollmentSchema>;

export const guardianFileSchema = z
  .object({
    version: z.literal(1),
    enrollment: guardianEnrollmentSchema.nullable(),
    policy: guardianPolicySchema,
    /** Earlier policies, newest last, for undo. */
    history: z.array(guardianPolicySchema).max(GUARDIAN_HISTORY_LIMIT),
    notices: z.array(guardianNoticeSchema).max(GUARDIAN_NOTICE_LIMIT),
  })
  .strict();
export type GuardianFile = z.infer<typeof guardianFileSchema>;

export function emptyGuardianFile(): GuardianFile {
  return {
    version: 1,
    enrollment: null,
    policy: { revision: 0, controls: { ...GUARDIAN_DEFAULT_CONTROLS }, quietHours: null, setBy: "enrollment", setAt: 0 },
    history: [],
    notices: [],
  };
}

/** Controls apply only while the link is accepted by both people. */
export function activePolicy(file: GuardianFile): GuardianPolicy | null {
  return file.enrollment?.status === "linked" ? file.policy : null;
}

function minutes(value: string): number {
  const [hours, mins] = value.split(":").map(Number) as [number, number];
  return hours * 60 + mins;
}

/** Whether the local wall-clock time `at` (minutes since midnight) falls in quiet hours. Overnight spans wrap. */
export function inQuietHours(quietHours: GuardianQuietHours | null, minuteOfDay: number): boolean {
  if (!quietHours) return false;
  const start = minutes(quietHours.start);
  const end = minutes(quietHours.end);
  return start < end ? minuteOfDay >= start && minuteOfDay < end : minuteOfDay >= start || minuteOfDay < end;
}

export function minuteOfDay(date: Date): number {
  return date.getHours() * 60 + date.getMinutes();
}

/** Tools a memory-off policy removes from every run (the private-memory tools of row 1477). */
export const GUARDIAN_MEMORY_TOOLS = ["MemoryRecall", "MemoryReflect", "MemoryRetain", "MemoryEdit", "SearchSessions", "BrowserMemorySearch", "ChronicleSearch"] as const;
/** Tools an images-off policy removes. */
export const GUARDIAN_IMAGE_TOOLS = ["GenerateImage"] as const;

export type GuardianRunAdmission =
  | { verdict: "allow"; toolDisallowlist: string[]; requireMemoryOff: boolean; startNowOnly: boolean }
  | { verdict: "reject"; reasonCode: "policy.quietHours" | "policy.studyRequired"; message: string };

/**
 * What the active policy means for one run of the learner: quiet hours refuse it, Study required
 * refuses a task whose output style is not Study, memory off removes the memory tools and requires
 * the task's memory to be off, images off removes image generation.
 */
export function guardianRunAdmission(
  policy: GuardianPolicy | null,
  input: { minuteOfDay: number; taskOutputStyle: string | null },
  guardianName: string,
): GuardianRunAdmission {
  if (!policy) return { verdict: "allow", toolDisallowlist: [], requireMemoryOff: false, startNowOnly: false };
  if (inQuietHours(policy.quietHours, input.minuteOfDay)) {
    return {
      verdict: "reject",
      reasonCode: "policy.quietHours",
      message: `Quiet hours set by ${guardianName} (${policy.quietHours!.start}–${policy.quietHours!.end}). Orvlet will answer again after ${policy.quietHours!.end}.`,
    };
  }
  if (policy.controls.study === "required" && input.taskOutputStyle !== "study") {
    return {
      verdict: "reject",
      reasonCode: "policy.studyRequired",
      message: `${guardianName} asked for Study mode. Choose Output style ▸ Study for this task, then send again.`,
    };
  }
  const tools: string[] = [];
  if (policy.controls.memory === "off") tools.push(...GUARDIAN_MEMORY_TOOLS);
  if (policy.controls.images === "off") tools.push(...GUARDIAN_IMAGE_TOOLS);
  return {
    verdict: "allow",
    toolDisallowlist: tools,
    requireMemoryOff: policy.controls.memory === "off",
    // Quiet hours apply when a run starts, so a queued message cannot run past the admission.
    startNowOnly: policy.quietHours !== null,
  };
}

export const guardianPolicyChangeSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    controls: guardianControlsSchema,
    quietHours: guardianQuietHoursSchema.nullable(),
  })
  .strict();
export type GuardianPolicyChange = z.infer<typeof guardianPolicyChangeSchema>;

/** A guardian's change: refused when the policy moved on since they read it (no lost updates). */
export function applyGuardianChange(file: GuardianFile, change: GuardianPolicyChange, now: number): { ok: true; file: GuardianFile } | { ok: false; reason: string } {
  if (file.enrollment?.status !== "linked") return { ok: false, reason: "The link is not active." };
  if (change.expectedRevision !== file.policy.revision) return { ok: false, reason: "The policy changed since you opened it. Reload and try again." };
  const next: GuardianPolicy = { revision: file.policy.revision + 1, controls: change.controls, quietHours: change.quietHours, setBy: "guardian", setAt: now };
  return { ok: true, file: { ...file, policy: next, history: [...file.history, file.policy].slice(-GUARDIAN_HISTORY_LIMIT) } };
}

/** Undo: the previous policy comes back as a new revision; the undone one stays in the history. */
export function undoGuardianChange(file: GuardianFile, expectedRevision: number, now: number): { ok: true; file: GuardianFile } | { ok: false; reason: string } {
  if (file.enrollment?.status !== "linked") return { ok: false, reason: "The link is not active." };
  if (expectedRevision !== file.policy.revision) return { ok: false, reason: "The policy changed since you opened it. Reload and try again." };
  const previous = file.history.at(-1);
  if (!previous) return { ok: false, reason: "There is no earlier policy to go back to." };
  const restored: GuardianPolicy = { ...previous, revision: file.policy.revision + 1, setBy: "guardian", setAt: now };
  return { ok: true, file: { ...file, policy: restored, history: [...file.history.slice(0, -1), file.policy].slice(-GUARDIAN_HISTORY_LIMIT) } };
}

export function describeControls(policy: GuardianPolicy): string[] {
  const lines = [
    policy.controls.voice === "off" ? "Voice input and read aloud are off." : "Voice is allowed.",
    policy.controls.memory === "off" ? "Memory is off: nothing is remembered between tasks." : "Memory is allowed.",
    policy.controls.images === "off" ? "Image generation is off." : "Image generation is allowed.",
    policy.controls.study === "required" ? "Study mode is required." : "Study mode is optional.",
  ];
  lines.push(policy.quietHours ? `Quiet hours ${policy.quietHours.start}–${policy.quietHours.end}.` : "No quiet hours.");
  return lines;
}
