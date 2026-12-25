// Small helpers shared by the Remote Files view (specs/remote-files.md).
import type { IRemoteFilesService } from "@orvlet/services";
import type { RemoteFilesEndpoint, RemoteFilesEndpointKind } from "@orvlet/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

/** Remote Files lives on this window's Local Host; absent when the Host does not offer it. */
export function useRemoteFilesService(): IRemoteFilesService | null {
  return useOptionalBaseWorkspaceServices()?.remoteFilesService ?? null;
}

export function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let amount = value / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount.toFixed(amount >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function formatTime(ms: number): string {
  return ms > 0 ? new Date(ms).toLocaleString() : "";
}

export function describeEndpoint(endpoint: RemoteFilesEndpoint): string {
  if (endpoint.kind === "webdav") return `WebDAV · ${endpoint.url ?? ""}`;
  if (endpoint.kind === "s3") return `S3 · ${endpoint.bucket ?? ""} at ${endpoint.url ?? ""}`;
  if (endpoint.kind === "ftp") {
    const ftpPort = endpoint.port && endpoint.port !== 21 ? `:${endpoint.port}` : "";
    return `FTP · ${endpoint.username ? `${endpoint.username}@` : "anonymous@"}${endpoint.host ?? ""}${ftpPort}`;
  }
  const port = endpoint.port && endpoint.port !== 22 ? `:${endpoint.port}` : "";
  const jump = endpoint.jumpHosts?.trim() ? ` via ${endpoint.jumpHosts.trim()}` : "";
  return `SFTP · ${endpoint.username ?? ""}@${endpoint.host ?? ""}${port}${jump}`;
}

export const KIND_LABELS: Record<RemoteFilesEndpointKind, string> = { sftp: "SFTP (SSH)", webdav: "WebDAV", s3: "S3", ftp: "FTP" };
const DEFAULT_PORTS: Partial<Record<RemoteFilesEndpointKind, number>> = { sftp: 22, ftp: 21 };

/** Switching kinds swaps a default port for the new kind's default; a typed port is kept. */
export function switchDraftKind<T extends { kind: RemoteFilesEndpointKind; port?: number }>(draft: T, kind: RemoteFilesEndpointKind): T {
  const isDefaultPort = draft.port === undefined || Object.values(DEFAULT_PORTS).includes(draft.port);
  const port = isDefaultPort ? DEFAULT_PORTS[kind] : draft.port;
  const next = { ...draft, kind };
  if (port === undefined) delete next.port;
  else next.port = port;
  return next;
}

/** The connect prompt: S3 asks for the secret access key, SFTP may use a key instead. */
export function passwordPromptText(endpoint: RemoteFilesEndpoint): string {
  if (endpoint.kind === "s3") return `Secret access key for ${endpoint.name}.`;
  if (endpoint.kind === "sftp") return `Password for ${endpoint.name} (leave empty to use a key or the SSH agent).`;
  return `Password for ${endpoint.name}.`;
}

/** Credential store key for a remembered endpoint password (never stored by the Host). */
export function remoteFilesPasswordKey(endpointId: string): string {
  return `remote-files:${endpointId}:password`;
}

export function joinPath(folder: string, name: string): string {
  return folder.endsWith("/") ? `${folder}${name}` : `${folder}/${name}`;
}

export function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/u, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}
