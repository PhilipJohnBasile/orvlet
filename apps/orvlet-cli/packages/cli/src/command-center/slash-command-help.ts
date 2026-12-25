import {
  BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES,
  type BuiltinOrvletSlashCommandHelpEntry,
} from "@orvlet/shared";

export type SlashCommandHelpEntry = BuiltinOrvletSlashCommandHelpEntry;

/** CLI-only inspection and terminal preferences; the desktop has separate owners. */
const CLI_ONLY_COMMAND_HELP_ENTRIES: readonly SlashCommandHelpEntry[] = [
  { name: "usage", summary: "Show local token, model and tool usage.", usage: "/usage [7d|30d|all]", details: ["Reads this computer's agent database without making a model request."] },
  { name: "export", summary: "Export this task as redacted Markdown or a task bundle.", usage: "/export [--format markdown|bundle] [path]", details: ["Creates a new file; never overwrites an existing file. Private shell rows are excluded."] },
  { name: "import", summary: "Import a conversation file as a new task.", usage: "/import <path>", details: ["TUI only. Accepts Orvlet task bundles, Claude Code JSONL and Codex JSONL. Cursor database access is not available."] },
  { name: "tasks", summary: "Create, rename, stop, list, open, archive, restore or delete tasks.", usage: "/tasks [--all] [--status active|archived|all] [--workspace <identity>] [text] | /tasks open|archive|unarchive <id> | /tasks delete <id> --confirm | /tasks new [title] | /tasks rename <id> <title> | /tasks stop [current-id]", details: ["Defaults to this local workspace. Opening requires the TUI; remote tasks are owned by their workspace window."] },
  {
    name: "config",
    summary: "Search and change terminal UI and history settings.",
    usage: "/config [list|<words>|<setting> [value]]",
    details: [
      "Without arguments, opens a searchable list of settings by category (Editing, Appearance, Transcript, Notifications, History, Status and title).",
      "/config <setting> <value> saves and applies the change at once; settings marked restart required take effect after the CLI restarts (history settings: for tasks started afterwards).",
      "/config list prints every setting and its value as text; /config <words> narrows the list. TUI only.",
    ],
  },
  {
    name: "permissions",
    summary: "Show or switch the permission profile without a picker.",
    usage: "/permissions [plan|build|edit|yolo]",
    details: [
      "Profiles are the /mode modes with descriptive aliases: plan (read-only), build (ask), edit (auto-edit), yolo (full-access).",
      "An unknown profile is answered with the valid ones; nothing changes.",
    ],
  },
  {
    name: "debug-config",
    summary: "Show redacted startup configuration values and their source layers.",
    usage: "/debug-config [key-prefix] [--json]",
    details: [
      "Read-only runtime-config snapshot. Provider settings, TUI preferences and later session choices have separate owners.",
    ],
  },
  {
    details: [
      "Without arguments, opens a picker. Items: workspace, model, status; off/default restores the saved title.",
      "Saved in ~/.orvlet/cli/tui.json. Requires a title-stack terminal (iTerm2, kitty, or xterm), outside tmux/screen.",
    ],
    name: "title",
    summary: "Choose terminal title fields or turn title updates off.",
    usage: "/title [items...|off|default]",
  },
  {
    details: [
      "Items: model, effort, mode, context, cost, branch. /statusline default restores model and effort and disables the script. /statusline script configures a trusted local executable with exact JSON argv.",
      "Saved in ~/.orvlet/cli/tui.json.",
    ],
    name: "statusline",
    summary: "Show or choose the items of the composer status line.",
    usage: "/statusline [items...|default]",
  },
  {
    details: [
      "Escape switches the input to normal mode; i, a, o and friends return to insert mode.",
      "Saved in ~/.orvlet/cli/tui.json.",
    ],
    name: "vim",
    summary: "Turn Vim mode for the input on or off.",
    usage: "/vim [on|off]",
  },
  {
    details: [
      "Without a name, opens a picker. auto follows the terminal's light or dark theme.",
      "Saved in ~/.orvlet/cli/tui.json.",
    ],
    name: "theme",
    summary: "Choose the syntax-highlight theme for code in diffs.",
    usage: "/theme [name]",
  },
  {
    details: [
      "retro (default): 90's BBS look with double-line frames, a blue status bar and a block banner.",
      "classic: the previous look that follows the terminal's colours. plain: ASCII only, terminal colours.",
      "Applies immediately. Saved in ~/.orvlet/cli/tui.json. orvlet --look <name> overrides it for one run.",
    ],
    name: "look",
    summary: "Choose the interface look: retro, classic or plain.",
    usage: "/look [retro|classic|plain]",
  },
  {
    details: [
      "Sent when a turn finishes or an approval waits, while the terminal is not focused.",
      "auto picks OSC 9, OSC 777, a macOS banner (Apple Terminal) or the bell for this terminal.",
      "macos posts a native macOS banner through osascript. Saved in ~/.orvlet/cli/tui.json.",
    ],
    name: "notifications",
    summary: "Show or choose how the terminal is notified.",
    usage: "/notifications [auto|osc9|osc777|bell|macos|off]",
  },
  {
    details: [
      "Plain text without Markdown, colours or boxes; mouse capture is off so the terminal's own selection copies the text.",
      "Saved in ~/.orvlet/cli/tui.json. The leader key followed by r toggles it for this session.",
    ],
    name: "raw",
    summary: "Turn raw scrollback mode on or off.",
    usage: "/raw [on|off]",
  },
  {
    details: [
      "Press the leader key (default Ctrl+X) and then a second key; a hint panel lists the bindings until Esc.",
      "Bindings run a TUI action or a /command. Conflicts with other keys are refused. Saved in ~/.orvlet/cli/tui.json.",
    ],
    name: "leader",
    summary: "Show or change the leader key and its bindings.",
    usage: "/leader [off|default|key <key>|bind <char> <action|/command>|unbind <char>]",
  },
  {
    details: [
      "A small pet in the footer shows whether a task is running, needs input or is done. Off by default.",
      "custom loads an ASCII or ANSI sprite JSON file. Hidden in narrow terminals; reducedMotion freezes it.",
    ],
    name: "pets",
    summary: "Choose the footer pet.",
    usage: "/pets [off|pip|moth|custom <path>]",
  },
  {
    details: [
      "Plain lines, numbered approvals and state in words, without boxes or animation. Also orvlet --screen-reader.",
      "Takes effect at the next start. Saved in ~/.orvlet/cli/tui.json.",
    ],
    name: "screen-reader",
    summary: "Turn screen-reader mode on or off for the next start.",
    usage: "/screen-reader [on|off]",
  },
  {
    details: [
      "Speech is recognized on this Mac by the Orvlet app's voice helper; nothing leaves the Mac. Off until /voice on; /voice allow asks macOS for the microphone.",
      "/voice puts one utterance into the draft; /voice send sends it like typed text (a steering message while a turn runs). Listening stops after a pause.",
    ],
    name: "voice",
    summary: "Dictate a prompt or a steering message.",
    usage: "/voice [on|off|allow|send]",
  },
];

export const SLASH_COMMAND_HELP_ENTRIES: readonly SlashCommandHelpEntry[] = [
  ...BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES,
  ...CLI_ONLY_COMMAND_HELP_ENTRIES,
];
