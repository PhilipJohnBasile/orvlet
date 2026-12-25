// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Which agent command the SDK starts (specs/headless-server.md, "Agent discovery").
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

/** Where `resolveOrvletCommand` found the agent. */
export type OrvletCommandSource = "ORVLET_CLI" | "PATH" | "desktop-app" | "default";

export interface ResolvedOrvletCommand {
  /** The command that starts the agent (`acp` is appended when the client starts it). */
  command: string[];
  /** Variables added to the agent's environment (the desktop app's helper runs as Node). */
  env?: Record<string, string>;
  source: OrvletCommandSource;
}

export interface ResolveOrvletCommandOptions {
  /** Defaults to `process.platform`; desktop-app discovery applies on macOS only. */
  platform?: NodeJS.Platform;
  /** Installed `Orvlet.app` bundles to try, in order (default: /Applications, then $HOME/Applications). */
  desktopApps?: readonly string[];
}

const DESKTOP_APP_HELPER = ["Contents", "Frameworks", "Orvlet Helper.app", "Contents", "MacOS", "Orvlet Helper"];
const DESKTOP_APP_AGENT = ["Contents", "Resources", "orvlet", "orvlet.cjs"];

async function isFile(path: string, executable: boolean): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (executable) await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Chooses the agent command the SDK starts when no `command` is given (specs/headless-server.md,
 * "Agent discovery"): `ORVLET_CLI`, then an executable `orvlet` on the environment's `PATH`, then on
 * macOS the agent bundled with an installed Orvlet desktop app, run by the app's own helper as Node.
 * Never looks in the working directory.
 */
export async function resolveOrvletCommand(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveOrvletCommandOptions = {},
): Promise<ResolvedOrvletCommand> {
  const cli = env.ORVLET_CLI?.trim();
  if (cli) {
    return { command: cli.endsWith(".cjs") || cli.endsWith(".js") ? [process.execPath, cli] : [cli], source: "ORVLET_CLI" };
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    for (const dir of (env.PATH ?? "").split(delimiter)) {
      if (!dir || !isAbsolute(dir)) continue;
      const candidate = join(dir, "orvlet");
      if (await isFile(candidate, true)) return { command: [candidate], source: "PATH" };
    }
  }
  if (platform === "darwin") {
    const home = env.HOME?.trim();
    const apps = options.desktopApps ?? ["/Applications/Orvlet.app", ...(home && isAbsolute(home) ? [join(home, "Applications", "Orvlet.app")] : [])];
    for (const app of apps) {
      const helper = join(app, ...DESKTOP_APP_HELPER);
      const agent = join(app, ...DESKTOP_APP_AGENT);
      if ((await isFile(helper, true)) && (await isFile(agent, false))) {
        return { command: [helper, agent], env: { ELECTRON_RUN_AS_NODE: "1" }, source: "desktop-app" };
      }
    }
  }
  return { command: ["orvlet"], source: "default" };
}
