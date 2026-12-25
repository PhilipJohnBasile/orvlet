// Local macOS Sandbox CA Keychain IPC handlers (specs/command-sandbox.md, row 2710).
// Electron Main owns macOS Keychain authorization operations for local desktop workspaces because
// Main is the foreground GUI NSApplication process; non-GUI Local Host utility processes cannot
// reliably present macOS SecurityAgent / Touch ID authorization sheets.
import { join } from "node:path";
import { PlatformChannels } from "@orvlet/shared";
import type {
  SandboxCertificateAuthorityChange,
  SandboxCertificateAuthorityStatus,
} from "@orvlet/shared/sandbox-ca";
import { getOrvletDataRootDir } from "@orvlet/services/paths";
import {
  createSandboxCertificateAuthorityAccess,
  type SandboxCertificateAuthorityAccess,
} from "@orvlet/services/system/sandboxCertificateAuthority";

export interface SandboxCertificateAuthorityIpcMain {
  handle(
    channel: string,
    listener: () => Promise<SandboxCertificateAuthorityStatus | SandboxCertificateAuthorityChange>,
  ): void;
}

export function createDesktopSandboxCertificateAuthorityAccess(
  env: NodeJS.ProcessEnv = process.env,
): SandboxCertificateAuthorityAccess {
  const directory = env.ORVLET_SANDBOX_CA_DIR?.trim() || join(getOrvletDataRootDir(), "cli", "sandbox-ca");
  const keychainPath = env.ORVLET_SANDBOX_CA_KEYCHAIN?.trim();
  return createSandboxCertificateAuthorityAccess({
    env,
    directory,
    ...(keychainPath ? { keychainPath } : {}),
  });
}

/** Registers IPlatformService Sandbox CA handlers in Electron Main. */
export function registerSandboxCertificateAuthorityIpc(
  ipcMain: SandboxCertificateAuthorityIpcMain,
  createAccess: () => SandboxCertificateAuthorityAccess = () =>
    createDesktopSandboxCertificateAuthorityAccess(),
): void {
  const access = createAccess();
  ipcMain.handle(PlatformChannels.GetSandboxCertificateAuthority, () => access.getStatus());
  ipcMain.handle(PlatformChannels.InstallSandboxCertificateAuthority, () => access.install());
  ipcMain.handle(PlatformChannels.RotateSandboxCertificateAuthority, () => access.rotate());
  ipcMain.handle(PlatformChannels.RemoveSandboxCertificateTrust, () => access.remove());
}
