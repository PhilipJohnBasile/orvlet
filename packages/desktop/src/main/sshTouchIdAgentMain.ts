// Main wiring of Touch ID for SSH keys (specs/touch-id-ssh-auth.md): starts or stops the gating
// agent with the setting, gates signatures with Electron's Touch ID prompt (LocalAuthentication),
// and reports the socket and the agent's keys to Settings. Never edits ~/.ssh or shell files.
import { dirname, join } from "node:path";
import { ipcMain, systemPreferences } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { resolveDesktopSettingsFilePath } from "./desktopSettingsPath.js";
import { createSshTouchIdGateController } from "./sshTouchIdGateController.js";

type Logger = { info: (message: string) => void; warn: (message: string) => void };

/** Where the gating agent listens (under the settings folder). */
export function sshTouchIdAgentSocketPath(): string {
  return join(dirname(resolveDesktopSettingsFilePath()), "run", "ssh-agent", "agent.sock");
}

export function createDesktopSshTouchIdAgent(options: { logger: Logger }) {
  const controller = createSshTouchIdGateController({
    socketPath: sshTouchIdAgentSocketPath(),
    upstreamPath: process.env.SSH_AUTH_SOCK?.trim() || "",
    platform: process.platform,
    touchId: {
      canPrompt: () => process.platform === "darwin" && systemPreferences.canPromptTouchID?.() === true,
      prompt: (reason) => systemPreferences.promptTouchID(reason),
    },
    logger: options.logger,
    env: process.env,
  });

  ipcMain.handle(PlatformChannels.GetSshTouchIdAgentStatus, async () => {
    await controller.settled();
    return controller.status();
  });
  ipcMain.handle(PlatformChannels.ListSshTouchIdAgentKeys, async () => controller.listKeys());

  return controller;
}
