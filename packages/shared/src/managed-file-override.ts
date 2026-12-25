import { fileURLToPath } from "node:url";

const APP_BUNDLE_PATH = /\.app\/Contents\/(?:Resources|MacOS|Frameworks)\//iu;
/** `<Name>.app/Contents/MacOS/<Name>`: an app bundle's own main executable (also a helper app's). */
const APP_MAIN_EXECUTABLE = /\/([^/]+)\.app\/Contents\/MacOS\/([^/]+)$/iu;

function moduleFilePath(): string | undefined {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return undefined;
  }
}

/**
 * Whether this code runs from an installed app bundle (the packaged desktop app, or its bundled
 * agent) rather than from a checkout: the running code is inside an `.app` bundle, or the process
 * is a bundle's own main executable (`X.app/Contents/MacOS/X`, any letter case). The development
 * Electron binary under `node_modules/electron` does not count. A user can set environment
 * variables but cannot change the signed bundle, so the managed-file overrides are honoured only
 * outside it (specs/managed-policy.md). This is a path check, not a code-signature check: a user who
 * copies the app, renames the bundle folder and runs it from there, or runs the extracted sources
 * with their own Node, is running their own copy and gets the override, as with any build they
 * make themselves.
 */
export function isPackagedOrvletInstall(
  paths: { moduleFile?: string; execPath?: string } = { moduleFile: moduleFilePath(), execPath: process.execPath },
): boolean {
  if (paths.moduleFile && APP_BUNDLE_PATH.test(paths.moduleFile)) return true;
  const execPath = paths.execPath ?? "";
  if (/\/node_modules\/electron\//iu.test(execPath)) return false;
  const match = APP_MAIN_EXECUTABLE.exec(execPath);
  return match !== null && match[1]!.toLowerCase() === match[2]!.toLowerCase();
}

/**
 * An override path from the environment, for development and tests only: ignored in a packaged
 * install, where a non-admin user could otherwise replace the administrator's file.
 */
export function managedFileOverride(
  env: NodeJS.ProcessEnv,
  name: string,
  packaged: boolean = isPackagedOrvletInstall(),
): string | undefined {
  if (packaged) return undefined;
  return env[name]?.trim() || undefined;
}
