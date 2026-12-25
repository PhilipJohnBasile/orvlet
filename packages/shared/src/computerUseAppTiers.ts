/**
 * Computer Use app categories and the fixed control tier an approval grants by category
 * (specs/computer-use.md, "App categories and control tiers"; row 1784), and the Denied apps list.
 *
 *   - browsers and trading apps: view only (screenshots and reading, no input);
 *   - terminals and IDEs: click only (they can be looked at and clicked, not typed into);
 *   - everything else: full control, within the per-app approval.
 *
 * Finder, terminals and System Settings reach across the whole Mac, so their approval prompt carries
 * an extra warning. Pure: no file system or process access; apps are judged by name or bundle id.
 */
import { isComputerUseTerminalApp } from "./computerUseTerminalApps.js";
import { isComputerUseReadOnlyMethod, normalizeComputerUseApp } from "./computerUseReadOnly.js";

/** Computer Use app approvals in a session started from a paired phone last this long, then ask again (row 1936). */
export const COMPUTER_USE_DISPATCH_APPROVAL_MINUTES = 30;

export type ComputerUseTier = "view" | "click" | "full";
export type ComputerUseAppCategory = "browser" | "trading" | "terminal" | "ide" | "other";

/** Exact names or bundle ids (normalized); a trailing `*` is a prefix. */
const BROWSERS = [
  "safari", "com.apple.safari", "safari technology preview", "com.apple.safaritechnologypreview",
  "google chrome*", "com.google.chrome*", "chromium", "org.chromium.chromium", "firefox*", "org.mozilla.firefox*",
  "microsoft edge*", "com.microsoft.edgemac*", "arc", "company.thebrowser.browser", "brave browser*", "com.brave.browser*",
  "opera*", "com.operasoftware.opera*", "vivaldi", "com.vivaldi.vivaldi", "orion", "com.kagi.kagimacos", "duckduckgo",
  "com.duckduckgo.macos.browser", "tor browser", "org.torproject.torbrowser", "zen", "app.zen-browser.zen", "sigmaos",
  "com.sigmaos.sigmaos.macos", "chatgpt atlas", "com.openai.atlas", "comet", "ai.perplexity.comet", "dia", "company.thebrowser.dia",
];
const TRADING = [
  "robinhood", "webull", "thinkorswim", "com.schwab.thinkorswim*", "tradingview", "com.tradingview.tradingviewapp*",
  "interactive brokers*", "trader workstation", "tws", "ibkr desktop", "etrade", "e*trade", "tastytrade", "com.tastytrade*",
  "coinbase", "binance", "kraken", "ledger live", "com.ledger.live*", "metatrader*", "ninjatrader*", "fidelity*",
  "charles schwab*", "td ameritrade*", "moomoo", "futu*", "trading212", "plus500", "etoro", "exodus", "com.exodus*",
];
const IDES = [
  "visual studio code*", "code", "code - insiders", "com.microsoft.vscode*", "vscodium", "com.vscodium*", "cursor", "com.todesktop.230313mzl4w4u92",
  "windsurf", "com.exafunction.windsurf*", "zed*", "dev.zed.zed*", "xcode*", "com.apple.dt.xcode*", "android studio*", "com.google.android.studio*",
  "intellij idea*", "pycharm*", "webstorm*", "phpstorm*", "goland*", "clion*", "rider*", "rubymine*", "datagrip*", "appcode*", "rustrover*",
  "fleet", "com.jetbrains.*", "sublime text*", "com.sublimetext*", "nova", "com.panic.nova", "bbedit", "com.barebones.bbedit",
  "textmate", "com.macromates.textmate*", "macvim", "org.vim.macvim", "emacs", "org.gnu.emacs", "eclipse*", "org.eclipse.*",
  "visual studio", "netbeans*", "atom", "com.github.atom", "kiro", "com.amazon.kiro*", "trae", "com.trae.*", "positron", "com.posit.positron*",
];
/** Reach across the whole Mac: the approval prompt carries an extra warning. */
const BROAD_REACH = [
  "finder", "com.apple.finder", "system settings", "com.apple.systempreferences", "system preferences",
  "activity monitor", "com.apple.activitymonitor", "disk utility", "com.apple.diskutility", "script editor", "com.apple.scripteditor2",
  "automator", "com.apple.automator", "shortcuts", "com.apple.shortcuts", "terminal", "com.apple.terminal",
];

function matches(app: string, list: readonly string[]): boolean {
  const normalized = normalizeComputerUseApp(app);
  const last = normalizeComputerUseApp(normalized.split("/").filter(Boolean).at(-1) ?? "");
  return [normalized, last].some((candidate) =>
    candidate.length > 0 && list.some((entry) => (entry.endsWith("*") ? candidate.startsWith(entry.slice(0, -1)) : candidate === entry)),
  );
}

/** The category of an app by name, path or bundle id. */
export function computerUseAppCategory(app: string): ComputerUseAppCategory {
  // A `pid:<n>` target names no app: Main judges it again from the resolved app's name and bundle id.
  if (normalizeComputerUseApp(app).startsWith("pid:")) return "other";
  if (matches(app, BROWSERS)) return "browser";
  if (matches(app, TRADING)) return "trading";
  if (isComputerUseTerminalApp(app)) return "terminal";
  if (matches(app, IDES)) return "ide";
  return "other";
}

export function computerUseAppTier(app: string): ComputerUseTier {
  switch (computerUseAppCategory(app)) {
    case "browser":
    case "trading":
      return "view";
    case "terminal":
    case "ide":
      return "click";
    default:
      return "full";
  }
}

/** Finder, terminals, System Settings and similar apps whose approval reaches far beyond one window. */
export function isComputerUseBroadReachApp(app: string): boolean {
  return matches(app, BROAD_REACH) || (isComputerUseTerminalApp(app) && !normalizeComputerUseApp(app).startsWith("pid:"));
}

/** Methods that put text or key presses into an app; a click-only app refuses them. */
const TEXT_ENTRY_METHODS: ReadonlySet<string> = new Set(["typeText", "pressKey", "setValue"]);

export function isComputerUseTextEntryMethod(method: string): boolean {
  return TEXT_ENTRY_METHODS.has(method);
}

/** Besides reading, a view-only app may be opened, waited for, moved to a display or made full screen (none sends input). */
const VIEW_ONLY_ALLOWED: ReadonlySet<string> = new Set(["openApp", "wait", "setFullScreen", "moveWindowToDisplay"]);

/** Whether `app` matches an entry of the Denied apps list (name or bundle id, case-insensitive). */
export function isComputerUseAppDenied(app: string, deniedApps: readonly string[] | undefined): boolean {
  const normalized = normalizeComputerUseApp(app);
  return normalized.length > 0 && (deniedApps ?? []).some((entry) => normalizeComputerUseApp(entry) === normalized);
}

export interface ComputerUseAppRefusal {
  code: "app_denied" | "app_view_only" | "app_click_only";
  message: string;
}

/** The methods of one command: a batch's actions, or the command itself. */
function methodsOf(command: { method: string; actions?: unknown }): string[] {
  if (command.method !== "batch") return [command.method];
  return Array.isArray(command.actions)
    ? (command.actions as Array<{ method?: unknown }>).map((action) => (typeof action?.method === "string" ? action.method : "unknown"))
    : ["unknown"];
}

/**
 * The refusal for `command` under the Denied apps list and the fixed tier of the app's category, or
 * null. Judged from the name the command gives; Main judges again from the resolved app.
 */
export function computerUseAppRefusal(
  command: { method: string; app?: string; actions?: unknown },
  deniedApps: readonly string[] | undefined,
): ComputerUseAppRefusal | null {
  const app = command.app;
  if (typeof app !== "string" || app.length === 0) return null;
  if (isComputerUseAppDenied(app, deniedApps)) {
    return {
      code: "app_denied",
      message: `${app} is in Settings > Computer Use > Denied apps, so Orvlet never looks at or controls it: nothing was sent and the user was not asked. Do not retry; continue another way.`,
    };
  }
  const tier = computerUseAppTier(app);
  const methods = methodsOf(command);
  if (tier === "view" && methods.some((method) => !VIEW_ONLY_ALLOWED.has(method) && !isComputerUseReadOnlyMethod(method))) {
    return {
      code: "app_view_only",
      message: `${app} is a ${computerUseAppCategory(app) === "trading" ? "trading app" : "browser"}, which Computer Use can only look at: no input was sent. Read it with computer_use_get_app_state or a screenshot${computerUseAppCategory(app) === "browser" ? ", or use Browser Use for web pages" : ""}.`,
    };
  }
  if (tier === "click" && methods.some((method) => isComputerUseTextEntryMethod(method))) {
    return {
      code: "app_click_only",
      message: `${app} is a ${computerUseAppCategory(app) === "ide" ? "code editor" : "terminal"}, which Computer Use can look at and click but not type into: no input was sent. Use the Bash or Edit tools instead.`,
    };
  }
  return null;
}
