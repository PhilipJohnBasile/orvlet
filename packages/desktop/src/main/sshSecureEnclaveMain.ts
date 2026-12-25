// Main wiring of Secure Enclave SSH keys (specs/ssh-agent-secure-enclave-v153-row-1155.md): names the
// helper and the key folder, starts the Main-owned agent at launch on Apple silicon Macs and answers
// Settings' list/generate commands. Never edits ~/.ssh, authorized_keys or shell files.
import { ipcMain } from "electron";
import { PlatformChannels, parseSshSecureEnclaveKeyAction, type SshSecureEnclaveKeysResult } from "@orvlet/shared";
import { resolveDesktopSettingsFilePath } from "./desktopSettingsPath.js";
import { createSshSecureEnclaveAgentController, type SshSecureEnclaveAgentController } from "./sshSecureEnclave/controller.js";
import {
  sshSecureEnclaveHelperEnv,
  sshSecureEnclaveHelperPath,
  sshSecureEnclaveKeyDirectory,
  sshSecureEnclaveSocketPath,
} from "./sshSecureEnclave/paths.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };

export function installSshSecureEnclaveKeys(options: {
  app: { isPackaged: boolean; getAppPath(): string };
  logger: Logger;
  platform?: NodeJS.Platform;
  arch?: string;
}): SshSecureEnclaveAgentController {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const helper = sshSecureEnclaveHelperPath(options.app);
  const settingsFile = resolveDesktopSettingsFilePath();
  const controller = createSshSecureEnclaveAgentController({
    socketPath: sshSecureEnclaveSocketPath(settingsFile),
    keyDirectory: sshSecureEnclaveKeyDirectory(settingsFile),
    helperPath: platform === "darwin" ? helper.path : null,
    supported: platform === "darwin" && arch === "arm64",
    // Read at each helper start, so an acceptance run can script the test kit's answer.
    helperEnv: () => sshSecureEnclaveHelperEnv(helper.override),
    log: (message) => options.logger.warn(message),
  });
  if (helper.override) options.logger.warn("[ssh-secure-enclave] source run uses a helper named by ORVLET_SSH_SECURE_ENCLAVE_HELPER");

  ipcMain.handle(PlatformChannels.ManageSshSecureEnclaveKeys, async (_event, raw: unknown): Promise<SshSecureEnclaveKeysResult> => {
    const request = parseSshSecureEnclaveKeyAction(raw);
    if (!request) throw new Error("Unsupported Secure Enclave key command.");
    return controller.manage(request);
  });
  return controller;
}
