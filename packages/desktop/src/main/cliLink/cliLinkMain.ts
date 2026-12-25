// Settings → About → Command line, Main side (specs/project-theme-cli.md): resolves the command the app
// runs for its agent, lists the PATH folders a link can go in, and installs or removes the launcher only
// after the user confirms in a native sheet. The renderer never writes files itself.
import { BrowserWindow, app, dialog, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { cliLinkRequestSchema, type CliLinkResult } from "@orvlet/shared/cli-link";
import { buildMcpServeCommand } from "../mcpBridge/mcpBridgeSnippet.js";
import { cliLinkState, installCliLinkFile, listCliLinkFolders, removeCliLinkFile, type CliLauncherCommand } from "./cliLinkCore.js";

interface Logger {
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
}

async function resolveLauncher(): Promise<CliLauncherCommand | null> {
  const { resolveDefaultOrvletAgentCommand } = await import("@orvlet/services/storage-startup");
  const home = app.getPath("home");
  const resolved = resolveDefaultOrvletAgentCommand({ workspacePath: home, workspaceKey: home, workingDirectoryDiscovery: !app.isPackaged });
  if (!resolved) return null;
  // The agent command with `mcp serve` swapped for nothing: the user's arguments follow the CLI entry.
  const built = buildMcpServeCommand(resolved);
  return { command: built.command, args: built.args.slice(0, -2), env: built.env };
}

export function installCliLink(options: { logger: Logger }): void {
  const { logger } = options;
  const state = async () =>
    cliLinkState({ pathEnv: process.env.PATH, home: app.getPath("home"), launcher: await resolveLauncher() });
  const respond = async (ok: boolean, message: string): Promise<CliLinkResult> => ({ ok, message, state: await state() });

  ipcMain.handle(PlatformChannels.CliLinkGetState, state);

  const change = async (event: Electron.IpcMainInvokeEvent, raw: unknown, action: "install" | "remove"): Promise<CliLinkResult> => {
    const parsed = cliLinkRequestSchema.safeParse(raw);
    if (!parsed.success) return await respond(false, "That folder is not valid.");
    const { folder } = parsed.data;
    const listed = await listCliLinkFolders({ pathEnv: process.env.PATH, home: app.getPath("home") });
    // Only a folder the page listed (existing and writable) can be written, never an arbitrary path.
    if (!listed.some((entry) => entry.folder === folder)) return await respond(false, "That folder is not one Orvlet can write to.");
    const launcher = action === "install" ? await resolveLauncher() : null;
    if (action === "install" && !launcher) return await respond(false, "The Orvlet command could not be found in this installation.");
    const window = BrowserWindow.fromWebContents(event.sender);
    const options = {
      type: "question" as const,
      buttons: [action === "install" ? "Install" : "Remove", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: action === "install" ? `Install the orvlet command in ${folder}?` : `Remove the orvlet command from ${folder}?`,
      detail:
        action === "install"
          ? "This adds one small launcher file named orvlet. A file with that name that Orvlet did not write is never replaced."
          : "Only the launcher Orvlet wrote is removed.",
    };
    const answer = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    if (answer.response !== 0) return await respond(false, "Nothing was changed.");
    const outcome = action === "install" ? await installCliLinkFile(folder, launcher as CliLauncherCommand) : await removeCliLinkFile(folder);
    logger.info(`[cli-link] ${action} ${outcome.ok ? "done" : "refused"}`);
    return await respond(outcome.ok, outcome.message);
  };
  ipcMain.handle(PlatformChannels.CliLinkInstall, (event, raw) => change(event, raw, "install"));
  ipcMain.handle(PlatformChannels.CliLinkRemove, (event, raw) => change(event, raw, "remove"));
}
