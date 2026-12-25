// Read-only checks for sed and uniq (specs/agent-profiles.md): a script or operand that can write a
// file or run a command makes the command ask instead of running as read-only.
export function isSedInPlaceOption(word: string): boolean {
  return word.startsWith("-i") || word === "--in-place" || word.startsWith("--in-place=");
}

export function sedCommandIsDangerous(_commandText: string, args: readonly string[]): boolean {
  let firstScriptSeen = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!arg) continue;
    if (isSedInPlaceOption(arg)) return true;
    if (arg === "-e" || arg === "--expression") {
      index += 1;
      if (sedScriptWritesToFile(args[index] ?? "")) return true;
      continue;
    }
    if (arg.startsWith("--expression=")) {
      if (sedScriptWritesToFile(arg.slice("--expression=".length))) return true;
      continue;
    }
    if (arg === "-l" || arg === "--line-length") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--line-length=")) continue;
    if (arg === "--") {
      const script = args[index + 1] ?? "";
      return sedScriptWritesToFile(script);
    }
    if (!arg.startsWith("-") && !firstScriptSeen) {
      firstScriptSeen = true;
      if (sedScriptWritesToFile(arg)) return true;
    }
  }
  return false;
}

/** `uniq INPUT OUTPUT` writes OUTPUT, so a second operand is a write. */
export function uniqCommandIsDangerous(_commandText: string, args: readonly string[]): boolean {
  const valueOptions = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);
  let operands = 0;
  let onlyOperands = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (!onlyOperands && arg === "--") {
      onlyOperands = true;
      continue;
    }
    if (!onlyOperands && arg.startsWith("-") && arg !== "-") {
      if (valueOptions.has(arg)) index += 1;
      continue;
    }
    operands += 1;
  }
  return operands > 1;
}

/** sed commands that only read input or change what is printed. */
const SED_READ_ONLY_COMMANDS = new Set([
  "p", "P", "d", "D", "n", "N", "g", "G", "h", "H", "x", "l", "=", "q", "Q", "z", "F", "{", "}",
]);

/**
 * Whether a sed script can write a file or run a command: the `w`/`W` commands, the `e` command
 * and the `w`/`e` flags of `s`, after any address (`/re/w file`, `s/a/b/w file`, `1e id`). The
 * script is parsed command by command; anything this parser does not recognise counts as a write,
 * so the command asks instead of running as read-only.
 */
function sedScriptWritesToFile(script: string): boolean {
  let index = 0;
  const length = script.length;
  const skipBlank = () => {
    while (index < length && /[\s;]/.test(script[index]!)) index += 1;
  };
  // Reads a delimited part (`/re/`, the pieces of `s` and `y`); false when it is not closed.
  const readDelimited = (delimiter: string): boolean => {
    while (index < length) {
      const char = script[index]!;
      if (char === "\\") {
        index += 2;
        continue;
      }
      index += 1;
      if (char === delimiter) return true;
      if (char === "\n") return false;
    }
    return false;
  };
  const skipAddress = (): boolean => {
    const char = script[index];
    if (char === "/") {
      index += 1;
      return readDelimited("/");
    }
    if (char === "\\") {
      const delimiter = script[index + 1];
      if (!delimiter || delimiter === "\n") return false;
      index += 2;
      return readDelimited(delimiter);
    }
    while (index < length && /[0-9$~+]/.test(script[index]!)) index += 1;
    return true;
  };
  const skipToCommandEnd = () => {
    while (index < length && script[index] !== ";" && script[index] !== "\n" && script[index] !== "}") {
      index += 1;
    }
  };

  for (let guard = 0; guard < 10_000; guard += 1) {
    skipBlank();
    if (index >= length) return false;
    if (!skipAddress()) return true;
    while (script[index] === " " || script[index] === "\t") index += 1;
    if (script[index] === ",") {
      index += 1;
      if (!skipAddress()) return true;
    }
    while (script[index] === " " || script[index] === "\t" || script[index] === "!") index += 1;
    const command = script[index];
    if (command === undefined) return false;
    index += 1;
    if (command === "s" || command === "y") {
      const delimiter = script[index];
      if (!delimiter || delimiter === "\n" || delimiter === "\\") return true;
      index += 1;
      if (!readDelimited(delimiter) || !readDelimited(delimiter)) return true;
      if (command === "s") {
        while (index < length && /[0-9gpiImM]/.test(script[index]!)) index += 1;
        // Remaining flags (w file, e) or anything unexpected.
        const rest = script[index];
        if (rest !== undefined && rest !== ";" && rest !== "\n" && rest !== "}" && !/\s/.test(rest)) {
          return true;
        }
      }
      continue;
    }
    if (command === "w" || command === "W" || command === "e") return true;
    if (command === "#") {
      while (index < length && script[index] !== "\n") index += 1;
      continue;
    }
    if (command === "a" || command === "i" || command === "c") {
      // Text to the end of the line (continued with a trailing backslash).
      while (index < length && script[index] !== "\n") index += script[index] === "\\" ? 2 : 1;
      continue;
    }
    if (command === "r" || command === "R" || command === "b" || command === "t" || command === "T" || command === ":") {
      skipToCommandEnd();
      continue;
    }
    if (SED_READ_ONLY_COMMANDS.has(command)) {
      if (command === "q" || command === "Q" || command === "l") {
        while (index < length && /[\s0-9]/.test(script[index]!) && script[index] !== "\n") index += 1;
      }
      continue;
    }
    return true;
  }
  return true;
}
