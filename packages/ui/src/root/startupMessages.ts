// Compact English startup message table used by the frame-1 startup entry (@orvlet/ui/startup-shell)
// so StartupShell, GlobalDatabaseStartupLoading, and StartupErrorBoundary do not pull the full
// en-US catalog into the cold-start renderer chunk (specs/standalone-desktop.md, "Startup").

const STARTUP_MESSAGES: Record<string, string> = {
  "common.retry": "Retry",
  "appError.title": "Orvlet hit an unexpected error",
  "appError.description":
    "This window could not finish loading. Reload to try again without losing your local data.",
  "appError.reload": "Reload",
  "appError.retry": "Try again",
  "appError.unknown": "Unknown error",
  "startup.global.silent": "Starting Orvlet",
  "startup.shell.starting": "Starting…",
  "startup.global.upgrading": "Upgrading local data",
  "startup.global.initializing": "Initializing local data",
  "startup.global.waiting": "Waiting for database preparation",
  "startup.global.saving": "Saving updates",
  "startup.global.finishing": "Finishing startup",
  "startup.global.servicesFailed":
    "Local data is ready, but app services failed to start. Copy the diagnostics, then exit and reopen Orvlet.",
  "startup.global.starting": "Preparing local data",
  "startup.global.preparing_host_storage": "Preparing task index",
  "startup.global.preparing_session_storage": "Preparing chat history",
  "startup.global.starting_services": "Starting Orvlet",
  "startup.global.ready": "Local data is ready",
  "startup.global.failed": "Startup preparation failed",
  "startup.global.help":
    "Orvlet will open when preparation finishes. Large histories may take longer. Please keep the app running.",
  "startup.global.diagnostic": "Diagnostic ID",
  "startup.global.copy": "Copy diagnostics",
  "startup.global.exit": "Exit",
  "startup.global.copied": "Copied",
  "startup.global.copyFailed": "Copy failed. Please note the diagnostic ID.",
  "startup.global.error.storage_full":
    "Storage is full or a capacity limit was reached. Check the drives containing your data and system temporary directories. Free space or adjust the quota, then retry.",
  "startup.global.error.permission_denied":
    "The database is not writable. Check permissions for the data and temporary directories, then retry.",
  "startup.global.error.io_error":
    "Database I/O failed. Check the disk or storage connection, then retry.",
  "startup.global.error.out_of_memory":
    "A memory allocation failed while preparing data. Close other apps to free memory, then retry.",
  "startup.global.error.corrupt":
    "The database appears damaged. Preserve your data and diagnostics and contact support. Do not delete the database.",
  "startup.global.error.checksum_mismatch":
    "The migration records do not match this app version. Preserve your data and diagnostics and contact support.",
  "startup.global.error.open_failed":
    "The database could not be opened. Check that the data directory exists and is accessible, then retry.",
  "startup.global.error.lock_timeout":
    "Waiting for the database write lock timed out. Another Orvlet or CLI process may be updating data. Retry after it finishes.",
  "startup.global.error.sql_failed":
    "Preparation did not finish. Copy the diagnostics and check the logs. Resolve the issue, then retry manually. The app will not retry automatically.",
  "startup.global.error.startup_status_timeout":
    "No startup status was received. Exit and reopen Orvlet. If it fails again, provide the diagnostics to support.",
  "startup.global.error.transport_closed":
    "The preparation process exited or disconnected. Exit and reopen Orvlet to check the migration records again.",
  "startup.global.error.unsupported_runtime":
    "The configured Agent does not support storage preparation. Restore the bundled Agent, then reopen Orvlet.",
  "startup.database.waiting_for_lock": "Waiting for another window to prepare data",
  "startup.database.elapsed": "Elapsed: {minutes} min {seconds} sec",
  "startup.database.longRunning":
    "Large histories can take longer. The app is still waiting for the database to finish.",
};

export function formatStartupMessage(
  id: string,
  values?: Record<string, string | number>,
): string {
  let message = STARTUP_MESSAGES[id] ?? id;
  if (!values) return message;
  for (const [key, value] of Object.entries(values)) {
    message = message.replaceAll(`{${key}}`, String(value));
  }
  return message;
}
