/**
 * ProxyJump text for SSH jump-host routes (specs/ssh-jump-host-routing.md). Browser-safe.
 * Accepts the `ssh -J` syntax: comma-separated `[user@]host[:port]` hops (IPv6 as `[addr]:port`).
 * No ProxyCommand is ever accepted or run.
 */
import type { SshJumpHostTarget } from "./remoteTarget.js";

export const MAX_SSH_JUMP_HOSTS = 8;

export interface ParsedProxyJump {
  hops: SshJumpHostTarget[];
  error?: string;
}

/** Resolves a hop name against known aliases (e.g. from ~/.ssh/config); returns undefined when unknown. */
export type SshJumpAliasResolver = (name: string) => Partial<SshJumpHostTarget> | undefined;

function parseHop(token: string, defaultUser: string, resolveAlias?: SshJumpAliasResolver): SshJumpHostTarget | string {
  let rest = token.trim();
  if (!rest) return "An empty jump host was given.";
  if (/^ssh:\/\//iu.test(rest)) rest = rest.slice("ssh://".length);
  let username: string | undefined;
  const at = rest.lastIndexOf("@");
  if (at >= 0) {
    username = rest.slice(0, at).trim();
    rest = rest.slice(at + 1);
    if (!username) return `The jump host "${token.trim()}" has an empty user name.`;
  }
  let host = rest;
  let port: number | undefined;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(rest);
  if (bracketed) {
    host = bracketed[1]!;
    port = bracketed[2] ? Number(bracketed[2]) : undefined;
  } else if ((rest.match(/:/gu) ?? []).length === 1) {
    const [name, portText] = rest.split(":");
    host = name ?? "";
    if (!/^\d+$/u.test(portText ?? "")) return `The jump host "${token.trim()}" has an invalid port.`;
    port = Number(portText);
  }
  if (!host || /\s/u.test(host)) return `The jump host "${token.trim()}" has an invalid host name.`;
  if (port !== undefined && (port < 1 || port > 65535)) return `The jump host "${token.trim()}" has an invalid port.`;
  const alias = resolveAlias?.(host);
  const resolvedUser = username ?? alias?.username ?? defaultUser;
  if (!resolvedUser.trim()) return `The jump host "${token.trim()}" needs a user name (user@host).`;
  return {
    host: alias?.host?.trim() || host,
    ...(port ?? alias?.port ? { port: port ?? alias?.port } : {}),
    username: resolvedUser.trim(),
    ...(alias?.privateKeyPath ? { privateKeyPath: alias.privateKeyPath } : {}),
  };
}

export function parseProxyJump(text: string, defaultUser: string, resolveAlias?: SshJumpAliasResolver): ParsedProxyJump {
  const trimmed = text.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return { hops: [] };
  const tokens = trimmed.split(",");
  if (tokens.length > MAX_SSH_JUMP_HOSTS) {
    return { hops: [], error: `At most ${MAX_SSH_JUMP_HOSTS} jump hosts are supported.` };
  }
  const hops: SshJumpHostTarget[] = [];
  for (const token of tokens) {
    const hop = parseHop(token, defaultUser, resolveAlias);
    if (typeof hop === "string") return { hops: [], error: hop };
    hops.push(hop);
  }
  return { hops };
}

export function formatProxyJump(hops: readonly SshJumpHostTarget[]): string {
  return hops
    .map((hop) => {
      const host = hop.host.includes(":") ? `[${hop.host}]` : hop.host;
      return `${hop.username}@${host}${hop.port && hop.port !== 22 ? `:${hop.port}` : ""}`;
    })
    .join(",");
}
