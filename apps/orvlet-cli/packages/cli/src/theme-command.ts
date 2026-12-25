// `orvlet theme show | set <id|file.json> | clear` (specs/project-theme-cli.md): the app theme,
// changed in the running app through the local MCP bridge. A theme file is validated here with the
// same rules as Settings → Appearance before anything is sent, and the app rolls the change back if
// its settings write fails.
import { readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { COLOR_THEME_IDS, USER_THEME_MAX_BYTES, validateUserColorTheme } from "@orvlet/shared/color-themes";
import { bridgeCall, bridgeErrorMessage, parseBridgeCliArgs, type BridgeCliContext } from "./bridge-cli.js";

export const THEME_USAGE = [
  "Usage: orvlet theme show                     Print the active theme and the installed custom theme",
  "       orvlet theme set <id|file.json>       Use a built-in theme id, or validate and install a theme file",
  "       orvlet theme clear                    Back to the default theme",
  "Options: --id <name> (name for an installed file), --json, --bridge-file <path>",
  "",
  "Talks to the running Orvlet app through Settings → MCP → Use Orvlet from other apps.",
  "",
].join("\n");

export async function runThemeCommand(context: BridgeCliContext): Promise<number> {
  const parsed = parseBridgeCliArgs(context.argv, ["--id"]);
  const [action, ...args] = parsed.positionals;
  if (parsed.help || (parsed.error === undefined && !action)) {
    context.stdout.write(THEME_USAGE);
    return parsed.help ? 0 : 1;
  }
  const fail = (message: string, usage = false): number => {
    if (parsed.json) context.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else context.stderr.write(`${message}\n${usage ? `\n${THEME_USAGE}` : ""}`);
    return 1;
  };
  if (parsed.error) return fail(parsed.error, true);
  const cwd = context.cwd?.() ?? process.cwd();
  const describe = (state: { colorTheme: string; customThemeName?: string; slotOverrides: boolean }) =>
    `Theme: ${state.colorTheme}${state.colorTheme === "custom" && state.customThemeName ? ` (${state.customThemeName})` : ""}` +
    `${state.slotOverrides ? "\nA per-appearance theme is configured in Settings and still applies in its slot." : ""}`;
  try {
    if (action === "show" && args.length === 0) {
      const state = await bridgeCall(context, parsed, "orvlet theme", "theme.read", {});
      context.stdout.write(
        parsed.json
          ? `${JSON.stringify({ ok: true, ...state })}\n`
          : `${describe(state)}\nInstalled custom theme: ${state.customThemeName ?? "none"}\nAvailable: ${state.available.join(", ")}\n`,
      );
      return 0;
    }
    if (action === "clear" && args.length === 0) {
      const state = await bridgeCall(context, parsed, "orvlet theme", "theme.clear", {});
      context.stdout.write(parsed.json ? `${JSON.stringify({ ok: true, ...state })}\n` : `${describe(state)}\n`);
      return 0;
    }
    if (action === "set" && args.length === 1) {
      const arg = args[0] as string;
      const file = resolve(cwd, arg);
      const isFile = extname(arg).toLowerCase() === ".json" || (await stat(file).then((info) => info.isFile(), () => false));
      let params: Parameters<typeof bridgeCall<"theme.set">>[4];
      if (isFile) {
        const info = await stat(file).catch(() => null);
        if (!info?.isFile()) return fail(`Cannot read the theme file ${arg}.`);
        if (info.size > USER_THEME_MAX_BYTES) return fail("The theme file is larger than 64 KiB.");
        const text = await readFile(file, "utf8").catch(() => null);
        if (text === null) return fail(`Cannot read the theme file ${arg}.`);
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch {
          return fail("The theme file is not valid JSON.");
        }
        // The installed name is --id, else the file's own name, else the file name.
        const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
        const checked = validateUserColorTheme({ ...record, name: parsed.values.id ?? record.name ?? basename(arg, extname(arg)) });
        if (!checked.ok) return fail(`Invalid theme: ${checked.error}`);
        params = { custom: checked.theme };
      } else {
        if (parsed.values.id !== undefined) return fail("--id names an installed theme file; it does not apply to a built-in theme id.");
        if (arg === "custom" || !COLOR_THEME_IDS.includes(arg as (typeof COLOR_THEME_IDS)[number])) {
          return fail(`Unknown theme id: ${arg}. Run \`orvlet theme show\` for the available ids.`);
        }
        params = { builtIn: arg };
      }
      const state = await bridgeCall(context, parsed, "orvlet theme", "theme.set", params);
      context.stdout.write(parsed.json ? `${JSON.stringify({ ok: true, ...state })}\n` : `${describe(state)}\n`);
      return 0;
    }
    return fail(`Unknown theme command: ${parsed.positionals.join(" ")}`, true);
  } catch (error) {
    return fail(bridgeErrorMessage(error));
  }
}
