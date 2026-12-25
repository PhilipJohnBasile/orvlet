/**
 * The log formatting tool
 *
 * It provides a unified timetable and log prefix format for all processes ( main/host/server/renderer)to use.
 * Functional and no Node.js Exclusive API Dependent, the browser environment is safe.
 */

/**
 * Time formatting "YYYY-MM-DD HH:mm:ss.mmm"
 */
export function formatTimestamp(date: Date = new Date()): string {
  const y = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const h = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const s = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${y}-${mo}-${d} ${h}:${min}:${s}.${ms}`;
}

/**
 * Create a log prefix, a uniform format:
 * There is PID: "[YYYY-MM-DD HH:mm:ss.mmm] [pid:12345] [source]"
 * none PID: "[YYYY-MM-DD HH:mm:ss.mmm] [source]"
 *
 * Node.js The process enters process.pid, The browser does not enter.
 */
export function formatLogPrefix(source: string, pid?: number): string {
  const ts = formatTimestamp();
  const pidPart = pid != null ? ` [pid:${pid}]` : "";
  return `[${ts}]${pidPart} [${source}]`;
}
