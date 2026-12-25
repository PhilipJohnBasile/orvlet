import type { DatabaseStartupState } from "@orvlet/shared/database-startup";

/** A migration shows its progress screen only after running this long; shorter ones keep the app shell. */
export const MIGRATION_PROGRESS_DELAY_MS = 1_500;

/**
 * Whether storage preparation replaces the app shell with its own screen (specs/standalone-desktop.md,
 * "Startup"): always on failure (storage preparation failed, checksum mismatch, lock timeout...), and for
 * a migration that has run for at least {@link MIGRATION_PROGRESS_DELAY_MS}.
 */
export function shouldShowDatabaseStartupScreen(
  state: DatabaseStartupState | null,
  now: number,
): boolean {
  if (state?.phase === "failed") return true;
  const migrating = state?.migration !== undefined && state.migration.kind !== "none";
  return migrating && now - state.startedAt >= MIGRATION_PROGRESS_DELAY_MS;
}
