// `/context` and `/doctor` in the CLI (specs/context-and-doctor.md). Both run locally and never
// send a prompt to the model.
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import {
  buildContextReport,
  formatContextReport,
  formatDoctorReport,
} from "@orvlet/shared/session-diagnostics";
import { formatLastModelRequestJson } from "@orvlet/shared/last-model-request";
import { formatProviderRateLimitLines } from "@orvlet/shared/provider-rate-limits";
import { describePromptCacheWarmResult } from "@orvlet/shared/provider-cache-controls";
import type { CommandCenterDeps } from "../types.js";

export async function handleContextCommand(
  args: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (args.trim()) return { mode: deps.getMode?.(), response: "Usage: /context" };
  const app = await deps.getApp();
  if (!app.readContextReportInput) {
    return {
      mode: deps.getMode?.(),
      response: "Context usage is not available in this client.",
      exitCode: 1,
    };
  }
  const input = await app.readContextReportInput();
  const report = input.usedTokens > 0 ? buildContextReport(input) : undefined;
  if (!report) {
    return {
      mode: deps.getMode?.(),
      response:
        "No model request has been made in this session yet, so there is no context usage to show.",
    };
  }
  const model = app.getModel?.();
  return {
    mode: deps.getMode?.(),
    response: formatContextReport(report, model ? { model } : {}),
  };
}

export async function handleDoctorCommand(
  args: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (args.trim()) return { mode: deps.getMode?.(), response: "Usage: /doctor" };
  const app = await deps.getApp();
  if (!app.runDoctorChecks) {
    return { mode: deps.getMode?.(), response: "Doctor checks are not available in this client." };
  }
  return { mode: deps.getMode?.(), response: formatDoctorReport(await app.runDoctorChecks()) };
}

/** `/request` (specs/request-inspector.md): the redacted last model request, read from memory. */
export async function handleRequestCommand(
  args: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (args.trim()) return { mode: deps.getMode?.(), response: "Usage: /request" };
  const app = await deps.getApp();
  if (!app.readLastModelRequest) {
    return {
      mode: deps.getMode?.(),
      response: "The request inspector is not available in this client.",
    };
  }
  const record = await app.readLastModelRequest();
  if (!record) {
    return { mode: deps.getMode?.(), response: "No model request since this session started." };
  }
  return {
    mode: deps.getMode?.(),
    response: [
      `Last model request (${record.purpose}) to ${record.providerId}${record.modelId ? ` / ${record.modelId}` : ""} at ${record.capturedAt}. Credentials are removed; the request is kept in memory only.`,
      formatLastModelRequestJson(record),
    ].join("\n"),
  };
}

/**
 * `/warm-cache` (specs/provider-cache-controls.md): prefills this task's last agent prompt into its
 * own Orvlet Engine partition without generating. Other providers are refused; nothing is retried.
 */
export async function handleWarmCacheCommand(
  args: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (args.trim()) return { mode: deps.getMode?.(), response: "Usage: /warm-cache" };
  const app = await deps.getApp();
  if (!app.warmPromptCache) {
    return { mode: deps.getMode?.(), response: "Cache warming is not available in this client." };
  }
  const result = await app.warmPromptCache();
  if (result.outcome !== "warmed") {
    return { mode: deps.getMode?.(), response: result.message, ...(result.outcome === "failed" ? { exitCode: 1 } : {}) };
  }
  return { mode: deps.getMode?.(), response: describePromptCacheWarmResult(result) };
}

/** `/limits` (specs/rate-limits-and-reset.md): provider rate-limit headers, read from memory. */
export async function handleLimitsCommand(
  args: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (args.trim()) return { mode: deps.getMode?.(), response: "Usage: /limits" };
  const app = await deps.getApp();
  if (!app.readProviderRateLimits) {
    return { mode: deps.getMode?.(), response: "Provider rate limits are not available in this client." };
  }
  const providers = await app.readProviderRateLimits();
  if (providers.length === 0) {
    return {
      mode: deps.getMode?.(),
      response: "No provider has reported rate limits since this session started.",
    };
  }
  const nowMs = Date.now();
  return {
    mode: deps.getMode?.(),
    response: [
      "Provider rate limits, as reported in the headers of each provider's last response (never estimated):",
      ...providers.flatMap((snapshot) =>
        formatProviderRateLimitLines(snapshot, { nowMs }).map((line, index) => (index === 0 ? line : `  ${line}`)),
      ),
    ].join("\n"),
  };
}
