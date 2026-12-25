/**
 * `/doctor` report text (specs/context-and-doctor.md), shared by the desktop app and the CLI. Pure.
 */
import type { DoctorCheckStatus, DoctorReport } from "./session-doctor.js";

const STATUS_TAGS: Readonly<Record<DoctorCheckStatus, string>> = {
  ok: "[ok]  ",
  warn: "[warn]",
  fail: "[fail]",
  info: "[info]",
};

export function summarizeDoctorReport(report: DoctorReport): string {
  const failures = report.checks.filter((check) => check.status === "fail").length;
  const warnings = report.checks.filter((check) => check.status === "warn").length;
  if (failures === 0 && warnings === 0) return "Everything checked is working.";
  const parts = [
    failures > 0 ? `${failures} ${failures === 1 ? "problem" : "problems"}` : undefined,
    warnings > 0 ? `${warnings} ${warnings === 1 ? "warning" : "warnings"}` : undefined,
  ].filter(Boolean);
  return `${parts.join(" and ")} found.`;
}

/** Plain-text report for the CLI. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines = ["Orvlet doctor (local checks; nothing was uploaded)", ""];
  for (const check of report.checks) {
    lines.push(`${STATUS_TAGS[check.status]} ${check.title}: ${check.detail}`);
    if (check.fix && (check.status === "fail" || check.status === "warn" || check.status === "info")) {
      lines.push(`       Fix: ${check.fix}`);
    }
  }
  lines.push("", summarizeDoctorReport(report));
  return lines.join("\n");
}
