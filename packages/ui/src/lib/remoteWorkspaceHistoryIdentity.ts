import type {
  RemoteTarget,
  RemoteTargetSnapshot,
  RemoteWorkspaceSessionEntry,
} from "@orvlet/shared";

type RemoteWorkspaceTarget = RemoteTarget | RemoteTargetSnapshot;
type WslRemoteTarget = Extract<RemoteWorkspaceTarget, { kind: "wsl" }>;

function getWslUser(target: WslRemoteTarget): string | undefined {
  return target.user?.trim() || undefined;
}

function formatWslAuthority(target: WslRemoteTarget): string {
  const user = getWslUser(target);
  if (target.distro) return user ? `wsl:${target.distro}:${user}` : `wsl:${target.distro}`;
  return user ? `wsl:default:${user}` : "wsl";
}

export function formatRemoteWorkspaceTargetSubtitle(target: RemoteWorkspaceTarget): string {
  switch (target.kind) {
    case "ssh":
      return `SSH · ${target.username}@${target.host}${target.port ? `:${target.port}` : ""}`;
    case "wsl":
      return ["WSL", target.distro, getWslUser(target)].filter(Boolean).join(" · ");
    case "docker":
      return `Docker · ${target.container}`;
    case "devcontainer":
      return target.sshTarget
        ? `Dev Container · ${target.sshTarget.username}@${target.sshTarget.host}`
        : "Dev Container · This Mac";
  }
}

export function formatRemoteWorkspaceHeaderHostLabel(target: RemoteWorkspaceTarget): string {
  switch (target.kind) {
    case "ssh":
      return target.port && target.port !== 22 ? `${target.host}:${target.port}` : target.host;
    case "wsl":
      return formatWslAuthority(target);
    case "docker":
      return `docker:${target.container}`;
    case "devcontainer":
      return target.sshTarget
        ? `devcontainer:${target.sshTarget.username}@${target.sshTarget.host}`
        : "devcontainer:local";
  }
}

export function formatRemoteWorkspaceDisplayLabel(
  label: string,
  target?: RemoteWorkspaceTarget,
): string {
  if (target?.kind !== "ssh") return label;
  const sshConfigAlias = target.sshConfigAlias?.trim();
  return sshConfigAlias ? `${label} [SSH: ${sshConfigAlias}]` : label;
}

function normalizeWorkspacePathForIdentity(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.length > 0 ? normalized : "/";
}

function getRemoteWorkspaceAuthorityKey(target: RemoteWorkspaceTarget): string {
  switch (target.kind) {
    case "ssh": {
      const normalizedHost = target.host.trim().toLowerCase();
      const normalizedUsername = target.username.trim();
      const normalizedPort = target.port ?? 22;
      return ["ssh", normalizedHost, normalizedPort, normalizedUsername].join(":");
    }
    case "wsl": {
      const user = getWslUser(target);
      const base = ["wsl", target.distro ?? "default"];
      return user ? [...base, user].join(":") : base.join(":");
    }
    case "docker":
      return ["docker", target.container].join(":");
    case "devcontainer": {
      const sshTarget = target.sshTarget;
      const host = sshTarget
        ? [
            "ssh",
            sshTarget.host.trim().toLowerCase(),
            sshTarget.port ?? 22,
            sshTarget.username.trim(),
          ].join(":")
        : "local";
      return `devcontainer:${encodeURIComponent(
        JSON.stringify({ host, workspaceFolder: target.workspaceFolder }),
      )}`;
    }
  }
}

export function buildRemoteWorkspaceIdentity(
  workspacePath: string,
  target: RemoteWorkspaceTarget,
): string {
  return `remote:${getRemoteWorkspaceAuthorityKey(target)}:${normalizeWorkspacePathForIdentity(workspacePath)}`;
}

export function resolveRemoteWorkspaceSessionIdentity(
  entry: Pick<RemoteWorkspaceSessionEntry, "workspacePath" | "target" | "workspaceIdentity">,
): string {
  return entry.workspaceIdentity || buildRemoteWorkspaceIdentity(entry.workspacePath, entry.target);
}

export function buildWorkspaceSessionKey(entry: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return entry.workspaceIdentity?.trim() || entry.workspacePath;
}
