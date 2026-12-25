// Applied and ignored request settings of one physical request
// (specs/model-capability-lifecycle.md, "Applied and ignored settings"). The request options layer
// builds the report from the body it actually forwards and runs the rest of the transport inside
// it, so the last-model-request capture (the innermost layer) can attach it to its record.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  describeProviderRequestOptionValue,
  PROVIDER_REQUEST_OPTION_LABELS,
  type ProviderRequestOptionFieldOutcome,
  type ProviderRequestOptionMapping,
} from "@orvlet/provider";
import type { RequestControlsReport } from "@orvlet/shared/last-model-request";

const reportScope = new AsyncLocalStorage<RequestControlsReport>();

/** Runs the downstream transport of one request with its report available to inner layers. */
export function runWithRequestControlsReport<T>(report: RequestControlsReport, run: () => T): T {
  return reportScope.run(report, run);
}

/** The report of the request being sent, when the request options layer built one. */
export function currentRequestControlsReport(): RequestControlsReport | undefined {
  return reportScope.getStore();
}

/** Body fields that carry the reasoning effort, by API format. */
const EFFORT_PATHS: readonly (readonly string[])[] = [
  ["reasoning", "effort"],
  ["reasoning_effort"],
  ["reasoning", "summary"],
  ["thinking", "type"],
  ["thinking", "budget_tokens"],
  ["output_config", "effort"],
  ["chat_template_kwargs", "enable_thinking"],
];

// Bounds of the shared record schema (`requestControlsReportSchema`): a longer string would make the
// Host refuse the whole record, so every string is cut to its field's bound here.
const MAX_VALUE_CHARS = 200;
const MAX_MESSAGE_CHARS = 500;

function bounded(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readPath(value: unknown, path: readonly string[]): unknown {
  let cursor = value;
  for (const key of path) cursor = isRecord(cursor) ? cursor[key] : undefined;
  return cursor;
}

function display(value: unknown): string {
  return bounded(typeof value === "string" ? value : JSON.stringify(value) ?? String(value), MAX_VALUE_CHARS);
}

function title(option: keyof typeof PROVIDER_REQUEST_OPTION_LABELS): string {
  const label = PROVIDER_REQUEST_OPTION_LABELS[option];
  return `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
}

/**
 * Builds the report of one request: the effort fields of the body before the request options were
 * written (the model's option map wrote them), each option's outcome, and the options not sent.
 * Only an option's first field is reported (the Responses answer length also writes the default
 * output format, which is not a setting of its own).
 */
export function buildRequestControlsReport(input: {
  readonly reasoningLevel?: string;
  readonly requestedReasoningLevel?: string;
  readonly toolCallingMode?: string;
  readonly bodyBeforeOptions?: Record<string, unknown>;
  readonly mapping: ProviderRequestOptionMapping;
  readonly outcomes: readonly ProviderRequestOptionFieldOutcome[];
  /** Declared tool forms this provider cannot carry (`ModelToolWirePlan.notes`). */
  readonly toolWireNotes?: readonly string[];
}): RequestControlsReport {
  const effort: { path: string; value: string }[] = [];
  if (input.bodyBeforeOptions) {
    for (const path of EFFORT_PATHS) {
      const value = readPath(input.bodyBeforeOptions, path);
      if (value !== undefined && value !== null) effort.push({ path: path.join("."), value: display(value) });
    }
  }
  const report: RequestControlsReport = {
    ...(input.reasoningLevel ? { reasoningLevel: display(input.reasoningLevel) } : {}),
    ...(input.requestedReasoningLevel && input.requestedReasoningLevel !== input.reasoningLevel
      ? { reasoningLevelRequested: display(input.requestedReasoningLevel) }
      : {}),
    ...(input.toolCallingMode ? { toolCalling: display(input.toolCallingMode) } : {}),
    effort,
    applied: [],
    kept: [],
    skipped: [],
    notSent: input.mapping.ignored.map((item) => ({
      option: item.option,
      label: title(item.option),
      // A model id is named in the note and may be long (a file path).
      message: bounded(item.message, MAX_MESSAGE_CHARS),
    })),
  };
  const reported = new Set<string>();
  for (const outcome of input.outcomes) {
    const { field } = outcome;
    if (reported.has(field.option)) continue;
    reported.add(field.option);
    const label = display(describeProviderRequestOptionValue(field.option, field.value));
    const path = display(
      field.target === "anthropic-cache-marks"
        ? `each cache_control mark's ${field.path.join(".")}`
        : field.target
          ? `each image part's ${field.path.join(".")}`
          : field.path.join("."),
    );
    if (outcome.outcome === "applied") {
      report.applied.push({ option: field.option, label, path, value: display(field.value) });
    } else if (outcome.outcome === "kept") {
      report.kept.push({ option: field.option, label, path, value: display(outcome.keptValue) });
    } else {
      report.skipped.push({
        option: field.option,
        label,
        reason:
          field.target === "anthropic-cache-marks"
            ? "The request has no cache breakpoint."
            : field.target !== undefined
            ? "The request has no image input."
            : field.onlyWhenPresent
              ? `The request carries no ${field.onlyWhenPresent.join(".")} (no reasoning level).`
              : "The condition for this setting was not met.",
      });
    }
  }
  const tools = wireTools(input.bodyBeforeOptions);
  if (tools.length > 0) report.tools = tools;
  for (const message of input.toolWireNotes ?? []) {
    report.notSent.push({ option: "tools", label: "Tools", message: bounded(message, MAX_MESSAGE_CHARS) });
  }
  return report;
}

/** Tools of a Responses body that are not JSON function tools, named by the Orvlet tool they carry. */
function wireTools(body: Record<string, unknown> | undefined): { tool: string; wire: string }[] {
  const tools = body?.tools;
  if (!Array.isArray(tools)) return [];
  const result: { tool: string; wire: string }[] = [];
  for (const tool of tools) {
    if (!isRecord(tool) || result.length >= 16) continue;
    if (tool.type === "apply_patch") result.push({ tool: "ApplyPatch", wire: "native apply_patch tool" });
    else if (tool.type === "shell") result.push({ tool: "Bash", wire: "native shell tool" });
    else if (tool.type === "custom" && typeof tool.name === "string") {
      const format = isRecord(tool.format) ? tool.format : undefined;
      const grammar = format?.type === "grammar" && typeof format.syntax === "string" ? `${format.syntax} grammar` : "plain text";
      result.push({ tool: display(tool.name), wire: `custom tool (${grammar})` });
    }
  }
  return result;
}
