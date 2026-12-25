import { useEffect, useState, type ReactNode } from "react";
import { canRetryDatabaseStartup, type DatabaseStartupState } from "@orvlet/shared/database-startup";
import { RootStartupLoading } from "@/root/RootStartupLoading.js";
import { formatStartupMessage } from "@/root/startupMessages.js";
import { shouldShowDatabaseStartupScreen } from "@/lib/databaseStartupScreen.js";

const PRIMARY_ACTION_CLASS =
  "inline-flex h-7 shrink-0 items-center justify-center rounded-lg bg-primary px-2.5 text-ui-base font-medium text-primary-foreground transition-[color,background-color,border-color,transform] hover:bg-primary/85 active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring";
const OUTLINE_ACTION_CLASS =
  "inline-flex h-7 shrink-0 items-center justify-center rounded-lg border border-border bg-card px-2.5 text-ui-base font-medium text-foreground transition-[color,background-color,border-color,transform] hover:border-border-hover hover:bg-hover active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring";
const GHOST_ACTION_CLASS =
  "inline-flex h-7 shrink-0 items-center justify-center rounded-lg border border-transparent px-2.5 text-ui-base font-medium text-foreground transition-[color,background-color,border-color,transform] hover:bg-hover active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Local storage preparation screen. While preparation is silent (or a migration is still short), the caller's
 * `shell` is shown: the full-bleed app shell (specs/standalone-desktop.md, "Startup").
 * A failure always shows this actionable screen; see shouldShowDatabaseStartupScreen.
 */
export function GlobalDatabaseStartupLoading({
  state,
  onRetry,
  onCopy,
  onExit,
  shell,
}: {
  state: DatabaseStartupState | null;
  onRetry: () => void;
  onCopy: (details: string) => Promise<void>;
  onExit: () => void;
  shell?: ReactNode;
}) {
  const [now, setNow] = useState(Date.now);
  const [copyStatus, setCopyStatus] = useState<"copied" | "copyFailed" | null>(null);
  const failed = state?.phase === "failed";
  const showProgress = state?.migration !== undefined && state.migration.kind !== "none";
  const visible = shouldShowDatabaseStartupScreen(state, Math.max(now, state?.updatedAt ?? now));
  useEffect(() => {
    if (failed || (!visible && !showProgress)) return;
    const timer = setInterval(() => setNow(Date.now()), visible ? 1000 : 250);
    return () => clearInterval(timer);
  }, [failed, showProgress, visible]);
  useEffect(() => setCopyStatus(null), [state?.attemptId]);
  const elapsed = Math.max(
    0,
    (failed ? state.updatedAt : Math.max(now, state?.updatedAt ?? now)) - (state?.startedAt ?? now),
  );
  const phase = state?.phase ?? "starting";
  const labelId = startupLabelId(state, visible);
  const label = formatStartupMessage(labelId);
  const errorCode = state?.errorCode ?? "sql_failed";
  const canRetry = state ? canRetryDatabaseStartup(state) : false;
  const copy = async () => {
    try {
      await onCopy(JSON.stringify(state, null, 2));
      setCopyStatus("copied");
    } catch {
      setCopyStatus("copyFailed");
    }
  };
  if (!visible)
    return (
      <>
        {shell ?? <RootStartupLoading label={label} />}
        <span
          hidden
          data-testid="database-startup-silent"
          data-phase={phase}
          data-database-phase={state?.databasePhase}
        />
      </>
    );
  return (
    <RootStartupLoading label={label} busy={!failed}>
      <div
        className="flex w-full max-w-md flex-col items-center gap-3 px-6 text-center"
        data-testid="database-startup-status"
        data-phase={phase}
        data-database-phase={state?.databasePhase}
        data-error-code={state?.errorCode}
      >
        <h1 className="text-ui-lg font-medium" role={failed ? "alert" : undefined}>
          {label}
        </h1>
        <p className="text-ui-base text-foreground-subtle">
          {formatStartupMessage(
            failed
              ? state.failedPhase === "starting_services"
                ? "startup.global.servicesFailed"
                : `startup.global.error.${errorCode}`
              : "startup.global.help",
          )}
        </p>
        {!failed && labelId === "startup.global.waiting" ? (
          <p className="text-ui-base">
            {formatStartupMessage("startup.database.waiting_for_lock")}
          </p>
        ) : null}
        <p className="text-ui-caption text-foreground-subtle">
          {formatStartupMessage("startup.database.elapsed", {
            minutes: Math.floor(elapsed / 60_000),
            seconds: Math.floor(elapsed / 1000) % 60,
          })}
        </p>
        {!failed && elapsed >= 10 * 60_000 ? (
          <p className="text-ui-caption text-foreground-subtle">
            {formatStartupMessage("startup.database.longRunning")}
          </p>
        ) : null}
        {failed ? (
          <p className="break-all text-ui-caption text-foreground-subtle">
            {formatStartupMessage("startup.global.diagnostic")}: {state.attemptId}
          </p>
        ) : null}
        <div className="flex flex-wrap justify-center gap-2">
          {canRetry ? (
            <button
              type="button"
              data-slot="button"
              data-variant="default"
              data-testid="database-startup-retry"
              className={PRIMARY_ACTION_CLASS}
              onClick={onRetry}
            >
              {formatStartupMessage("common.retry")}
            </button>
          ) : null}
          {failed ? (
            <button
              type="button"
              data-slot="button"
              data-variant="outline"
              className={OUTLINE_ACTION_CLASS}
              onClick={() => void copy()}
            >
              {formatStartupMessage("startup.global.copy")}
            </button>
          ) : null}
          <button
            type="button"
            data-slot="button"
            data-variant="ghost"
            className={GHOST_ACTION_CLASS}
            onClick={onExit}
          >
            {formatStartupMessage("startup.global.exit")}
          </button>
        </div>
        {copyStatus ? (
          <p role="status" className="text-ui-caption">
            {formatStartupMessage(`startup.global.${copyStatus}`)}
          </p>
        ) : null}
      </div>
    </RootStartupLoading>
  );
}

/** Migration tips cover this preparation; the last library does not display storage before/Finally, avoid the crossover. */
function startupLabelId(state: DatabaseStartupState | null, visible: boolean): string {
  if (state?.phase === "failed") return "startup.global.failed";
  if (!visible) return "startup.global.silent";
  if (
    state?.phase === "starting_services" ||
    state?.phase === "ready" ||
    (state?.finalDatabase && state.databasePhase === "ready")
  )
    return "startup.global.finishing";
  const current = state?.currentMigration;
  if (state?.databasePhase === "waiting_for_lock" && current && current.kind !== "none")
    return "startup.global.waiting";
  if (
    state?.finalDatabase &&
    state.databasePhase === "committing" &&
    current &&
    current.executedCount > current.committedCount
  )
    return "startup.global.saving";
  return state?.migration?.kind === "initialize"
    ? "startup.global.initializing"
    : "startup.global.upgrading";
}
