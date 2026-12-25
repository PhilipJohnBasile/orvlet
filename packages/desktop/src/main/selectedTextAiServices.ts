import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  selectedTextAiActionSchema,
  selectedTextAiActionsSchema,
  type SelectedTextAiAction,
} from "@orvlet/shared/selected-text-ai-actions";
import { buildServiceDocumentWorkflow, buildServiceInfoPlist, refreshMacServicesIndex } from "./desktopFinderOpenFolderWorkflow.js";
import { resolveAppBundlePath, shellQuote } from "./desktopSendToOrvletServices.js";

const SERVICE_VERSION = "1";
const SERVICE_FOLDER_PREFIX = "Orvlet AI Action ";
const SERVICE_BUNDLE_ID_PREFIX = "dev.orvlet.app.selected-text-ai.";

export interface SelectedTextAiServiceDefinition {
  folder: string;
  infoPlist: string;
  workflow: string;
}

/** What the Service's shell prints when Orvlet cannot be reached or started. */
export const SELECTED_TEXT_AI_SERVICE_UNAVAILABLE = "ORVLET_UNAVAILABLE";

/** The English error macOS shows for the Service when Orvlet cannot be reached or started. */
export const SELECTED_TEXT_AI_SERVICE_UNAVAILABLE_MESSAGE =
  "Orvlet could not be reached, so the selection was not changed. Open Orvlet and try again.";

/** What the Service's shell prints when Orvlet refused the request before any dialog showed it. */
export const SELECTED_TEXT_AI_SERVICE_REFUSED = "ORVLET_REFUSED";

/** The English error macOS shows for the Service when Orvlet refused the request. */
export const SELECTED_TEXT_AI_SERVICE_REFUSED_MESSAGE =
  "Orvlet could not run this action, so the selection was not changed. Open an Orvlet window, check the action in Settings, and select less than 1 MB of text.";

/**
 * The workflow's second action (Run AppleScript). Its input is the shell's single output line:
 * nothing (the review ended without a replacement: cancel silently, error -128, so the selection
 * stays and no Automator alert appears), the refused or unavailable marker (fail with an English
 * message), or the base64 result, decoded here into the Service's output so the returned text is
 * exact (Automator trims a shell action's final newline; a decoded string is not trimmed).
 */
export const SELECTED_TEXT_AI_SERVICE_APPLESCRIPT = `use framework "Foundation"
use scripting additions

on run {input, parameters}
	if class of input is not list then set input to {input}
	if (count of input) is 0 then error number -128
	set replyText to (item 1 of input) as text
	if replyText is "" then error number -128
	if replyText is "${SELECTED_TEXT_AI_SERVICE_UNAVAILABLE}" then error "${SELECTED_TEXT_AI_SERVICE_UNAVAILABLE_MESSAGE}" number 1
	if replyText is "${SELECTED_TEXT_AI_SERVICE_REFUSED}" then error "${SELECTED_TEXT_AI_SERVICE_REFUSED_MESSAGE}" number 2
	set decodedData to current application's NSData's alloc()'s initWithBase64EncodedString:replyText options:0
	if decodedData is missing value then error number -128
	set decodedText to current application's NSString's alloc()'s initWithData:decodedData encoding:(current application's NSUTF8StringEncoding)
	if decodedText is missing value then error number -128
	return decodedText as text
end run`;

const APPLESCRIPT_ACTION_UUID = "3C9B6B7E-4F0E-4D3A-9C55-2B7A2E1F7D10";
const APPLESCRIPT_INPUT_UUID = "0C2B9A61-8D5E-4C3B-A1F2-6E7D8C9B0A11";
const APPLESCRIPT_OUTPUT_UUID = "1D3C0B72-9E6F-4D4C-B2A3-7F8E9D0C1B22";
const SHELL_TO_APPLESCRIPT_CONNECTOR_UUID = "5E4D3C2B-1A09-4F8E-9D7C-6B5A4F3E2D1C";

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

/** Build a macOS text-returning Service for one saved action. The selected value is stdin data, not an argument to `open`. */
export function buildSelectedTextAiService(
  appBundlePath: string,
  socketPath: string,
  action: SelectedTextAiAction,
): SelectedTextAiServiceDefinition {
  const validatedAction = selectedTextAiActionSchema.parse(action);
  const baseInfoPlist = buildServiceInfoPlist({
    bundleId: `${SERVICE_BUNDLE_ID_PREFIX}${validatedAction.id}`,
    name: `Orvlet: ${validatedAction.name}`,
    version: SERVICE_VERSION,
    send: { types: ["public.utf8-plain-text"] },
  });
  const infoPlist = addServiceReturnTypes(baseInfoPlist);
  const baseWorkflow = buildServiceDocumentWorkflow({
    script: buildSelectedTextAiServiceScript({ appBundlePath, socketPath, actionId: validatedAction.id }),
    acceptsType: "com.apple.cocoa.string",
    serviceInputTypeIdentifier: "com.apple.Automator.text",
  });

  return {
    folder: `${SERVICE_FOLDER_PREFIX}${validatedAction.id}.workflow`,
    infoPlist,
    workflow: addAppleScriptResultAction(passShellInputOnStdin(enableServiceTextReturn(baseWorkflow))),
  };
}

function addServiceReturnTypes(infoPlist: string): string {
  const sendTypes = /(<key>NSSendTypes<\/key>\s*<array>[\s\S]*?<\/array>)/u;
  const returnMetadata = `
      <key>NSReturnTypes</key>
      <array>
        <string>public.utf8-plain-text</string>
      </array>
      <key>NSTimeout</key>
      <string>180000</string>`;
  const updated = infoPlist.replace(sendTypes, `$1${returnMetadata}`);
  if (updated === infoPlist) throw new Error("The generated Services Info.plist has no NSSendTypes entry.");
  return updated;
}

/** Applies one required edit to the generated workflow, or fails instead of installing a broken one. */
function requireEdit(workflow: string, pattern: RegExp, replacement: string, what: string): string {
  const updated = workflow.replace(pattern, replacement);
  if (updated === workflow) throw new Error(`The generated Services workflow has no ${what}.`);
  return updated;
}

function enableServiceTextReturn(workflow: string): string {
  const outputType = requireEdit(
    workflow,
    /(<key>serviceOutputTypeIdentifier<\/key>\s*<string>)com\.apple\.Automator\.nothing(<\/string>)/u,
    "$1com.apple.Automator.text$2",
    "service output type",
  );
  return requireEdit(outputType, /(<key>serviceProcessesInput<\/key>\s*)<false\/>/u, "$1<true/>", "return-data metadata");
}

/** Run Shell Script "Pass input: to stdin" (0). "As arguments" (1) exposes the selection to `ps` and rewrites it as NFD. */
function passShellInputOnStdin(workflow: string): string {
  return requireEdit(workflow, /(<key>inputMethod<\/key>\s*<integer>)1(<\/integer>)/u, "$10$2", "shell input method");
}

/** Appends the Run AppleScript action after Run Shell Script and connects the two. */
function addAppleScriptResultAction(workflow: string): string {
  const shellActionUuid = /<key>UUID<\/key>\s*<string>([0-9A-F-]{36})<\/string>/u.exec(workflow)?.[1];
  if (!shellActionUuid) throw new Error("The generated Services workflow has no shell action UUID.");
  const appleScriptAction = `
    <dict>
      <key>action</key>
      <dict>
        <key>AMAccepts</key>
        <dict>
          <key>Container</key>
          <string>List</string>
          <key>Optional</key>
          <true/>
          <key>Types</key>
          <array>
            <string>com.apple.applescript.object</string>
          </array>
        </dict>
        <key>AMActionVersion</key>
        <string>1.0.2</string>
        <key>AMApplication</key>
        <array>
          <string>Automator</string>
        </array>
        <key>AMParameterProperties</key>
        <dict>
          <key>source</key>
          <dict/>
        </dict>
        <key>AMProvides</key>
        <dict>
          <key>Container</key>
          <string>List</string>
          <key>Types</key>
          <array>
            <string>com.apple.applescript.object</string>
          </array>
        </dict>
        <key>ActionBundlePath</key>
        <string>/System/Library/Automator/Run AppleScript.action</string>
        <key>ActionName</key>
        <string>Run AppleScript</string>
        <key>ActionParameters</key>
        <dict>
          <key>source</key>
          <string>${escapeXml(SELECTED_TEXT_AI_SERVICE_APPLESCRIPT)}</string>
        </dict>
        <key>BundleIdentifier</key>
        <string>com.apple.Automator.RunScript</string>
        <key>CFBundleVersion</key>
        <string>1.0.2</string>
        <key>CanShowSelectedItemsWhenRun</key>
        <false/>
        <key>CanShowWhenRun</key>
        <true/>
        <key>Category</key>
        <array>
          <string>AMCategoryUtilities</string>
        </array>
        <key>Class Name</key>
        <string>RunScriptAction</string>
        <key>InputUUID</key>
        <string>${APPLESCRIPT_INPUT_UUID}</string>
        <key>Keywords</key>
        <array>
          <string>Run</string>
        </array>
        <key>OutputUUID</key>
        <string>${APPLESCRIPT_OUTPUT_UUID}</string>
        <key>UUID</key>
        <string>${APPLESCRIPT_ACTION_UUID}</string>
        <key>UnlocalizedApplications</key>
        <array>
          <string>Automator</string>
        </array>
      </dict>
      <key>isViewVisible</key>
      <true/>
    </dict>`;
  const withAction = requireEdit(
    workflow,
    /(<key>isViewVisible<\/key>\s*<true\/>\s*<\/dict>)(\s*<\/array>\s*<key>AMApplicationBuild<\/key>)/u,
    `$1${appleScriptAction.replace(/\$/gu, "$$$$")}$2`,
    "actions array",
  );
  return requireEdit(
    withAction,
    /<key>connectors<\/key>\s*<dict\/>/u,
    `<key>connectors</key>
  <dict>
    <key>${SHELL_TO_APPLESCRIPT_CONNECTOR_UUID}</key>
    <dict>
      <key>from</key>
      <string>${shellActionUuid} - ${shellActionUuid}</string>
      <key>to</key>
      <string>${APPLESCRIPT_ACTION_UUID} - ${APPLESCRIPT_ACTION_UUID}</string>
    </dict>
  </dict>`,
    "connectors",
  );
}

/**
 * The Service's /bin/zsh script (Run Shell Script, input on stdin). Automator writes the selection
 * followed by one newline; the script removes exactly that newline, so the selection reaches Orvlet
 * unchanged and never appears in a process argument. It sends the request to the running Orvlet
 * first and starts Orvlet with `open -a` only when it cannot connect, then retries for up to 20
 * seconds. A request that reached Orvlet is never sent again: any reply, or a connection that
 * closed normally, ends the loop. It prints one line for the Run AppleScript action: the base64
 * result of an `ORVLET_SELECTION_AI_OK` reply; nothing for `ORVLET_SELECTION_AI_NONE` (the review
 * ended without a replacement) or an empty selection, so the Service ends silently; `ORVLET_REFUSED`
 * for `ORVLET_SELECTION_AI_ERROR`; or `ORVLET_UNAVAILABLE` when Orvlet could not be reached or
 * started. (`status` is read-only in zsh, so the exit status is kept in `send_status`; assigning
 * `status` aborted an earlier script.)
 */
export function buildSelectedTextAiServiceScript(options: {
  appBundlePath: string;
  socketPath: string;
  actionId: string;
}): string {
  const appBundle = shellQuote(options.appBundlePath);
  const socketPath = shellQuote(options.socketPath);
  const actionId = shellQuote(options.actionId);
  return `selection=$(/bin/cat; printf '.')
selection=\${selection%.}
selection=\${selection%$'\\n'}
[ -n "$selection" ] || exit 0
selection_base64=$(printf '%s' "$selection" | /usr/bin/base64 | /usr/bin/tr -d '\\r\\n') || exit 1
unset selection
request_id=$(/usr/bin/uuidgen | /usr/bin/tr 'A-F' 'a-f') || exit 1
send_request() {
  printf 'ORVLET_SELECTION_AI_V1 %s %s %s\\n' "$request_id" ${actionId} "$selection_base64" | /usr/bin/nc -U ${socketPath} 2>/dev/null
}
reply=$(send_request)
send_status=$?
if [ "$send_status" -ne 0 ] && [ -z "$reply" ]; then
  if ! /usr/bin/open -a ${appBundle} >/dev/null 2>&1; then
    printf '%s' '${SELECTED_TEXT_AI_SERVICE_UNAVAILABLE}'
    exit 0
  fi
  attempt=0
  while [ "$attempt" -lt 80 ]; do
    /bin/sleep 0.25
    reply=$(send_request)
    send_status=$?
    if [ "$send_status" -eq 0 ] || [ -n "$reply" ]; then break; fi
    attempt=$((attempt + 1))
  done
fi
case "$reply" in
  ORVLET_SELECTION_AI_OK[[:space:]]*)
    result_base64=\${reply#ORVLET_SELECTION_AI_OK }
    case "$result_base64" in
      ''|*[!A-Za-z0-9+/=]*) exit 0 ;;
    esac
    printf '%s' "$result_base64"
    ;;
  ORVLET_SELECTION_AI_NONE*) exit 0 ;;
  ORVLET_SELECTION_AI_ERROR*) printf '%s' '${SELECTED_TEXT_AI_SERVICE_REFUSED}' ;;
  *) printf '%s' '${SELECTED_TEXT_AI_SERVICE_UNAVAILABLE}' ;;
esac
`;
}

async function writeIfChanged(path: string, contents: string): Promise<boolean> {
  const current = await readFile(path, "utf8").catch(() => null);
  if (current === contents) return false;
  await writeFile(path, contents, { encoding: "utf8", mode: 0o600 });
  return true;
}

/** Install one workflow per saved action under the existing Services preference. */
export async function installSelectedTextAiServices(options: {
  platform: NodeJS.Platform;
  execPath: string;
  socketPath: string;
  actions: readonly SelectedTextAiAction[];
  enabled: boolean;
  homeDir?: string;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  refreshServicesIndex?: () => void;
}): Promise<boolean> {
  if (options.platform !== "darwin") return false;
  const actions = options.enabled ? selectedTextAiActionsSchema.parse(options.actions) : [];
  const appBundlePath = resolveAppBundlePath(options.execPath);
  if (!appBundlePath) return false;
  const servicesDir = join(options.homeDir ?? homedir(), "Library", "Services");
  let changed = await removeObsoleteSelectedTextAiServices({
    servicesDir,
    appBundlePath,
    keepIds: new Set(actions.map((action) => action.id)),
  });

  if (options.enabled) {
    const escapedAppBundle = escapeXml(shellQuote(appBundlePath));
    for (const action of actions) {
      const service = buildSelectedTextAiService(appBundlePath, options.socketPath, action);
      const contentsDir = join(servicesDir, service.folder, "Contents");
      try {
        const currentWorkflow = await readFile(join(contentsDir, "document.wflow"), "utf8").catch(() => "");
        if (currentWorkflow && !currentWorkflow.includes(escapedAppBundle)) {
          options.logger.warn("[selected-text-ai] another Orvlet copy owns a saved action Service", {
            serviceFolder: service.folder,
          });
          continue;
        }
        await mkdir(join(contentsDir, "Resources"), { recursive: true, mode: 0o700 });
        changed = (await writeIfChanged(join(contentsDir, "Info.plist"), service.infoPlist)) || changed;
        changed = (await writeIfChanged(join(contentsDir, "document.wflow"), service.workflow)) || changed;
        changed = (await writeIfChanged(join(contentsDir, "Resources", "document.wflow"), service.workflow)) || changed;
      } catch (error) {
        options.logger.warn("[selected-text-ai] Service installation failed", {
          error: error instanceof Error ? error.message : String(error),
          serviceFolder: service.folder,
        });
      }
    }
  }

  if (changed) {
    (options.refreshServicesIndex ?? refreshMacServicesIndex)();
    options.logger.info("[selected-text-ai] Services updated", { actionCount: actions.length });
  }
  return true;
}

async function removeObsoleteSelectedTextAiServices(options: {
  servicesDir: string;
  appBundlePath: string;
  keepIds: ReadonlySet<string>;
}): Promise<boolean> {
  const names = await readdir(options.servicesDir).catch(() => []);
  let removed = false;
  const escapedAppBundle = escapeXml(shellQuote(options.appBundlePath));
  for (const name of names) {
    const match = new RegExp(`^${SERVICE_FOLDER_PREFIX.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}([0-9a-f-]{36})\\.workflow$`, "u").exec(name);
    const actionId = match?.[1];
    if (!actionId || options.keepIds.has(actionId)) continue;
    const folder = join(options.servicesDir, name);
    const info = await readFile(join(folder, "Contents", "Info.plist"), "utf8").catch(() => "");
    const workflow = await readFile(join(folder, "Contents", "document.wflow"), "utf8").catch(() => "");
    if (!info.includes(`<string>${SERVICE_BUNDLE_ID_PREFIX}${actionId}</string>`) || !workflow.includes(escapedAppBundle)) continue;
    await rm(folder, { recursive: true, force: true });
    removed = true;
  }
  return removed;
}
