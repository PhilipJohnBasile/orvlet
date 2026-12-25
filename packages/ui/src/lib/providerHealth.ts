// Provider health and agent update checks (row 3200; specs/provider-neutral-models.md "Provider health").
// Pure rules: which providers a check may touch, how a discovery answer reads, and how versions compare.
export type ProviderHealthState = "ok" | "unauthorized" | "unreachable" | "incomplete" | "unsupported" | "failed";
export type ProviderHealthOrigin = "manual" | "interval" | "banner";
/** What the banner offers: open the provider's settings, add its key, start the local runtime, or only re-check. */
export type ProviderHealthFix = "none" | "open-settings" | "add-key" | "start-runtime";

export interface ProviderHealthTarget {
  providerId: string;
  name: string;
  /** The endpoint is on this Mac (loopback) or the provider runs on device. */
  local: boolean;
  enabled: boolean;
}

export interface ProviderHealthEntry {
  providerId: string;
  name: string;
  local: boolean;
  state: ProviderHealthState;
  reason: string;
  fix: ProviderHealthFix;
  checkedAt: number;
  origin: ProviderHealthOrigin;
  modelCount?: number;
}

export interface ConnectionLogEntry {
  at: number;
  providerId: string;
  name: string;
  origin: ProviderHealthOrigin;
  local: boolean;
  outcome: string;
}

/**
 * Manual refresh and the banner's Re-check may check any enabled provider (the user pressed it). The interval checks
 * local providers only, unless the user also opted in to cloud checks; a disabled provider is never contacted.
 */
export function shouldCheckProvider(target: ProviderHealthTarget, origin: ProviderHealthOrigin, cloudChecks: boolean): boolean {
  if (!target.enabled) return false;
  if (origin !== "interval") return true;
  return target.local || cloudChecks;
}

type DiscoveryAnswer =
  | { ok: true; models: readonly { kind?: string }[] }
  | { ok: false; error: { code: string; message: string } };

/** Reads a model-listing answer as a health state, a one-line reason and the fix the banner offers. */
export function classifyDiscovery(answer: DiscoveryAnswer, local: boolean): Pick<ProviderHealthEntry, "state" | "reason" | "fix" | "modelCount"> {
  if (answer.ok) {
    const modelCount = answer.models.length;
    return { state: "ok", reason: modelCount === 1 ? "Reachable, 1 model listed." : `Reachable, ${modelCount} models listed.`, fix: "none", modelCount };
  }
  const { code, message } = answer.error;
  const reason = message.trim() || "The provider did not answer.";
  switch (code) {
    case "unauthorized": return { state: "unauthorized", reason, fix: "add-key" };
    case "unreachable": return { state: "unreachable", reason, fix: local ? "start-runtime" : "open-settings" };
    case "provider-incomplete": return { state: "incomplete", reason, fix: "open-settings" };
    case "unsupported": return { state: "unsupported", reason, fix: "none" };
    default: return { state: "failed", reason, fix: "open-settings" };
  }
}

export function fixLabel(fix: ProviderHealthFix): string | null {
  switch (fix) {
    case "add-key": return "Add or replace the API key";
    case "open-settings": return "Open provider settings";
    case "start-runtime": return "Open provider settings";
    default: return null;
  }
}

export const PROVIDER_HEALTH_INTERVAL_CHOICES = [0, 5, 15, 30, 60] as const;

/** Numeric version parts of the first dotted version in a string ("claude 2.1.319 (Claude Code)" → [2, 1, 319]). */
export function parseVersion(text: string | undefined): number[] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/u.exec(text ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/** True only when both versions parse and the latest is strictly newer. */
export function isNewerVersion(installed: string | undefined, latest: string | undefined): boolean {
  const a = parseVersion(installed);
  const b = parseVersion(latest);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i]! > a[i]!;
  return false;
}

/**
 * Which registry entry answers an installed agent (row 3200). Most ids coincide (cursor, opencode, gemini). Claude Code and
 * Codex are listed in the ACP Registry as their ACP adapters (`claude-acp`, `codex-acp`), whose versions are the adapters', not the
 * tools': a registry version is compared only with the version of the binary the registry ships, so those two match only while the
 * agent runs through that adapter (protocol `acp`), never when Orvlet drives the CLI itself (a CLI 0.167 is not "older" than an adapter 2.6).
 */
export const REGISTRY_ID_MAP: Readonly<Record<string, { registryId: string; adapterOnly: boolean }>> = {
  "claude-code": { registryId: "claude-acp", adapterOnly: true },
  codex: { registryId: "codex-acp", adapterOnly: true },
};

export function registryVersionFor(
  agent: { id: string; protocol?: string },
  registryAgents: readonly { id: string; version?: string }[],
): string | undefined {
  const mapped = REGISTRY_ID_MAP[agent.id];
  if (mapped?.adapterOnly && agent.protocol !== "acp") return undefined;
  const id = mapped?.registryId ?? agent.id;
  return registryAgents.find((candidate) => candidate.id === id)?.version;
}
