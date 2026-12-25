// Saved remote environments for the connection dialog (specs/remote-environments-dialog.md, row
// 2568). One list over the SSH hosts of ~/.ssh/config (a ProxyJump host is a tunnel environment),
// the WSL distributions the platform reports, and the remote workspaces this window opened before.
// The connection state comes from the window's live remote sessions and the stored last result;
// nothing here probes the network. Pure: callers supply the lists and the active environment keys.
import {
  buildRemoteEnvironmentKey,
  parseProxyJump,
  type RemoteTarget,
  type RemoteWorkspaceSessionEntry,
  type SSHConfigAliasOption,
  type WSLDistro,
} from "@orvlet/shared";

export type RemoteEnvironmentKind = "ssh" | "wsl" | "tunnel";
export type RemoteEnvironmentState = "connected" | "failed" | "available" | "stopped";

export interface RemoteEnvironmentEntry {
  /** Stable id for tests and React keys (kind plus the same key the window uses for a session). */
  id: string;
  kind: RemoteEnvironmentKind;
  name: string;
  detail: string;
  state: RemoteEnvironmentState;
  /** The exact target to attach when it can be built without asking for a missing credential. */
  target?: RemoteTarget;
  alias?: string;
  distro?: string;
  lastOpenedAt?: number;
}

export interface RemoteEnvironmentInput {
  aliases: readonly SSHConfigAliasOption[];
  distros: readonly WSLDistro[];
  sessions: readonly RemoteWorkspaceSessionEntry[];
  /** Environment keys (`buildRemoteEnvironmentKey`) of the remote sessions this window has open. */
  activeKeys: ReadonlySet<string>;
}

export function remoteEnvironmentStateLabel(state: RemoteEnvironmentState): string {
  switch (state) {
    case "connected":
      return "Connected";
    case "failed":
      return "Last attempt failed";
    case "stopped":
      return "Stopped";
    case "available":
      return "Ready";
  }
}

function hostDetail(target: Extract<RemoteTarget, { kind: "ssh" }>): string {
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `${target.username}@${host}${target.port && target.port !== 22 ? `:${target.port}` : ""}`;
}

function aliasTarget(aliases: readonly SSHConfigAliasOption[], alias: SSHConfigAliasOption): RemoteTarget | undefined {
  const username = alias.username?.trim();
  // Without a user name the wizard asks for it; a target that cannot authenticate is not offered as one-click.
  if (!username) return undefined;
  const proxyJump = alias.proxyJump?.trim();
  let jumpHosts: Extract<RemoteTarget, { kind: "ssh" }>["jumpHosts"];
  if (proxyJump && proxyJump.toLowerCase() !== "none") {
    const parsed = parseProxyJump(proxyJump, username, (name) => {
      const hop = aliases.find((option) => option.alias === name);
      return hop
        ? {
            ...(hop.host ? { host: hop.host } : {}),
            ...(hop.port ? { port: hop.port } : {}),
            ...(hop.username ? { username: hop.username } : {}),
            ...(hop.privateKeyPath ? { privateKeyPath: hop.privateKeyPath } : {}),
          }
        : undefined;
    });
    if (parsed.error) return undefined;
    jumpHosts = parsed.hops;
  }
  return {
    kind: "ssh",
    host: alias.host?.trim() || alias.alias,
    ...(alias.port ? { port: alias.port } : {}),
    username,
    sshConfigAlias: alias.alias,
    ...(alias.privateKeyPath?.trim() ? { privateKeyPath: alias.privateKeyPath.trim() } : {}),
    ...(jumpHosts && jumpHosts.length > 0 ? { jumpHosts } : {}),
  };
}

function recentEnvironmentKind(entry: RemoteWorkspaceSessionEntry): RemoteEnvironmentKind {
  if (entry.target.kind === "wsl") return "wsl";
  if (entry.target.kind === "ssh" && (entry.target.jumpHosts?.length ?? 0) > 0) return "tunnel";
  return "ssh";
}

function recentName(entry: RemoteWorkspaceSessionEntry): string {
  if (entry.target.kind === "ssh") return hostDetail(entry.target as Extract<RemoteTarget, { kind: "ssh" }>);
  if (entry.target.kind === "wsl") return entry.target.distro?.trim() || "Default WSL distribution";
  if (entry.target.kind === "docker") return entry.target.container;
  return entry.target.workspaceFolder;
}

function recentDetail(entry: RemoteWorkspaceSessionEntry): string {
  if (entry.lastConnectionStatus === "failed" && entry.lastConnectionError) {
    return `${entry.workspacePath} · ${entry.lastConnectionError}`;
  }
  return entry.workspacePath;
}

/**
 * The dialog's list, in three balanced groups. An environment appears once: its live/stored session
 * state wins over the neutral Ready state of an alias or distribution that was never opened here.
 */
export function buildRemoteEnvironmentList(input: RemoteEnvironmentInput): RemoteEnvironmentEntry[] {
  const byKey = new Map<string, RemoteEnvironmentEntry>();
  const recentByKey = new Map<string, RemoteWorkspaceSessionEntry>();
  for (const session of input.sessions) {
    const key = buildRemoteEnvironmentKey(session.target as RemoteTarget);
    const existing = recentByKey.get(key);
    if (!existing || session.lastOpenedAt > existing.lastOpenedAt) recentByKey.set(key, session);
  }

  const stateFor = (key: string): RemoteEnvironmentState => {
    if (input.activeKeys.has(key)) return "connected";
    const recent = recentByKey.get(key);
    if (recent?.lastConnectionStatus === "failed") return "failed";
    return "available";
  };

  for (const alias of input.aliases) {
    const isTunnel = Boolean(alias.proxyJump?.trim() && alias.proxyJump.trim().toLowerCase() !== "none");
    const kind: RemoteEnvironmentKind = isTunnel ? "tunnel" : "ssh";
    const target = aliasTarget(input.aliases, alias);
    const key = target ? buildRemoteEnvironmentKey(target) : `${kind}:alias:${alias.alias}`;
    if (byKey.has(key)) continue;
    const recent = recentByKey.get(key);
    byKey.set(key, {
      id: `${kind}:${alias.alias}`,
      kind,
      name: alias.alias,
      detail: isTunnel
        ? `${alias.username ? `${alias.username}@` : ""}${alias.host || alias.alias} through ${alias.proxyJump}`
        : `${alias.username ? `${alias.username}@` : ""}${alias.host || alias.alias}${alias.port ? `:${alias.port}` : ""}`,
      state: stateFor(key),
      ...(target ? { target } : {}),
      alias: alias.alias,
      ...(recent ? { lastOpenedAt: recent.lastOpenedAt } : {}),
    });
  }

  for (const distro of input.distros) {
    const target: RemoteTarget = { kind: "wsl", distro: distro.name };
    const key = buildRemoteEnvironmentKey(target);
    if (byKey.has(key)) continue;
    const running = distro.state.trim().toLowerCase() === "running";
    const state = stateFor(key);
    byKey.set(key, {
      id: `wsl:${distro.name}`,
      kind: "wsl",
      name: distro.name,
      detail: `WSL ${distro.version ?? "?"}${distro.isDefault ? " · default" : ""} · ${distro.state}`,
      state: state === "available" && !running ? "stopped" : state,
      target,
      distro: distro.name,
    });
  }

  for (const [key, recent] of recentByKey) {
    if (byKey.has(key)) continue;
    const kind = recentEnvironmentKind(recent);
    byKey.set(key, {
      id: `${kind}:recent:${key}`,
      kind,
      name: recentName(recent),
      detail: recentDetail(recent),
      state: stateFor(key),
      target: recent.target as RemoteTarget,
      lastOpenedAt: recent.lastOpenedAt,
    });
  }

  const order: Record<RemoteEnvironmentKind, number> = { ssh: 0, wsl: 1, tunnel: 2 };
  return [...byKey.values()].sort(
    (left, right) =>
      order[left.kind] - order[right.kind] ||
      (right.lastOpenedAt ?? 0) - (left.lastOpenedAt ?? 0) ||
      left.name.localeCompare(right.name),
  );
}

export function filterRemoteEnvironments(
  entries: readonly RemoteEnvironmentEntry[],
  query: string,
): RemoteEnvironmentEntry[] {
  const text = query.trim().toLowerCase();
  if (!text) return [...entries];
  return entries.filter(
    (entry) =>
      entry.name.toLowerCase().includes(text) ||
      entry.detail.toLowerCase().includes(text) ||
      entry.kind.toLowerCase().includes(text),
  );
}
