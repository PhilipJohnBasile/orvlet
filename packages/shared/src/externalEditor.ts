/**
 * External editor for the composer draft (specs/external-editor.md): which command to run. Pure,
 * so Main and the tests share one decision. Running the command lives in
 * `@orvlet/services` (`externalEditorSession.ts`) and Main (`externalEditor.ts`).
 */

export interface ExternalEditorCommand {
  /** Program to execute (no shell). */
  command: string;
  /** Arguments before the file path. */
  args: string[];
  /** Short name for messages and logs. */
  label: string;
  source: "VISUAL" | "EDITOR" | "preferred";
}

export type ExternalEditorResolution =
  | { ok: true; editor: ExternalEditorCommand }
  | { ok: false; hint: string };

export type ExternalEditorResult =
  | { status: "edited"; text: string; editorLabel: string }
  | { status: "unchanged"; editorLabel: string }
  | { status: "no-editor"; hint: string }
  | { status: "busy" }
  | { status: "failed"; message: string };

export const EXTERNAL_EDITOR_NO_EDITOR_HINT =
  "No external editor is set. Set VISUAL or EDITOR to a command that waits (for example `code --wait`), or choose VS Code, Cursor, Zed or Sublime Text in Open in.";

export const EXTERNAL_EDITOR_TERMINAL_EDITOR_HINT =
  "Terminal editors such as vim or nano need a terminal window. Set VISUAL to an editor that opens its own window and waits (for example `code --wait`).";

/** Editors of the **Open in** list that can wait until the file is closed. */
export const WAITING_EDITOR_COMMANDS: Readonly<
  Record<string, { command: string; args: string[]; label: string; bundleRelativeCommand?: string }>
> = {
  vscode: {
    command: "code",
    args: ["--wait"],
    label: "VS Code",
    bundleRelativeCommand: "Contents/Resources/app/bin/code",
  },
  "vscode-insiders": {
    command: "code-insiders",
    args: ["--wait"],
    label: "VS Code Insiders",
    bundleRelativeCommand: "Contents/Resources/app/bin/code-insiders",
  },
  cursor: {
    command: "cursor",
    args: ["--wait"],
    label: "Cursor",
    bundleRelativeCommand: "Contents/Resources/app/bin/cursor",
  },
  zed: { command: "zed", args: ["--wait"], label: "Zed", bundleRelativeCommand: "Contents/MacOS/cli" },
  sublime: {
    command: "subl",
    args: ["--wait"],
    label: "Sublime Text",
    bundleRelativeCommand: "Contents/SharedSupport/bin/subl",
  },
};

const TERMINAL_EDITORS = new Set([
  "vi",
  "vim",
  "nvim",
  "nano",
  "pico",
  "micro",
  "hx",
  "helix",
  "kak",
  "joe",
  "ne",
  "mg",
  "ed",
  "ex",
  "view",
  "rvim",
]);

/**
 * Splits an editor variable like a shell word list: whitespace separates words, single quotes are
 * literal, double quotes allow `\"` and `\\`, a backslash outside quotes escapes the next
 * character. No expansion. Returns null for an unterminated quote.
 */
export function splitEditorCommand(value: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && (value[index + 1] === '"' || value[index + 1] === "\\")) {
        current += value[index + 1];
        index += 1;
      } else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if (char === "\\" && index + 1 < value.length) {
      current += value[index + 1];
      index += 1;
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (inWord) {
        words.push(current);
        current = "";
        inWord = false;
      }
      continue;
    }
    current += char;
    inWord = true;
  }
  if (quote) return null;
  if (inWord) words.push(current);
  return words;
}

function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/** Whether a split editor command is a terminal-only editor that cannot run without a terminal. */
export function isTerminalOnlyEditor(words: readonly string[]): boolean {
  const program = basename(words[0] ?? "").toLowerCase();
  if (TERMINAL_EDITORS.has(program)) return true;
  if (program === "emacs") {
    // `emacs` from a GUI app opens a window only with an explicit display flag; -nw / -t force the terminal.
    return !words.some((word) => word === "--display" || word.startsWith("--display="));
  }
  if (program === "emacsclient") {
    return !words.some((word) => word === "-c" || word === "--create-frame");
  }
  return false;
}

export interface ExternalEditorResolutionInput {
  env: Readonly<Record<string, string | undefined>>;
  preferredEditorId?: string | null;
  /** Resolves a preferred editor's CLI to an executable path, or null when it is not installed. */
  resolvePreferredCommand?: (editorId: string) => string | null;
}

export function resolveExternalEditorCommand(input: ExternalEditorResolutionInput): ExternalEditorResolution {
  let skippedTerminalEditor = false;
  for (const source of ["VISUAL", "EDITOR"] as const) {
    const raw = input.env[source]?.trim();
    if (!raw) continue;
    const words = splitEditorCommand(raw);
    if (!words || words.length === 0 || !words[0]) continue;
    if (isTerminalOnlyEditor(words)) {
      skippedTerminalEditor = true;
      continue;
    }
    return {
      ok: true,
      editor: { command: words[0], args: words.slice(1), label: basename(words[0]), source },
    };
  }

  const preferredId = input.preferredEditorId?.trim();
  const preferred = preferredId ? WAITING_EDITOR_COMMANDS[preferredId] : undefined;
  if (preferredId && preferred) {
    const commandPath = input.resolvePreferredCommand?.(preferredId) ?? null;
    if (commandPath) {
      return {
        ok: true,
        editor: { command: commandPath, args: [...preferred.args], label: preferred.label, source: "preferred" },
      };
    }
  }

  return {
    ok: false,
    hint: skippedTerminalEditor ? EXTERNAL_EDITOR_TERMINAL_EDITOR_HINT : EXTERNAL_EDITOR_NO_EDITOR_HINT,
  };
}
