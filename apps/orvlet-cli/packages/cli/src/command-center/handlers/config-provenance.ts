import { configProvenanceReportSchema, parseConfigProvenanceArgs } from "@orvlet/contracts";
import type { CommandCenterDeps } from "../types.js";

export async function handleConfigProvenanceCommand(args: string, deps: CommandCenterDeps) {
  const options = parseConfigProvenanceArgs(args);
  if (options.error) return { response: options.error, exitCode: 1 as const };
  const app = await deps.getApp();
  const result = configProvenanceReportSchema.safeParse(await app.readConfigProvenance?.());
  if (!result.success)
    return {
      response: "Configuration provenance is unavailable in this client.",
      exitCode: 1 as const,
    };
  const report = {
    ...result.data,
    entries: result.data.entries.filter(
      (entry) => !options.prefix || entry.key.startsWith(options.prefix),
    ),
  };
  if (options.json) return { response: JSON.stringify(report, null, 2) };
  const lines = [
    "Configuration provenance — startup runtime-config snapshot",
    "Provider settings, TUI preferences and later session choices have separate owners.",
    "Sensitive and custom values are redacted by default.",
    ...report.entries.map(
      (entry) =>
        `${entry.key} = ${entry.value} [${entry.state}; ${entry.operation}]\n  ${entry.sources.map((source) => `${source.label}${source.path ? ` (${source.path})` : ""}`).join(" + ")}${entry.resetBy ? `; lower value reset by ${entry.resetBy.label}${entry.resetBy.path ? ` (${entry.resetBy.path})` : ""}` : ""}`,
    ),
    ...(report.entries.length === 0 ? ["No matching configuration keys."] : []),
    ...report.files.map((file) => `File ${file.scope} ${file.status}: ${file.path}`),
    ...report.diagnostics.map(
      (item) => `${item.code}: ${item.summary}${item.path ? ` (${item.path})` : ""}`,
    ),
    ...(report.truncated
      ? ["Report truncated by safety limits; omitted keys or sources are not proven absent."]
      : []),
  ];
  return { response: lines.join("\n") };
}
