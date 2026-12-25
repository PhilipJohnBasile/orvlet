// The insights report view (specs/task-history-insights.md): every section the report records, and
// the model-written section once the user pressed Generate, labelled as such.
import type { ReactNode } from "react";
import type { InsightsGenerated, InsightsReport } from "@orvlet/services";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function Table({ headers, rows, label }: { headers: string[]; rows: Array<Array<string | number>>; label: string }) {
  if (rows.length === 0) return <p className="text-ui-sm text-foreground-subtle">Nothing recorded.</p>;
  return (
    <table className="w-full text-left text-ui-sm" aria-label={label}>
      <thead>
        <tr>
          {headers.map((header) => (
            <th key={header} className="border-b border-border py-1 pr-2 font-medium text-foreground-subtle">
              {header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>
            {row.map((cell, cellIndex) => (
              <td key={cellIndex} className="border-b border-border py-1 pr-2 text-foreground">
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Bars({ labels, values, label }: { labels: string[]; values: number[]; label: string }) {
  const max = Math.max(1, ...values);
  return (
    <div className="flex h-24 items-end gap-1" role="img" aria-label={label}>
      {values.map((value, index) => (
        <div key={index} className="flex h-full flex-1 flex-col items-center justify-end" title={`${labels[index] ?? index}: ${value}`}>
          <span className="block w-full rounded-t bg-primary" style={{ height: `${Math.round((value / max) * 100)}%` }} />
          <span className="text-ui-xs text-foreground-subtlest">{labels[index]}</span>
        </div>
      ))}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h4 className="text-ui-sm font-semibold text-foreground">{title}</h4>
      {children}
    </section>
  );
}

export function InsightsReportView({ report, generated }: { report: InsightsReport; generated: InsightsGenerated | null }) {
  const span = report.window
    ? `${new Date(report.window.from).toLocaleDateString()} – ${new Date(report.window.to).toLocaleDateString()}`
    : "no tasks";
  return (
    <div className="space-y-4" data-testid="insights-report">
      <p className="text-ui-sm text-foreground-subtle" data-testid="insights-summary">
        {report.tasksAnalysed} tasks, {span}. Left out: {report.excluded.temporary} temporary chats and {report.excluded.sensitive} tasks
        that are hidden from memory or touch a topic you excluded. Built on this Mac; nothing was uploaded.
      </p>
      <Section title="Projects and time">
        <Table label="Projects" headers={["Project", "Tasks", "Active minutes"]} rows={report.projects.map((item) => [item.project, item.tasks, item.activeMinutes])} />
      </Section>
      <Section title="Tools">
        <Table label="Tools" headers={["Tool", "Calls", "Failures"]} rows={report.tools.map((item) => [item.tool, item.calls, item.failures])} />
      </Section>
      <Section title="Commands">
        <Table label="Commands" headers={["Command", "Runs", "Failures"]} rows={report.commands.map((item) => [item.command, item.runs, item.failures])} />
      </Section>
      <Section title="Frequent failures">
        <Table label="Frequent failures" headers={["Where", "Count", "Example"]} rows={report.frequentFailures.map((item) => [item.tool, item.count, item.example])} />
      </Section>
      <Section title="Approval friction">
        <p className="text-ui-sm text-foreground">{report.approvalFriction.denied} tool calls were declined.</p>
        <Table label="Declined calls" headers={["Tool", "Declined"]} rows={report.approvalFriction.byTool.map((item) => [item.tool, item.denied])} />
      </Section>
      <Section title="Most active days">
        <Bars label="Tasks per weekday" labels={DAY_NAMES} values={report.activeDays} />
      </Section>
      <Section title="Most active hours">
        <Bars label="Active hours per hour of the day" labels={Array.from({ length: 24 }, (_, hour) => (hour % 3 === 0 ? String(hour) : ""))} values={report.activeHours} />
      </Section>
      {generated ? (
        <Section title="Observations (written by your model)">
          <p className="text-ui-xs text-foreground-subtle" data-testid="insights-model-note">
            Written by {generated.model} from the numbers above.
            {generated.droppedClaims > 0
              ? ` ${generated.droppedClaims} ${generated.droppedClaims === 1 ? "claim was" : "claims were"} left out because ${generated.droppedClaims === 1 ? "it contradicted" : "they contradicted"} the recorded facts.`
              : ""}
          </p>
          <ul className="list-disc space-y-1 pl-5 text-ui-sm text-foreground" data-testid="insights-observations">
            {generated.observations.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
          {generated.suggestions.length > 0 ? (
            <ul className="space-y-1 pl-1 text-ui-sm text-foreground" aria-label="Suggested changes">
              {generated.suggestions.map((item, index) => (
                <li key={index}>
                  <strong>{item.kind === "skill" ? "Skill" : "Instruction"}:</strong> {item.text}
                </li>
              ))}
            </ul>
          ) : null}
        </Section>
      ) : null}
    </div>
  );
}
