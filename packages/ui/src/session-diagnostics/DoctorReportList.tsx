// The Doctor's report rows (specs/context-and-doctor.md), shared by the `/doctor` dialog and the
// Settings → Diagnostics System Doctor card (row 2676).
import type { DoctorCheck, DoctorCheckStatus, DoctorReport } from "@orvlet/shared/session-diagnostics";
import { StatusDot, type StatusDotTone } from "@/settings/StatusDot.js";

const STATUS_TONE: Readonly<Record<DoctorCheckStatus, StatusDotTone>> = {
  ok: "green",
  warn: "amber",
  fail: "red",
  info: "subtle",
};

const STATUS_LABEL: Readonly<Record<DoctorCheckStatus, string>> = {
  ok: "OK",
  warn: "Warning",
  fail: "Problem",
  info: "Note",
};

export function DoctorCheckRow({ check }: { check: DoctorCheck }) {
  return (
    <li className="flex gap-3 border-b border-border px-3 py-2.5 last:border-b-0" data-doctor-check={check.id} data-doctor-status={check.status}>
      <span className="mt-1.5 shrink-0" aria-label={STATUS_LABEL[check.status]} title={STATUS_LABEL[check.status]}>
        <StatusDot tone={STATUS_TONE[check.status]} />
      </span>
      <div className="min-w-0 space-y-0.5">
        <p className="text-ui-base font-medium text-foreground">{check.title}</p>
        <p className="break-words text-ui-sm text-foreground-subtle">{check.detail}</p>
        {check.fix && check.status !== "ok" ? (
          <p className="break-words text-ui-sm text-foreground">Fix: {check.fix}</p>
        ) : null}
      </div>
    </li>
  );
}

export function DoctorReportList({ report }: { report: DoctorReport }) {
  return (
    <ul className="rounded-md border border-border" data-doctor-checks="">
      {report.checks.map((check) => (
        <DoctorCheckRow key={check.id} check={check} />
      ))}
    </ul>
  );
}
