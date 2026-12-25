// Safe mode (specs/safe-mode.md; ledger row 1650): one run of the app or a CLI session with every
// customization source off, so a broken customization can be found. Pure; nothing here changes a
// setting or a file.

/** Set to "1" by `orvlet --safe-mode` and by the desktop started in safe mode; read by the agent. */
export const SAFE_MODE_ENV = "ORVLET_SAFE_MODE";
/** The command-line switch of the CLI and of the desktop app. */
export const SAFE_MODE_ARG = "--safe-mode";

/**
 * Configured MCP servers and hooks that a safe-mode run does not start or run, named in the banner
 * (specs/safe-mode.md, "Banner"). Read from the user's and the project's Orvlet config files.
 */
export interface SafeModeConfiguredItems {
  readonly mcpServers: ReadonlyArray<{ readonly name: string; readonly source: "user" | "project" }>;
  readonly hooks: ReadonlyArray<{ readonly event: string; readonly count: number; readonly source: "user" | "project" }>;
}

/** The MCP server names and hook events of one parsed Orvlet `config.json`. Pure. */
export function safeModeItemsOfConfig(
  json: unknown,
  source: "user" | "project",
): { mcpServers: Array<SafeModeConfiguredItems["mcpServers"][number]>; hooks: Array<SafeModeConfiguredItems["hooks"][number]> } {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const root = record(json);
  const servers = record(record(root?.mcp)?.servers) ?? {};
  const events = record(record(root?.hooks)?.events) ?? {};
  return {
    mcpServers: Object.keys(servers)
      .slice(0, 50)
      .map((name) => ({ name: name.slice(0, 120), source })),
    hooks: Object.entries(events)
      .filter(([, matchers]) => Array.isArray(matchers) && matchers.length > 0)
      .slice(0, 50)
      .map(([event, matchers]) => ({
        event: event.slice(0, 80),
        count: (matchers as unknown[]).reduce<number>((total, matcher) => {
          const hooks = record(matcher)?.hooks;
          return total + (Array.isArray(hooks) ? hooks.length : 1);
        }, 0),
        source,
      })),
  };
}

/** What safe mode skips, in the order the banner lists it. */
export const SAFE_MODE_SKIPPED = [
  "extensions",
  "plugins",
  "hooks",
  "skills",
  "MCP servers",
  "custom instructions",
  "status scripts",
] as const;
export type SafeModeSkippedItem = (typeof SAFE_MODE_SKIPPED)[number];

export const SAFE_MODE_NOTICE =
  `Safe mode: ${SAFE_MODE_SKIPPED.join(", ")} are off for this run. No setting or file was changed; ` +
  "restart without safe mode to turn them back on.";

export interface SafeModeState {
  active: boolean;
  skipped: readonly SafeModeSkippedItem[];
}

export function isSafeModeEnv(env: Readonly<Record<string, string | undefined>> | undefined): boolean {
  return env?.[SAFE_MODE_ENV] === "1";
}

export function safeModeState(active: boolean): SafeModeState {
  return { active, skipped: active ? SAFE_MODE_SKIPPED : [] };
}

/** The arguments of a relaunch in (or out of) safe mode; every other argument is kept. */
export function safeModeRelaunchArgs(argv: readonly string[], enabled: boolean): string[] {
  const kept = argv.filter((arg) => arg !== SAFE_MODE_ARG);
  return enabled ? [...kept, SAFE_MODE_ARG] : kept;
}
