// Remote Files: SSH port forwards (local, remote, SOCKS5) on the connected server
// (specs/remote-files.md, "Port forwarding").
import { useEffect, useState } from "react";
import type { IRemoteFilesService } from "@orvlet/services";
import type { PortForwardKind, PortForwardView, RemoteFilesSessionView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { formatBytes } from "./remoteFilesUi.js";

function describeForward(forward: PortForwardView): string {
  switch (forward.kind) {
    case "local":
      return `127.0.0.1:${forward.bindPort} on this Mac → ${forward.destinationHost}:${forward.destinationPort} from the server`;
    case "remote":
      return `127.0.0.1:${forward.bindPort} on the server → ${forward.destinationHost}:${forward.destinationPort} from this Mac`;
    case "dynamic":
      return `SOCKS5 proxy on 127.0.0.1:${forward.bindPort}`;
  }
}

export function RemoteFilesTunnelsPanel({ service, session }: { service: IRemoteFilesService; session: RemoteFilesSessionView | null }) {
  const [forwards, setForwards] = useState<PortForwardView[]>([]);
  const [kind, setKind] = useState<PortForwardKind>("local");
  const [bindPort, setBindPort] = useState("0");
  const [destination, setDestination] = useState("127.0.0.1:80");
  const [status, setStatus] = useState("");

  useEffect(() => {
    void service.listPortForwards().then(setForwards);
    const subscription = service.onDidChangePortForwards(setForwards);
    return () => subscription.dispose();
  }, [service]);

  if (!session || session.kind !== "sftp") {
    return <p className="text-ui-sm text-foreground-subtle">Connect to an SFTP (SSH) server to forward ports.</p>;
  }

  const start = async () => {
    setStatus("");
    const port = Number(bindPort);
    const [host, destinationPort] = (() => {
      const index = destination.lastIndexOf(":");
      return index > 0 ? [destination.slice(0, index).replace(/^\[|\]$/gu, ""), Number(destination.slice(index + 1))] : [destination, NaN];
    })();
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      setStatus("Enter a port between 0 (any free port) and 65535.");
      return;
    }
    if (kind !== "dynamic" && (!host || !Number.isInteger(destinationPort) || destinationPort < 1 || destinationPort > 65535)) {
      setStatus("Enter the destination as host:port.");
      return;
    }
    try {
      await service.startPortForward({
        sessionId: session.sessionId,
        kind,
        bindPort: port,
        ...(kind !== "dynamic" ? { destinationHost: host, destinationPort } : {}),
      });
    } catch (error) {
      setStatus(getErrorMessage(error));
    }
  };

  const mine = forwards.filter((forward) => forward.sessionId === session.sessionId);
  return (
    <div className="space-y-3">
      <p className="text-ui-sm text-foreground-subtle">
        Tunnels run over the connection to {session.name} and stop when it disconnects. Ports on this Mac listen only on 127.0.0.1.
      </p>
      <div className="flex flex-wrap items-center gap-2 text-ui-sm">
        <Select value={kind} onValueChange={(value) => setKind(value as PortForwardKind)}>
          <SelectTrigger size="sm" aria-label="Tunnel type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="local">Local (this Mac → server side)</SelectItem>
            <SelectItem value="remote">Remote (server → this Mac side)</SelectItem>
            <SelectItem value="dynamic">Dynamic (SOCKS5 proxy)</SelectItem>
          </SelectContent>
        </Select>
        <label className="flex items-center gap-1">
          {kind === "remote" ? "Server port" : "Port on this Mac"}
          <Input className="h-7 w-24" aria-label="Listening port" value={bindPort} onChange={(event) => setBindPort(event.target.value)} />
        </label>
        {kind !== "dynamic" ? (
          <label className="flex items-center gap-1">
            to
            <Input className="h-7 w-48" aria-label="Destination host and port" value={destination} onChange={(event) => setDestination(event.target.value)} />
          </label>
        ) : null}
        <Button type="button" size="sm" onClick={() => void start()} data-testid="remote-files-start-forward">
          Start tunnel
        </Button>
      </div>
      {status ? <p className="text-ui-sm text-destructive" role="alert">{status}</p> : null}
      <ul className="space-y-1" data-testid="remote-files-forwards">
        {mine.length === 0 ? <li className="text-ui-sm text-foreground-subtle">No tunnels.</li> : null}
        {mine.map((forward) => (
          <li key={forward.id} className="flex items-center gap-2 rounded border border-border px-2 py-1 text-ui-sm">
            <span className="min-w-0 flex-1 truncate">{describeForward(forward)}</span>
            <span className="shrink-0 text-foreground-subtle">
              {forward.state} · {forward.openConnections} open / {forward.totalConnections} total · ↓ {formatBytes(forward.bytesIn)} ↑ {formatBytes(forward.bytesOut)}
              {forward.error ? ` · last error: ${forward.error}` : ""}
            </span>
            <Button type="button" size="sm" variant="ghost" onClick={() => void service.stopPortForward({ forwardId: forward.id })}>
              Stop
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
