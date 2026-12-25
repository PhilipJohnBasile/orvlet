import { execFile } from "node:child_process";

export const SCUTIL_TIMEOUT_MS = 3_000;

export interface SystemProxySnapshot {
  http?: string;
  https?: string;
  socks?: string;
  exceptions: string[];
  pacUrl?: string;
  autoDiscovery: boolean;
}

export type ScutilRunner = () => Promise<string>;

export const runScutilProxy: ScutilRunner = () =>
  new Promise((resolve, reject) => {
    execFile(
      "/usr/sbin/scutil",
      ["--proxy"],
      { timeout: SCUTIL_TIMEOUT_MS, maxBuffer: 256 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export function parseScutilProxy(output: string): SystemProxySnapshot {
  const scalars = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (/^ExceptionsList\s*:/.test(trimmed)) {
      inExceptions = true;
      continue;
    }
    if (inExceptions) {
      const item = /^\d+\s*:\s*(.+)$/.exec(trimmed);
      if (item) {
        exceptions.push(item[1]!.trim());
        continue;
      }
      if (trimmed === "}") inExceptions = false;
      continue;
    }
    const pair = /^(\w+)\s*:\s*(.*)$/.exec(trimmed);
    if (pair) scalars.set(pair[1]!, pair[2]!.trim());
  }
  const endpoint = (prefix: string, scheme: string): string | undefined => {
    if (scalars.get(`${prefix}Enable`) !== "1") return undefined;
    const host = scalars.get(`${prefix}Proxy`);
    const port = scalars.get(`${prefix}Port`);
    return host && port ? `${scheme}://${host}:${port}` : undefined;
  };
  return {
    http: endpoint("HTTP", "http"),
    https: endpoint("HTTPS", "http"),
    socks: endpoint("SOCKS", "socks5"),
    exceptions,
    pacUrl:
      scalars.get("ProxyAutoConfigEnable") === "1"
        ? scalars.get("ProxyAutoConfigURLString") || undefined
        : undefined,
    autoDiscovery: scalars.get("ProxyAutoDiscoveryEnable") === "1",
  };
}
