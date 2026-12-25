import type { RequestControlsReport } from "@orvlet/shared/last-model-request";

/** One line per reported setting (also used by tests). */
export function requestSettingsLines(report: RequestControlsReport): readonly { kind: string; text: string }[] {
  const lines: { kind: string; text: string }[] = [];
  if (report.reasoningLevel) {
    const fields = report.effort.map((field) => `${field.path} = ${field.value}`).join(", ");
    lines.push({
      kind: "effort",
      text: `Reasoning level ${report.reasoningLevel}${
        report.reasoningLevelRequested
          ? ` (nearest supported to ${report.reasoningLevelRequested}, which this model does not accept)`
          : ""
      }: ${fields || "no effort field in this request"}`,
    });
  }
  if (report.toolCalling) {
    const text = report.toolCalling === "native" ? "Tool calls: native (tools sent in the request)" : report.toolCalling === "text" ? "Tool calls: text (JSON in the reply, automatic for models without native tool calling)" : "Tool calls: off (no tools sent)";
    lines.push({ kind: "tool-calling", text });
  }
  for (const item of report.applied) lines.push({ kind: "applied", text: `Sent: ${item.label} (${item.path} = ${item.value})` });
  for (const item of report.kept) {
    lines.push({ kind: "kept", text: `Kept from the model's rules: ${item.path} = ${item.value} (instead of ${item.label})` });
  }
  for (const item of report.skipped) lines.push({ kind: "skipped", text: `Skipped: ${item.label}. ${item.reason}` });
  for (const item of report.tools ?? []) lines.push({ kind: "tool", text: `Sent: ${item.tool} as a ${item.wire}` });
  for (const item of report.notSent) lines.push({ kind: "not-sent", text: `${item.label}: ${item.message}` });
  return lines;
}

/**
 * Request settings of one request (specs/model-capability-lifecycle.md, "Applied and ignored
 * settings"): what was sent, kept, skipped and not sent.
 */
export function RequestSettings({ report }: { report?: RequestControlsReport }) {
  if (!report) return null;
  const lines = requestSettingsLines(report);
  return (
    <section className="space-y-1" aria-label="Request settings" data-request-settings="">
      <h3 className="text-ui-base font-medium">Request settings</h3>
      {lines.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No speed, answer length, reasoning summary, image detail or prompt cache retention was chosen.</p>
      ) : (
        <ul className="space-y-0.5 text-ui-sm">
          {lines.map((line, index) => (
            <li
              key={`${line.kind}:${index}`}
              data-request-setting={line.kind}
              className={line.kind === "not-sent" || line.kind === "skipped" ? "break-words text-foreground-subtle" : "break-words"}
            >
              {line.text}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
