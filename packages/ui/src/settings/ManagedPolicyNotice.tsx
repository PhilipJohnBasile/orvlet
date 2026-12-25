// Row 3172: every locked setting names who manages it. Settings shows one notice when an
// administrator policy is installed, listing every locked key and the exact policy file the Local
// Host read, so a control that is already locked elsewhere still says why it cannot change.
import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { useServices } from "@/hooks/useServices.js";

export interface ManagedPolicySummary {
  keys: string[];
  /** The policy file the effective Local Host read, when it can name one. */
  source?: string;
}

/** Sorted locked keys and the policy source; null when nothing is locked. */
export function summarizeManagedPolicy(
  managed: Partial<Record<string, unknown>> | null | undefined,
  source?: string | null,
): ManagedPolicySummary | null {
  const keys = Object.keys(managed ?? {})
    .filter((key) => (managed as Record<string, unknown>)[key] !== undefined)
    .sort();
  if (keys.length === 0) return null;
  return { keys, ...(source?.trim() ? { source: source.trim() } : {}) };
}

export function ManagedPolicyNotice() {
  const { settingService } = useServices();
  const [summary, setSummary] = useState<ManagedPolicySummary | null>(null);
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      settingService.getManagedSettings().catch(() => ({})),
      Promise.resolve().then(() => settingService.getManagedPolicyFilePath()),
    ]).then(([managed, source]) => {
      if (!cancelled) setSummary(summarizeManagedPolicy(managed, source));
    });
    return () => {
      cancelled = true;
    };
  }, [settingService]);
  if (!summary) return null;
  const label = summary.keys.length === 1 ? "setting is" : "settings are";
  return (
    <div
      data-testid="managed-policy-notice"
      className="flex items-start gap-2 rounded-lg border border-border bg-surface-subtle px-3 py-2 text-ui-sm text-foreground-subtle"
    >
      <ShieldCheck className="mt-0.5 size-4 shrink-0" />
      <p className="min-w-0">
        {summary.keys.length} {label} managed by your administrator
        {summary.source ? ` (${summary.source})` : ""}: {summary.keys.join(", ")}. These controls cannot
        change here.
      </p>
    </div>
  );
}
