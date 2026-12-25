// Editing the restricted profile (specs/restricted-profile.md): one change at a time, the request the
// Host accepts and the view it returns. Pure; the node module locks, writes and keeps the history.
import { z } from "zod";
import {
  RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS,
  RESTRICTED_PROFILE_EXCEPTION_KINDS,
  RESTRICTED_PROFILE_MAX_EXCEPTION_DAYS,
  RESTRICTED_PROFILE_MAX_EXCEPTIONS,
  isRestrictedProfileExceptionExpired,
  normalizeRestrictedProfileTarget,
  restrictedProfileExceptionSchema,
  type RestrictedProfileException,
  type RestrictedProfileExceptionKind,
  type RestrictedProfileFile,
  type RestrictedProfileRoute,
  type RestrictedProfileState,
} from "./restricted-profile.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type RestrictedProfileChange =
  | { action: "enable" }
  | { action: "disable" }
  | {
      action: "add-exception";
      kind: RestrictedProfileExceptionKind;
      target: string;
      reason: string;
      days?: number;
      /** Random 8 hex characters; the node module supplies it. */
      id: string;
    }
  | { action: "remove-exception"; id: string }
  | { action: "remove-expired" };

/** Applies one change; returns the new file or an English error. */
export function applyRestrictedProfileChange(
  current: RestrictedProfileFile,
  change: RestrictedProfileChange,
  now: number = Date.now(),
): { ok: true; profile: RestrictedProfileFile } | { ok: false; error: string } {
  const updatedAt = new Date(now).toISOString();
  switch (change.action) {
    case "enable":
      return { ok: true, profile: { ...current, enabled: true, updatedAt } };
    case "disable":
      return { ok: true, profile: { ...current, enabled: false, updatedAt } };
    case "remove-exception": {
      if (!current.exceptions.some((exception) => exception.id === change.id)) {
        return { ok: false, error: `No exception has the id ${change.id}.` };
      }
      return { ok: true, profile: { ...current, updatedAt, exceptions: current.exceptions.filter((exception) => exception.id !== change.id) } };
    }
    case "remove-expired":
      return {
        ok: true,
        profile: { ...current, updatedAt, exceptions: current.exceptions.filter((exception) => !isRestrictedProfileExceptionExpired(exception, now)) },
      };
    case "add-exception": {
      const target = normalizeRestrictedProfileTarget(change.kind, change.target);
      if (!target.ok) return { ok: false, error: target.error };
      const reason = change.reason.trim();
      if (!reason) return { ok: false, error: "An exception needs a reason." };
      if (reason.length > 300) return { ok: false, error: "The reason is longer than 300 characters." };
      const days = change.days ?? RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS;
      if (!Number.isFinite(days) || days <= 0 || days > RESTRICTED_PROFILE_MAX_EXCEPTION_DAYS) {
        return { ok: false, error: `An exception lasts from a moment up to ${RESTRICTED_PROFILE_MAX_EXCEPTION_DAYS} days.` };
      }
      // Re-adding the same kind and target replaces it (a renewal), so there is one entry per target.
      const others = current.exceptions.filter((exception) => !(exception.kind === change.kind && exception.target === target.target));
      if (others.length >= RESTRICTED_PROFILE_MAX_EXCEPTIONS) {
        return { ok: false, error: `At most ${RESTRICTED_PROFILE_MAX_EXCEPTIONS} exceptions.` };
      }
      const exception: RestrictedProfileException = {
        id: `rpx-${change.id}`,
        kind: change.kind,
        target: target.target,
        reason,
        createdAt: updatedAt,
        expiresAt: new Date(now + Math.round(days * DAY_MS)).toISOString(),
      };
      const parsed = restrictedProfileExceptionSchema.safeParse(exception);
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "invalid exception" };
      return { ok: true, profile: { ...current, updatedAt, exceptions: [...others, parsed.data] } };
    }
  }
}

/** Host → renderer view (`ISystemService.getRestrictedProfile`). */
export interface RestrictedProfileView {
  state: RestrictedProfileState;
  /** How many earlier versions "Undo last change" can restore. */
  historyLength: number;
  routes: readonly RestrictedProfileRoute[];
  notCovered: readonly string[];
  now: string;
}

export const restrictedProfileChangeRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("enable") }).strict(),
  z.object({ action: z.literal("disable") }).strict(),
  z
    .object({
      action: z.literal("add-exception"),
      kind: z.enum(RESTRICTED_PROFILE_EXCEPTION_KINDS),
      target: z.string().trim().min(1).max(253),
      reason: z.string().trim().min(1).max(300),
      days: z.number().positive().max(RESTRICTED_PROFILE_MAX_EXCEPTION_DAYS).optional(),
    })
    .strict(),
  z.object({ action: z.literal("remove-exception"), id: z.string().regex(/^rpx-[0-9a-f]{8}$/u) }).strict(),
  z.object({ action: z.literal("remove-expired") }).strict(),
  z.object({ action: z.literal("rollback") }).strict(),
]);
export type RestrictedProfileChangeRequest = z.infer<typeof restrictedProfileChangeRequestSchema>;
