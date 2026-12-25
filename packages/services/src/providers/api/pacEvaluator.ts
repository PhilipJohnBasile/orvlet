import { createContext, runInContext } from "node:vm";

export const PAC_EVALUATION_TIMEOUT_MS = 1_000;
const MAX_PAC_RESULT_LENGTH = 2_048;

// The standard PAC helpers run inside the sandbox so no host object (and no host Function
// constructor) is ever reachable from the script. Only strings enter the context.
const PAC_HELPERS = `
var __h = { resolved: __resolvedHost, resolvedIp: __resolvedIp, my: __myIp };
function isPlainHostName(host) { return host.indexOf(".") === -1; }
function dnsDomainIs(host, domain) { return host.length >= domain.length && host.substring(host.length - domain.length) === domain; }
function localHostOrDomainIs(host, hostdom) { return host === hostdom || (host.indexOf(".") === -1 && hostdom.substring(0, host.length + 1) === host + "."); }
function dnsResolve(host) { return host === __h.resolved && __h.resolvedIp ? __h.resolvedIp : null; }
function isResolvable(host) { return dnsResolve(host) !== null; }
function myIpAddress() { return __h.my; }
function dnsDomainLevels(host) { return host.split(".").length - 1; }
function convertAddr(ip) { var p = ip.split("."); if (p.length !== 4) return null; var n = 0; for (var i = 0; i < 4; i++) { var v = Number(p[i]); if (!(v >= 0 && v <= 255)) return null; n = n * 256 + v; } return n; }
function isInNet(host, pattern, mask) { var ip = /^\\d+\\.\\d+\\.\\d+\\.\\d+$/.test(host) ? host : dnsResolve(host); if (!ip) return false; var a = convertAddr(ip), b = convertAddr(pattern), m = convertAddr(mask); if (a === null || b === null || m === null) return false; for (var bit = 0; bit < 32; bit++) { var f = Math.pow(2, bit); if (Math.floor(m / f) % 2 === 1 && Math.floor(a / f) % 2 !== Math.floor(b / f) % 2) return false; } return true; }
function shExpMatch(str, shexp) { var re = "^"; for (var i = 0; i < shexp.length; i++) { var c = shexp.charAt(i); if (c === "*") re += ".*"; else if (c === "?") re += "."; else re += c.replace(/[.+^$(){}|[\\]\\\\]/g, "\\\\$&"); } return new RegExp(re + "$").test(str); }
var __days = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
var __months = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
function __now(gmt) { var d = new Date(); return gmt === "GMT" ? { day: d.getUTCDay(), date: d.getUTCDate(), month: d.getUTCMonth(), year: d.getUTCFullYear(), h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds() } : { day: d.getDay(), date: d.getDate(), month: d.getMonth(), year: d.getFullYear(), h: d.getHours(), m: d.getMinutes(), s: d.getSeconds() }; }
function weekdayRange(a, b, c) { var gmt = arguments[arguments.length - 1] === "GMT"; var n = __now(gmt ? "GMT" : ""); var s = __days.indexOf(a), e = typeof b === "string" && b !== "GMT" ? __days.indexOf(b) : s; if (s < 0 || e < 0) return false; return s <= e ? n.day >= s && n.day <= e : n.day >= s || n.day <= e; }
function dateRange() { var args = Array.prototype.slice.call(arguments); var gmt = args[args.length - 1] === "GMT"; if (gmt) args.pop(); var n = __now(gmt ? "GMT" : ""); var vals = args.map(function (v) { return typeof v === "string" ? __months.indexOf(v) : v; }); var cur = function (v, i) { return typeof args[i] === "string" ? n.month : v > 31 ? n.year : n.date; }; if (vals.length === 1) return vals[0] === cur(vals[0], 0); if (vals.length === 2) return cur(vals[0], 0) >= vals[0] && cur(vals[0], 0) <= vals[1]; return false; }
function timeRange() { var args = Array.prototype.slice.call(arguments); var gmt = args[args.length - 1] === "GMT"; if (gmt) args.pop(); var n = __now(gmt ? "GMT" : ""); if (args.length === 1) return n.h === args[0]; if (args.length === 2) return n.h >= args[0] && n.h < args[1]; if (args.length === 4) { var t = n.h * 60 + n.m; return t >= args[0] * 60 + args[1] && t <= args[2] * 60 + args[3]; } if (args.length === 6) { var u = n.h * 3600 + n.m * 60 + n.s; return u >= args[0] * 3600 + args[1] * 60 + args[2] && u <= args[3] * 3600 + args[4] * 60 + args[5]; } return false; }
`;

export interface PacContext {
  url: string;
  host: string;
  resolvedIp?: string;
  myIp: string;
}

/** Runs `FindProxyForURL` synchronously in an isolated context with a hard time limit. */
export function evaluatePacScript(script: string, context: PacContext): string {
  // A null-prototype global keeps host Object/Function constructors unreachable via `this`.
  const sandbox = createContext(Object.create(null) as object, {
    codeGeneration: { strings: false, wasm: false },
  });
  const inputs = `var __resolvedHost=${JSON.stringify(context.host)},__resolvedIp=${JSON.stringify(context.resolvedIp ?? "")},__myIp=${JSON.stringify(context.myIp)};`;
  try {
    runInContext(inputs + PAC_HELPERS, sandbox, { timeout: PAC_EVALUATION_TIMEOUT_MS });
    runInContext(script, sandbox, { timeout: PAC_EVALUATION_TIMEOUT_MS });
    const result: unknown = runInContext(
      `typeof FindProxyForURL === "function" ? String(FindProxyForURL(${JSON.stringify(context.url)}, ${JSON.stringify(context.host)})) : "__missing__"`,
      sandbox,
      { timeout: PAC_EVALUATION_TIMEOUT_MS },
    );
    if (typeof result !== "string" || result === "__missing__") {
      throw new Error("the script does not define FindProxyForURL");
    }
    return result.slice(0, MAX_PAC_RESULT_LENGTH);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      /timed out/i.test(message)
        ? `PAC evaluation exceeded ${PAC_EVALUATION_TIMEOUT_MS} ms`
        : `PAC evaluation failed: ${message}`,
    );
  }
}

export type PacDirective =
  | { kind: "direct" }
  | { kind: "http"; proxyUrl: string }
  | { kind: "socks"; proxyUrl: string };

/** Only the first entry is used; later entries are fallbacks and following them would be a hidden retry. */
export function parsePacResult(result: string): PacDirective {
  const first = result.split(";")[0]?.trim() ?? "";
  const match = /^(DIRECT|PROXY|HTTPS?|SOCKS5?|SOCKS4)\b\s*(\S*)$/i.exec(first);
  if (!match) throw new Error(`PAC returned an unsupported result "${first.slice(0, 60)}"`);
  const type = match[1]!.toUpperCase();
  const target = match[2]!;
  if (type === "DIRECT") return { kind: "direct" };
  if (!target) throw new Error(`PAC returned ${type} without a host:port`);
  if (type === "SOCKS4") throw new Error("PAC returned SOCKS4, which is not supported");
  if (type === "SOCKS" || type === "SOCKS5") return { kind: "socks", proxyUrl: `socks5://${target}` };
  return { kind: "http", proxyUrl: `${type === "HTTPS" ? "https" : "http"}://${target}` };
}
