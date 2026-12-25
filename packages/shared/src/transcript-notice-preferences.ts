/**
 * The four independent transcript-notice toggles (specs/council-cpu-cli-proof-and-owner-preflight.md,
 * #3401). Shared by the settings schema (read and patch) and the Settings UI.
 *
 * This module is pure: no file system, process or DOM access. Legacy combined toggles
 * (`showCacheNotices`, `showTranscriptNotices`) migrate through `migrateNoticePreferences` in
 * `cli-and-ops/terminal-osc7577-and-notices.ts`, the single owner of the migration rule.
 */
import { z } from "zod";
import {
  migrateNoticePreferences,
  type FourWayNoticePreferences,
} from "./cli-and-ops/terminal-osc7577-and-notices.js";

export type TranscriptNoticePreferences = FourWayNoticePreferences;

export const TRANSCRIPT_NOTICE_PREFERENCE_KEYS = [
  "cacheMisses",
  "cacheWarming",
  "compactionCosts",
  "reasoningDrops",
] as const;
export type TranscriptNoticePreferenceKey = (typeof TRANSCRIPT_NOTICE_PREFERENCE_KEYS)[number];

export const DEFAULT_TRANSCRIPT_NOTICE_PREFERENCES: TranscriptNoticePreferences = Object.freeze({
  cacheMisses: true,
  cacheWarming: true,
  compactionCosts: true,
  reasoningDrops: true,
}) as TranscriptNoticePreferences;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function booleanField(raw: Record<string, unknown>, key: string): boolean | undefined {
  return typeof raw[key] === "boolean" ? (raw[key] as boolean) : undefined;
}

/**
 * Reads stored preferences field by field: a missing or non-boolean field takes its default and
 * never invalidates the others. Legacy combined toggles seed the four-way values through
 * `migrateNoticePreferences`; an explicit four-way value always wins over a legacy toggle.
 */
export function normalizeTranscriptNoticePreferences(value: unknown): TranscriptNoticePreferences {
  if (!isRecord(value)) return { ...DEFAULT_TRANSCRIPT_NOTICE_PREFERENCES };
  return migrateNoticePreferences({
    showCacheNotices: booleanField(value, "showCacheNotices"),
    showTranscriptNotices: booleanField(value, "showTranscriptNotices"),
    cacheMisses: booleanField(value, "cacheMisses"),
    cacheWarming: booleanField(value, "cacheWarming"),
    compactionCosts: booleanField(value, "compactionCosts"),
    reasoningDrops: booleanField(value, "reasoningDrops"),
  });
}

/** Settings file schema: always yields a complete value, never fails. */
export const transcriptNoticePreferencesSchema = z
  .unknown()
  .transform((value) => normalizeTranscriptNoticePreferences(value));

/** Patch schema: a write must be complete and valid. */
export const transcriptNoticePreferencesPatchSchema = z.strictObject({
  cacheMisses: z.boolean(),
  cacheWarming: z.boolean(),
  compactionCosts: z.boolean(),
  reasoningDrops: z.boolean(),
});
