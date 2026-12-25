// Shared `--cwd` parsing for light commands (specs/headless-cli.md). Kept apart from the dispatch
// table so a command module can use it without importing back into light-commands.
import { resolveCliCwd } from "./cwd.js";

/** Removes `--cwd <path>` / `--cwd=<path>` (before any `--`) and resolves it. */
export function extractCwdOption(
  argv: readonly string[],
  cwd: () => string,
): { argv: string[]; cwd: string } {
  const rest: string[] = [];
  let requested: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--") {
      rest.push(...argv.slice(index));
      break;
    }
    if (arg === "--cwd") {
      requested = argv[index + 1] ?? "";
      index += 1;
    } else if (arg.startsWith("--cwd=")) {
      requested = arg.slice("--cwd=".length);
    } else {
      rest.push(arg);
    }
  }
  return { argv: rest, cwd: resolveCliCwd({ cwd, requestedCwd: requested }) };
}

