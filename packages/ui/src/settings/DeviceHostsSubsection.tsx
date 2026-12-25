// Settings → Devices (row 3165, specs/device-ssh-hosts.md): add a macOS or Linux machine over SSH, test the
// connection without installing anything, trust its host key explicitly, and remove it. No password prompt exists.
import { useCallback, useEffect, useState } from "react";
import type { DeviceHostTestLine, DeviceHostView, DeviceHostsResult } from "@orvlet/shared/device-hosts";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function DeviceHostsSubsection() {
  const platform = useOptionalPlatform();
  const command = platform?.deviceHosts?.command;
  const [hosts, setHosts] = useState<DeviceHostView[]>([]);
  const [alias, setAlias] = useState("");
  const [user, setUser] = useState("");
  const [port, setPort] = useState("");
  const [identityFile, setIdentityFile] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [lines, setLines] = useState<{ hostId: string; lines: DeviceHostTestLine[] } | null>(null);
  const [pending, setPending] = useState<{ hostId: string; keyType: string; keyBase64: string; fingerprint: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(
    async (request: Parameters<NonNullable<typeof command>>[0], hostId?: string): Promise<DeviceHostsResult | null> => {
      if (!command) return null;
      setBusy(true);
      try {
        const result = await command(request);
        if (result.hosts) setHosts(result.hosts);
        if (!result.ok) {
          setMessage(result.message);
          setPending(result.unknownKey && hostId ? { hostId, ...result.unknownKey } : null);
        } else setMessage(null);
        return result;
      } finally {
        setBusy(false);
      }
    },
    [command],
  );

  useEffect(() => {
    void run({ kind: "list" });
  }, [run]);

  if (!command) return null;
  return (
    <SettingsSubsection
      title="Devices"
      description="Use the iOS Simulators and Android emulators of another Mac or Linux machine over SSH. Orvlet never asks for a password: use a key. Test connection checks SSH, Node and the platform tools and installs nothing."
    >
      {hosts.length === 0 ? <p className="px-4 py-3 text-ui-base text-foreground-subtle">No device hosts.</p> : null}
      {hosts.map((host) => (
        <SettingsRow
          key={host.id}
          label={`${host.user ? `${host.user}@` : ""}${host.alias}${host.port === 22 ? "" : `:${host.port}`}`}
          description={host.identityFile ?? "Default SSH identity"}
          control={
            <div className="flex gap-2">
              <Button
                variant="outline"
                disabled={busy}
                data-testid={`device-host-test-${host.alias}`}
                onClick={() => void run({ kind: "test", hostId: host.id }, host.id).then((result) => setLines(result?.ok && result.lines ? { hostId: host.id, lines: result.lines } : null))}
              >
                Test connection
              </Button>
              <Button variant="outline" disabled={busy} data-testid={`device-host-remove-${host.alias}`} onClick={() => void run({ kind: "remove", hostId: host.id }).then(() => setLines(null))}>
                Remove
              </Button>
            </div>
          }
        />
      ))}
      {lines ? (
        <ul className="px-4 py-2 text-ui-sm" data-testid="device-host-test-lines">
          {lines.lines.map((line) => (
            <li key={line.name} className={line.ok ? "text-foreground" : "text-foreground-subtle"}>
              {line.ok ? "✓" : "–"} {line.name}: {line.detail}
            </li>
          ))}
        </ul>
      ) : null}
      {pending ? (
        <div className="px-4 py-2 text-ui-sm" data-testid="device-host-trust">
          <p>
            Host key {pending.keyType} {pending.fingerprint}
          </p>
          <Button variant="outline" disabled={busy} data-testid="device-host-trust-button" onClick={() => void run({ kind: "trust", hostId: pending.hostId, keyType: pending.keyType, keyBase64: pending.keyBase64 }).then(() => setPending(null))}>
            Trust this key
          </Button>
        </div>
      ) : null}
      {message ? <p role="alert" className="px-4 py-2 text-ui-sm text-destructive" data-testid="device-host-message">{message}</p> : null}
      <div className="grid gap-2 px-4 py-3 sm:grid-cols-4">
        <Input aria-label="Host or ssh alias" placeholder="Host or alias" value={alias} data-testid="device-host-alias" onChange={(event) => setAlias(event.target.value)} />
        <Input aria-label="User (optional)" placeholder="User (optional)" value={user} data-testid="device-host-user" onChange={(event) => setUser(event.target.value)} />
        <Input aria-label="Port (optional)" placeholder="Port (22)" value={port} data-testid="device-host-port" onChange={(event) => setPort(event.target.value)} />
        <Input aria-label="Identity file (optional)" placeholder="Identity file (optional)" value={identityFile} data-testid="device-host-identity" onChange={(event) => setIdentityFile(event.target.value)} />
      </div>
      <div className="px-4 pb-3">
        <Button
          disabled={busy || alias.trim() === ""}
          data-testid="device-host-add"
          onClick={() =>
            void run({ kind: "add", alias, ...(user.trim() ? { user } : {}), ...(port.trim() ? { port } : {}), ...(identityFile.trim() ? { identityFile } : {}) }).then((result) => {
              if (result?.ok) {
                setAlias("");
                setUser("");
                setPort("");
                setIdentityFile("");
              }
            })
          }
        >
          Add host
        </Button>
      </div>
    </SettingsSubsection>
  );
}
