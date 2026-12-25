import type { OrvletAgentKeySummary } from "@orvlet/shared/orvlet-engine-agent-keys";
import { Button } from "@/components/ui/button.js";

export function AgentLauncherEngineKeys({
  keys,
  busy,
  onCopy,
  onRevoke,
}: {
  keys: readonly OrvletAgentKeySummary[];
  busy: boolean;
  onCopy: (id: string) => void;
  onRevoke: (id: string) => void;
}) {
  if (keys.length === 0) return null;
  return (
    <section className="space-y-2 rounded-lg border border-border p-3" aria-label="Orvlet Engine agent keys" data-testid="agent-launcher-engine-keys">
      <h3 className="text-ui-sm font-medium text-foreground">Orvlet Engine agent keys</h3>
      <ul className="space-y-2">
        {keys.map((key) => (
          <li key={key.id} className="flex flex-wrap items-center justify-between gap-2 text-ui-sm" data-testid={`agent-launcher-engine-key-${key.targetId}`}>
            <span className="text-foreground-subtle">{key.label} · {new Date(key.createdAt).toLocaleString()}</span>
            <span className="flex gap-1">
              <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => onCopy(key.id)}>Copy key</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onRevoke(key.id)}>Revoke</Button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
