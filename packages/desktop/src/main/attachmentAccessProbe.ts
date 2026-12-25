// Probes attached local paths for macOS privacy blocks (specs/attachment-privacy-blocks.md).
// Opening a file or listing a folder is the read the agent would make later; nothing here requests
// a permission, opens System Settings or retries.
import { opendir, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  classifyAttachmentAccessError,
  describePrivacyProtectedLocation,
  MAX_ATTACHMENT_ACCESS_PROBES,
  type AttachmentAccessProbe,
} from "@orvlet/shared";

/** The file-system calls the probe makes; tests inject a double that refuses with EPERM. */
export interface AttachmentAccessFs {
  stat(path: string): Promise<{ isDirectory(): boolean }>;
  openForRead(path: string): Promise<{ close(): Promise<void> }>;
  openDirectory(path: string): Promise<{ close(): Promise<void> }>;
}

export const nodeAttachmentAccessFs: AttachmentAccessFs = {
  stat: (path) => stat(path),
  openForRead: (path) => open(path, "r"),
  openDirectory: (path) => opendir(path),
};

/**
 * The file system the probe uses. An unpackaged build started with
 * `ORVLET_TEST_PRIVACY_BLOCKED_PREFIX=<absolute folder>` refuses reads under that folder with EPERM,
 * so acceptance runs never need a real privacy denial (and so never a TCC prompt). A packaged app
 * ignores the switch.
 */
export function resolveAttachmentAccessFs(input: { isPackaged: boolean; env: NodeJS.ProcessEnv }): AttachmentAccessFs {
  const prefix = input.env.ORVLET_TEST_PRIVACY_BLOCKED_PREFIX?.trim();
  if (input.isPackaged || !prefix || !prefix.startsWith("/")) return nodeAttachmentAccessFs;
  const blocked = (path: string) => path === prefix || path.startsWith(`${prefix.replace(/\/+$/u, "")}/`);
  const refuse = () => Promise.reject(Object.assign(new Error("EPERM: operation not permitted (test double)"), { code: "EPERM" }));
  return {
    stat: (path) => nodeAttachmentAccessFs.stat(path),
    openForRead: (path) => (blocked(path) ? refuse() : nodeAttachmentAccessFs.openForRead(path)),
    openDirectory: (path) => (blocked(path) ? refuse() : nodeAttachmentAccessFs.openDirectory(path)),
  };
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export async function probeAttachmentAccess(
  paths: readonly unknown[],
  options: { fs?: AttachmentAccessFs; platform?: NodeJS.Platform | string; home?: string } = {},
): Promise<AttachmentAccessProbe[]> {
  const fs = options.fs ?? nodeAttachmentAccessFs;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const results: AttachmentAccessProbe[] = [];
  for (const [index, raw] of paths.entries()) {
    if (typeof raw !== "string" || !raw.startsWith("/") || raw.includes("\0")) continue;
    if (index >= MAX_ATTACHMENT_ACCESS_PROBES) {
      results.push({ path: raw, status: "unreadable" });
      continue;
    }
    try {
      const info = await fs.stat(raw);
      const handle = info.isDirectory() ? await fs.openDirectory(raw) : await fs.openForRead(raw);
      await handle.close().catch(() => {});
      results.push({ path: raw, status: "readable" });
    } catch (error) {
      const status = classifyAttachmentAccessError(errorCode(error), platform);
      results.push(
        status === "privacy-blocked"
          ? { path: raw, status, location: describePrivacyProtectedLocation(raw, home) }
          : { path: raw, status },
      );
    }
  }
  return results;
}
