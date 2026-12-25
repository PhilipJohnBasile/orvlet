// The folder Electron uses for the desktop app's user data (`app.getPath("appData")`) when the app
// does not name one explicitly: `~/Library/Application Support` on macOS, `$XDG_CONFIG_HOME` or
// `~/.config` on Linux (specs/standalone-desktop.md, "Platform support").
import { isAbsolute, join } from "node:path";

export function defaultDesktopAppDataRoot(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "darwin")
    return join(home, "Library", "Application Support");
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg && isAbsolute(xdg) ? xdg : join(home, ".config");
}

/** The default user-data folder of the release desktop app, `<appData>/Orvlet`. */
export function defaultDesktopUserDataPath(
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(defaultDesktopAppDataRoot(env, home, platform), "Orvlet");
}
