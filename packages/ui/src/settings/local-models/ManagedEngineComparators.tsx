import type { ManagedEngineComparator } from "@orvlet/shared/managed-engine-installs";

/** A discovery projection from Main; no accepted install state or mutation actions live here. */
export function ManagedEngineComparators({ entries }: { entries: readonly ManagedEngineComparator[] }) {
  if (!entries.length) return null;
  return (
    <details data-testid="managed-engine-comparators" className="border-t border-border pt-3">
      <summary className="cursor-pointer text-ui-base font-medium text-foreground">Other reviewed inference engines</summary>
      <p className="mt-2 text-ui-sm text-foreground-subtle">
        These engines have upstream implementations. Their managed recipes still need implementation or review in Orvlet.
        The platform and capability descriptions below describe upstream support; lifecycle and model inference are unqualified here.
      </p>
      {entries.map((entry) => (
        <div key={entry.id} data-testid={`managed-comparator-${entry.id}`} className="space-y-1 border-t border-border py-3">
          <p className="text-ui-base font-medium text-foreground">{entry.name} · {entry.managedState === "recipe-pending" ? "Managed recipe pending" : "Distribution review pending"}</p>
          <p className="text-ui-sm text-foreground-subtle">Upstream platforms: {entry.upstreamPlatforms}</p>
          <p className="text-ui-sm text-foreground-subtle">Upstream capabilities: {entry.upstreamCapabilities}</p>
          <p className="text-ui-sm text-foreground-subtle">License: {entry.license}. Dependencies and model weights have separate terms.</p>
          <p className="text-ui-sm text-foreground-subtle">{entry.reason}</p>
          <p className="break-all text-ui-sm text-foreground-subtle">Official source: {entry.sourceUrl}</p>
          <p className="break-all text-ui-sm text-foreground-subtle">License source: {entry.licenseUrl}</p>
        </div>
      ))}
    </details>
  );
}
