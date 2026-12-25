import { resolve } from "node:path";
import { classifyRemoteAddress } from "@orvlet/services/remote-control/remoteControlNetwork";

export function parseLocalHostServiceArgs(argv: readonly string[], cwd: string) {
  let address = "127.0.0.1";
  let port = 4747;
  let lan = false;
  const workspaces: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--lan") { lan = true; continue; }
    const value = argv[++i];
    if (!value) throw new Error(`${key} needs a value.`);
    if (key === "--host") address = value;
    else if (key === "--port") port = Number(value);
    else if (key === "--workspace") workspaces.push(resolve(cwd, value));
    else if (key === "--max-runs") {
      throw new Error("--max-runs belongs to the standalone orvlet serve API. Reinstall the Local Host service without that flag.");
    } else throw new Error(`Unknown service option ${key}.`);
  }
  const kind = classifyRemoteAddress(address);
  if (kind !== "loopback" && (!(kind === "lan" || kind === "tailscale") || !lan)) {
    throw new Error("Choose an explicit LAN or Tailscale interface with --host <address> --lan. Public and wildcard addresses are refused.");
  }
  if (lan && kind === "loopback") throw new Error("--lan requires an explicit LAN or Tailscale address.");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Choose a port from 1024 to 65535.");
  return { address, port, workspaces: [...new Set(workspaces.length ? workspaces : [cwd])], lan };
}
