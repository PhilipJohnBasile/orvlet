import { lookup as dnsLookup } from "node:dns/promises";
import { hostname as osHostname, networkInterfaces, platform as osPlatform } from "node:os";
import { isIP } from "node:net";
import { evaluatePacScript, parsePacResult } from "./pacEvaluator.js";
import { describeSocks5, parseSocks5Url, type Socks5Endpoint } from "./socks5Connector.js";
import { parseScutilProxy, runScutilProxy, type ScutilRunner } from "./systemProxy.js";

export const PAC_FETCH_TIMEOUT_MS = 5_000;
export const PAC_MAX_BYTES = 1024 * 1024;
const DNS_TIMEOUT_MS = 2_000;
const WPAD_FETCH_TIMEOUT_MS = 3_000;

export interface HostProxyExtras {
  followSystemProxy?: boolean;
  pacUrl?: string;
  wpad?: boolean;
  socks5Proxy?: string;
}

export type HostExtraRoute =
  | { kind: "direct" }
  | { kind: "proxy"; proxyUrl: string }
  | { kind: "socks"; endpoint: Socks5Endpoint };

export interface HostProxyRoutingDeps {
  platform?: string;
  runScutil?: ScutilRunner;
  fetchText?: (url: string, timeoutMs: number) => Promise<string>;
  resolveHost?: (host: string) => Promise<string | undefined>;
  hostname?: () => string;
  myIpAddress?: () => string;
}

export function hasHostProxyExtras(extras: HostProxyExtras): boolean {
  return Boolean(
    extras.followSystemProxy || extras.pacUrl?.trim() || extras.wpad || extras.socks5Proxy?.trim(),
  );
}

/** `scheme://host:port` only: no user name, password, path or query. */
export function describeProxyUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "(unparseable proxy URL)";
  }
}

async function defaultFetchText(url: string, timeoutMs: number): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > PAC_MAX_BYTES) {
      await reader.cancel();
      throw new Error(`script is larger than ${PAC_MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function defaultResolveHost(host: string): Promise<string | undefined> {
  const timeout = new Promise<undefined>((resolve) => {
    setTimeout(() => resolve(undefined), DNS_TIMEOUT_MS).unref();
  });
  const lookup = dnsLookup(host, { family: 4 }).then((r) => r.address, () => undefined);
  return Promise.race([lookup, timeout]);
}

function defaultMyIp(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return "127.0.0.1";
}

function pacRequestUrl(url: URL): string {
  return url.protocol === "https:" ? `${url.origin}/` : `${url.origin}${url.pathname}`;
}

function matchesException(url: URL, exceptions: readonly string[]): boolean {
  const host = url.hostname.toLowerCase();
  return exceptions.some((raw) => {
    const rule = raw.trim().toLowerCase();
    if (!rule) return false;
    if (rule.startsWith("*.")) return host === rule.slice(2) || host.endsWith(rule.slice(1));
    return host === rule;
  });
}

export function createHostProxyRouter(extras: HostProxyExtras, deps: HostProxyRoutingDeps = {}) {
  const platform = deps.platform ?? osPlatform();
  const runScutil = deps.runScutil ?? runScutilProxy;
  const fetchText = deps.fetchText ?? defaultFetchText;
  const resolveHost = deps.resolveHost ?? defaultResolveHost;
  const scripts = new Map<string, Promise<string>>();
  let snapshot: Promise<ReturnType<typeof parseScutilProxy>> | undefined;

  const cachedScript = (key: string, load: () => Promise<string>): Promise<string> => {
    let promise = scripts.get(key);
    if (!promise) {
      promise = load();
      scripts.set(key, promise);
      promise.catch(() => scripts.delete(key));
    }
    return promise;
  };

  const runPac = async (script: string, url: URL): Promise<HostExtraRoute> => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const needsDns = /dnsResolve|isResolvable|isInNet/.test(script);
    const resolvedIp = !needsDns ? undefined : isIP(host) === 4 ? host : await resolveHost(host);
    const result = evaluatePacScript(script, {
      url: pacRequestUrl(url),
      host,
      resolvedIp,
      myIp: (deps.myIpAddress ?? defaultMyIp)(),
    });
    const directive = parsePacResult(result);
    if (directive.kind === "direct") return { kind: "direct" };
    if (directive.kind === "socks") {
      return { kind: "socks", endpoint: parseSocks5Url(directive.proxyUrl) };
    }
    return { kind: "proxy", proxyUrl: directive.proxyUrl };
  };

  const viaPacUrl = async (pacUrl: string, url: URL): Promise<HostExtraRoute> => {
    const label = describeProxyUrl(pacUrl);
    try {
      if (!/^https?:\/\//i.test(pacUrl)) throw new Error("the PAC URL must be http:// or https://");
      const script = await cachedScript(pacUrl, () => fetchText(pacUrl, PAC_FETCH_TIMEOUT_MS));
      return await runPac(script, url);
    } catch (error) {
      throw new Error(`PAC script ${label} failed: ${(error as Error).message}`);
    }
  };

  let wpadFound: Promise<{ script: string; source: string }> | undefined;
  const discoverWpad = async (): Promise<{ script: string; source: string }> => {
    const labels = (deps.hostname ?? osHostname)().toLowerCase().split(".").filter(Boolean);
    const candidates: string[] = [];
    for (let index = 1; index <= labels.length - 2; index += 1) {
      candidates.push(`http://wpad.${labels.slice(index).join(".")}/wpad.dat`);
    }
    if (candidates.length === 0) {
      throw new Error("WPAD discovery failed: this computer's host name has no domain suffix");
    }
    for (const source of candidates) {
      try {
        return { script: await fetchText(source, WPAD_FETCH_TIMEOUT_MS), source };
      } catch {
        // Not every candidate exists; the failure of all of them is reported below.
      }
    }
    throw new Error(
      `WPAD discovery failed: no answer from ${candidates.map(describeProxyUrl).join(", ")}`,
    );
  };

  const viaWpad = async (url: URL): Promise<HostExtraRoute> => {
    wpadFound ??= discoverWpad();
    const pending = wpadFound;
    pending.catch(() => {
      if (wpadFound === pending) wpadFound = undefined;
    });
    const found = await pending;
    try {
      return await runPac(found.script, url);
    } catch (error) {
      throw new Error(`WPAD script ${describeProxyUrl(found.source)} failed: ${(error as Error).message}`);
    }
  };

  const viaSystem = async (url: URL): Promise<HostExtraRoute> => {
    if (platform !== "darwin") {
      throw new Error("Following the system proxy is only supported on macOS");
    }
    snapshot ??= runScutil().then(parseScutilProxy);
    let current;
    try {
      current = await snapshot;
    } catch (error) {
      snapshot = undefined;
      throw new Error(`Reading the macOS system proxy (scutil --proxy) failed: ${(error as Error).message}`);
    }
    if (matchesException(url, current.exceptions)) return { kind: "direct" };
    if (current.pacUrl) return viaPacUrl(current.pacUrl, url);
    if (current.autoDiscovery && extras.wpad) return viaWpad(url);
    const chosen = url.protocol === "https:" ? (current.https ?? current.socks) : (current.http ?? current.socks);
    if (!chosen) return { kind: "direct" };
    return chosen.startsWith("socks5:")
      ? { kind: "socks", endpoint: parseSocks5Url(chosen) }
      : { kind: "proxy", proxyUrl: chosen };
  };

  return {
    async resolve(url: URL): Promise<HostExtraRoute> {
      if (extras.socks5Proxy?.trim()) {
        try {
          return { kind: "socks", endpoint: parseSocks5Url(extras.socks5Proxy.trim()) };
        } catch (error) {
          throw new Error(`SOCKS5 proxy setting is invalid: ${(error as Error).message}`);
        }
      }
      if (extras.pacUrl?.trim()) return viaPacUrl(extras.pacUrl.trim(), url);
      if (extras.wpad) return viaWpad(url);
      if (extras.followSystemProxy) return viaSystem(url);
      return { kind: "direct" };
    },
  };
}

export function describeExtraRoute(route: HostExtraRoute): string {
  if (route.kind === "socks") return describeSocks5(route.endpoint);
  if (route.kind === "proxy") return describeProxyUrl(route.proxyUrl);
  return "direct";
}

export function hostProxyExtrasFromSettings(settings: {
  httpProxyFollowSystem?: boolean;
  httpProxyPacUrl?: string;
  httpProxyWpad?: boolean;
  httpProxySocks5?: string;
}): HostProxyExtras {
  return {
    followSystemProxy: settings.httpProxyFollowSystem === true,
    pacUrl: settings.httpProxyPacUrl,
    wpad: settings.httpProxyWpad === true,
    socks5Proxy: settings.httpProxySocks5,
  };
}
