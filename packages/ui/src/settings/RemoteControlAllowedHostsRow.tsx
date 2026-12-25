import { useEffect, useState } from "react";
import { remoteControlAllowedHostSchema } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/** Other names this Mac answers to (row 3024): a DNS name, an SSH forward or a relay in front of the listener. */
export function RemoteControlAllowedHostsRow({ hosts, busy, onSave }: { hosts: readonly string[]; busy: boolean; onSave(hosts: string[]): void }) {
  const [draft, setDraft] = useState(hosts.join(", "));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(hosts.join(", ")), [hosts]);
  const save = () => {
    const parsed = draft.split(",").map((part) => part.trim()).filter(Boolean).map((part) => remoteControlAllowedHostSchema.safeParse(part));
    const bad = parsed.find((entry) => !entry.success);
    if (bad || parsed.length > 8) {
      setError("Use up to 8 host names or addresses, each optionally with :port, separated by commas.");
      return;
    }
    setError(null);
    onSave(parsed.flatMap((entry) => (entry.success ? [entry.data] : [])));
  };
  return (
    <SettingsRow
      label="Other names this Mac answers to"
      description={
        <>
          Exact Host values a route may use: a DNS name, an SSH forward such as 127.0.0.1:9443, or a relay. The pinned certificate still
          authenticates this Mac. {error ? <span role="alert" className="text-destructive">{error}</span> : null}
        </>
      }
      control={
        <span className="flex items-center gap-2">
          <Input
            aria-label="Other names this Mac answers to"
            placeholder="mac.example.com:8443, 127.0.0.1:9443"
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            data-testid="settings-remote-control-allowed-hosts"
          />
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={save} data-testid="settings-remote-control-allowed-hosts-save">
            Save
          </Button>
        </span>
      }
    />
  );
}
