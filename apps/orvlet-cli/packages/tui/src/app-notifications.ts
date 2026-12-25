// Terminal notifications (specs/tui.md, "Notifications"): which escape sequence the terminal gets
// (or whether a native macOS banner is posted) when a turn finishes or an approval starts waiting,
// and whether to send one at all. The text is fixed and never carries conversation content. Pure.
import type { TuiNotificationMethod, TuiNotificationWhen } from "./app-preferences.js";

export type TuiTerminalFocus = "focused" | "blurred" | "unknown";
export type TuiNotificationKind = "turn-finished" | "approval-needed";
export type TuiConcreteNotificationMethod = "osc9" | "osc777" | "bell" | "macos" | "off";

export interface TuiTerminalEnv {
  TERM?: string;
  /** Colour depth inputs (specs/tui-retro-look.md, "Colour depth"). */
  COLORTERM?: string;
  NO_COLOR?: string;
  ORVLET_TUI_COLORS?: string;
  TERM_PROGRAM?: string;
  TMUX?: string;
  STY?: string;
  SSH_CONNECTION?: string;
  SSH_TTY?: string;
  KITTY_WINDOW_ID?: string;
}

export interface TuiNotificationCapabilities {
  /** The CLI can post native macOS notifications (it runs on macOS; banners go through osascript). */
  macos?: boolean;
}

const MESSAGES: Record<TuiNotificationKind, string> = {
  "turn-finished": "Orvlet: the turn finished.",
  "approval-needed": "Orvlet: approval needed.",
};

export function resolveTuiNotificationMethod(
  method: TuiNotificationMethod,
  env: TuiTerminalEnv,
  capabilities: TuiNotificationCapabilities = {},
): TuiConcreteNotificationMethod {
  if (method === "macos") return capabilities.macos ? "macos" : "bell";
  if (method !== "auto") return method;
  if (env.TMUX || env.STY) return "bell";
  // Over SSH a banner would appear on the machine running the CLI, not in front of the user.
  if (env.SSH_CONNECTION || env.SSH_TTY) return "bell";
  const program = env.TERM_PROGRAM ?? "";
  // Apple Terminal understands neither OSC 9 nor OSC 777; only a native banner reaches the user.
  if (program === "Apple_Terminal" && capabilities.macos) return "macos";
  const term = (env.TERM ?? "").toLowerCase();
  if (["iTerm.app", "WezTerm", "ghostty"].includes(program) || term.includes("kitty") || term.includes("ghostty")) {
    return "osc9";
  }
  if (term.startsWith("foot") || term.startsWith("rxvt")) return "osc777";
  return "bell";
}

/** Never lets a control character into the notification text. */
function sanitize(text: string): string {
  return [...text]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) || char === ";" ? " " : char;
    })
    .join("");
}

/** The fixed notification text, for terminal sequences and native banners alike. */
export function tuiNotificationText(kind: TuiNotificationKind): string {
  return sanitize(MESSAGES[kind]);
}

/** The terminal bytes for a method; `macos` is posted natively, so it writes nothing here. */
export function tuiNotificationSequence(method: TuiConcreteNotificationMethod, kind: TuiNotificationKind): string {
  const text = sanitize(MESSAGES[kind]);
  switch (method) {
    case "osc9":
      return `\u001b]9;${text}\u0007`;
    case "osc777":
      return `\u001b]777;notify;Orvlet;${text}\u0007`;
    case "bell":
      return "\u0007";
    case "macos":
    case "off":
      return "";
  }
}

/** One notification for a queue of approvals: when the first one appears. */
export function tuiApprovalNotification(previousWaiting: number, nextWaiting: number): TuiNotificationKind | undefined {
  return previousWaiting === 0 && nextWaiting > 0 ? "approval-needed" : undefined;
}

/** A turn whose result arrived notifies, unless the user interrupted it. */
export function tuiTurnEndNotification(interrupted: boolean): TuiNotificationKind | undefined {
  return interrupted ? undefined : "turn-finished";
}

export function shouldSendTuiNotification(when: TuiNotificationWhen, focus: TuiTerminalFocus): boolean {
  return when === "always" || focus === "blurred";
}
