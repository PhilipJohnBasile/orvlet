// Pure model for the ⌘Q hold-to-quit confirmation overlay (Wave 11E #19).

export const QUIT_HOLD_DURATION_MS = 750;

export interface QuitGuardContext {
  runningAgentCount: number;
  loadedLocalModelName?: string | null;
}

export function shouldGuardQuit(ctx: QuitGuardContext): boolean {
  return ctx.runningAgentCount > 0 || Boolean(ctx.loadedLocalModelName?.trim());
}

export function computeQuitHoldProgress(
  elapsedMs: number,
  durationMs: number = QUIT_HOLD_DURATION_MS,
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 1;
  return Math.max(0, Math.min(1, elapsedMs / durationMs));
}

export function formatQuitGuardReason(ctx: QuitGuardContext): string {
  const parts: string[] = [];
  if (ctx.runningAgentCount > 0) {
    parts.push(
      ctx.runningAgentCount === 1
        ? "1 active agent running"
        : `${ctx.runningAgentCount} active agents running`,
    );
  }
  if (ctx.loadedLocalModelName?.trim()) {
    parts.push(`${ctx.loadedLocalModelName.trim()} loaded in memory`);
  }
  return parts.join(" · ");
}
