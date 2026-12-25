// This machine's usage for the cross-environment total (specs/peer-environments.md, "Usage"): the native history of the
// agents on this Mac (Claude Code, Codex, OpenCode, Pi), read from their own files. Tokens come from what those files
// recorded; nothing is estimated from conversation text, and cost is the sum of costs the agents recorded themselves.
// The first call starts a background scan and answers "scanning"; later calls answer the last result and rescan when it is old.
import { scanOtherAgentUsage } from "@orvlet/shared/other-agent-usage-node";
import type { OtherAgentScanResult } from "@orvlet/shared/other-agent-usage";
import type { PeerUsageAnswer } from "@orvlet/shared/peer-environments";

const STALE_MS = 5 * 60_000;

export function summarizeNativeUsage(result: OtherAgentScanResult): PeerUsageAnswer {
  const readable = result.sources.some((source) => source.found);
  if (!readable) return { status: "unavailable", notice: "No Claude Code, Codex, OpenCode or Pi history was found on this Mac." };
  let tokens = 0;
  let costUsd = 0;
  for (const row of result.usage) {
    tokens += row.inputTokens + row.outputTokens;
    costUsd += row.reportedCostUsd ?? 0;
  }
  return { status: "ready", tokens, costUsd, historyKey: undefined };
}

export function createLocalUsageReader(
  options: { scan?: () => Promise<OtherAgentScanResult>; now?: () => number; home?: string } = {},
): () => Promise<PeerUsageAnswer> {
  // An explicit home (a second instance) also isolates the scan from this process's agent-home variables.
  const scan = options.scan ?? (() => scanOtherAgentUsage(options.home ? { home: options.home, env: {} } : {}));
  const now = options.now ?? Date.now;
  let last: { at: number; answer: PeerUsageAnswer } | null = null;
  let inflight: Promise<void> | null = null;
  const start = () => {
    inflight = scan()
      .then((result) => {
        last = { at: now(), answer: summarizeNativeUsage(result) };
      })
      .catch(() => {
        last = { at: now(), answer: { status: "unavailable", notice: "This Mac's agent histories could not be read." } };
      })
      .finally(() => {
        inflight = null;
      });
  };
  return async () => {
    if (!inflight && (!last || now() - last.at > STALE_MS)) start();
    if (!last) return { status: "scanning" };
    return inflight ? { ...last.answer, status: "scanning" } : last.answer;
  };
}
