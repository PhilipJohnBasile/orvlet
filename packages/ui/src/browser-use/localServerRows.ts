// The rows of the browser pane's "Local servers" menu (specs/browser-local-servers.md, row 3057).
// Script preview URLs are listed even when port discovery is off; discovered ports are listed only
// when it is on. Pure so the menu and its tests share one rule; labels stay caller-owned for i18n.
import type { EnvironmentRunSnapshot } from "@orvlet/shared";

export interface LocalServerRow {
  key: string;
  label: string;
  url: string;
  kind: "script" | "port";
}

/** The part of `TerminalService.listLocalServers()` this builder needs. */
export interface DiscoveredLocalServers {
  enabled: boolean;
  servers: readonly {
    url: string;
    pid: number;
    port: number;
    process: string;
  }[];
}

export function buildLocalServerRows(input: {
  runs: readonly EnvironmentRunSnapshot[];
  discovered: DiscoveredLocalServers;
  scriptLabel: (name: string) => string;
  portLabel: (port: number, process: string) => string;
}): { enabled: boolean; rows: LocalServerRow[] } {
  const rows: LocalServerRow[] = [];
  const seen = new Set<string>();
  // Script preview URLs appear even when port discovery is off.
  for (const run of input.runs) {
    if (run.kind !== "server" || run.status !== "running" || !run.url) continue;
    seen.add(run.url);
    rows.push({
      key: `script:${run.runId}`,
      label: input.scriptLabel(run.name),
      url: run.url,
      kind: "script",
    });
  }
  for (const server of input.discovered.servers) {
    if (seen.has(server.url) || seen.has(`${server.url}/`)) continue;
    rows.push({
      key: `port:${server.pid}:${server.port}`,
      label: input.portLabel(server.port, server.process),
      url: server.url,
      kind: "port",
    });
  }
  return { enabled: input.discovered.enabled, rows };
}
