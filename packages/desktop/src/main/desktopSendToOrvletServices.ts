// "Send to Orvlet" macOS services (specs/dock-file-drop.md): Finder's Services / Quick Actions menu
// gets **Send Files to Orvlet** for any selected files, and every app's Services menu gets **Send
// Text to Orvlet** for selected text. Both only hand files to Orvlet with `open -a`, which arrives as
// Electron's `open-file` and becomes a new task with the files attached (nothing is sent until the
// user sends it). Selected text is first written to a private temporary text file, which Main copies
// into its own pasted-text attachments and deletes. Installed only while the user turned them on.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
  buildServiceDocumentWorkflow,
  buildServiceInfoPlist,
  refreshMacServicesIndex,
} from "./desktopFinderOpenFolderWorkflow.js";

export const SEND_FILES_SERVICE_NAME = "Send Files to Orvlet";
export const SEND_TEXT_SERVICE_NAME = "Send Text to Orvlet";
const SERVICE_VERSION = "1";

/** Single-quoted for /bin/zsh. Pure. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/** The `.app` bundle that contains the running executable, or null (plain Node, tests). Pure. */
export function resolveAppBundlePath(execPath: string): string | null {
  const parts = execPath.split(sep);
  const index = parts.findIndex((part) => part.endsWith(".app"));
  if (index <= 0) return null;
  return parts.slice(0, index + 1).join(sep);
}

export function buildSendFilesScript(appBundlePath: string): string {
  return `[ "$#" -gt 0 ] || exit 0
/usr/bin/open -a ${shellQuote(appBundlePath)} "$@"
`;
}

export function buildSendTextScript(appBundlePath: string): string {
  return `[ -n "$1" ] || exit 0
dir=$(/usr/bin/mktemp -d "\${TMPDIR:-/tmp}/orvlet-selection.XXXXXX") || exit 1
file="$dir/Selected text.txt"
printf '%s' "$1" > "$file"
/usr/bin/open -a ${shellQuote(appBundlePath)} "$file"
`;
}

async function writeIfChanged(path: string, content: string): Promise<boolean> {
  const current = await readFile(path, "utf8").catch(() => null);
  if (current === content) return false;
  await writeFile(path, content, "utf8");
  return true;
}

interface ServiceDefinition {
  folder: string;
  infoPlist: string;
  workflow: string;
}

export function buildSendToOrvletServices(appBundlePath: string): ServiceDefinition[] {
  return [
    {
      folder: `${SEND_FILES_SERVICE_NAME}.workflow`,
      infoPlist: buildServiceInfoPlist({
        bundleId: "dev.orvlet.app.send-files-service",
        name: SEND_FILES_SERVICE_NAME,
        version: SERVICE_VERSION,
        requiredApplicationId: "com.apple.finder",
        send: { fileTypes: ["public.item"] },
      }),
      workflow: buildServiceDocumentWorkflow({
        script: buildSendFilesScript(appBundlePath),
        acceptsType: "com.apple.cocoa.path",
        serviceInputTypeIdentifier: "com.apple.Automator.fileSystemObject",
        serviceApplication: { bundleId: "com.apple.finder", path: "/System/Library/CoreServices/Finder.app" },
      }),
    },
    {
      folder: `${SEND_TEXT_SERVICE_NAME}.workflow`,
      infoPlist: buildServiceInfoPlist({
        bundleId: "dev.orvlet.app.send-text-service",
        name: SEND_TEXT_SERVICE_NAME,
        version: SERVICE_VERSION,
        send: { types: ["public.utf8-plain-text"] },
      }),
      workflow: buildServiceDocumentWorkflow({
        script: buildSendTextScript(appBundlePath),
        acceptsType: "com.apple.cocoa.string",
        serviceInputTypeIdentifier: "com.apple.Automator.text",
      }),
    },
  ];
}

/**
 * Writes both services into ~/Library/Services, rewriting a file only when it changed. Skipped when
 * Orvlet does not run from an `.app` bundle, because `open -a` needs one.
 */
export async function installSendToOrvletServices(options: {
  platform: NodeJS.Platform;
  execPath: string;
  homeDir?: string;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  refreshServicesIndex?: () => void;
}): Promise<boolean> {
  if (options.platform !== "darwin") return false;
  const appBundlePath = resolveAppBundlePath(options.execPath);
  if (!appBundlePath) {
    options.logger.info("[send-to-orvlet] not running from an app bundle; services not installed");
    return false;
  }
  const servicesDir = join(options.homeDir ?? homedir(), "Library", "Services");
  let changed = false;
  for (const service of buildSendToOrvletServices(appBundlePath)) {
    const contentsDir = join(servicesDir, service.folder, "Contents");
    try {
      await mkdir(join(contentsDir, "Resources"), { recursive: true });
      changed = (await writeIfChanged(join(contentsDir, "Info.plist"), service.infoPlist)) || changed;
      changed = (await writeIfChanged(join(contentsDir, "document.wflow"), service.workflow)) || changed;
      changed =
        (await writeIfChanged(join(contentsDir, "Resources", "document.wflow"), service.workflow)) || changed;
    } catch (error) {
      options.logger.warn("[send-to-orvlet] service installation failed", {
        error: error instanceof Error ? error.message : String(error),
        workflowPath: dirname(contentsDir),
      });
    }
  }
  if (changed) {
    (options.refreshServicesIndex ?? refreshMacServicesIndex)();
    options.logger.info("[send-to-orvlet] services installed or updated", { appBundlePath });
  }
  return true;
}

/**
 * Removes both services when they were installed by this app bundle (their script names it); a
 * service installed by another Orvlet copy is left alone. The folder service is not touched.
 */
export async function removeSendToOrvletServices(options: {
  platform: NodeJS.Platform;
  execPath: string;
  homeDir?: string;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  refreshServicesIndex?: () => void;
}): Promise<boolean> {
  if (options.platform !== "darwin") return false;
  const appBundlePath = resolveAppBundlePath(options.execPath);
  if (!appBundlePath) return false;
  // The workflow XML escapes the quoted path; look for the escaped form.
  const marker = shellQuote(appBundlePath)
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
  const servicesDir = join(options.homeDir ?? homedir(), "Library", "Services");
  let removed = false;
  for (const name of [SEND_FILES_SERVICE_NAME, SEND_TEXT_SERVICE_NAME]) {
    const folder = join(servicesDir, `${name}.workflow`);
    const workflow = await readFile(join(folder, "Contents", "document.wflow"), "utf8").catch(() => "");
    if (!workflow.includes(marker)) continue;
    await rm(folder, { recursive: true, force: true });
    removed = true;
  }
  if (removed) {
    (options.refreshServicesIndex ?? refreshMacServicesIndex)();
    options.logger.info("[send-to-orvlet] services removed");
  }
  return removed;
}
