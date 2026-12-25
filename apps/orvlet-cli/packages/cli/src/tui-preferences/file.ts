// `~/.orvlet/cli/tui.json` (specs/tui.md, "The preferences file"): read and validate before the TUI
// starts, and change one key when a preference command saves. The CLI is the only writer. A file
// that is not valid is never used and never overwritten.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  tuiLeaderBindingsProblem,
  TUI_PET_NAMES,
  TUI_NOTIFICATION_METHODS,
  TUI_NOTIFICATION_WHEN,
  TUI_STATUS_LINE_ITEMS,
  TUI_LOOKS,
  TUI_SEASONAL_THEMES,
  TUI_COMMAND_OUTPUT_LEVELS,
  TUI_RECENT_MODELS_LIMIT,
  TUI_SCROLL_SPEED_MAX,
  TUI_SCROLL_SPEED_MIN,
  TUI_SYNTAX_THEMES,
  TUI_TERMINAL_TITLE_ITEMS,
  TUI_WARNINGS_DISMISSED_LIMIT,
  TUI_WARNINGS_KEPT_LIMIT,
  type TuiPreferencesInput,
} from "@orvlet/contracts";
import { z } from "zod";

export const TUI_PREFERENCES_FILE_LABEL = "~/.orvlet/cli/tui.json";

export const tuiStatusLineScriptSchema = z
  .tuple([z.string().min(1).max(4096)])
  .rest(z.string().max(4096))
  .refine((argv) => argv.length <= 32 && argv.every((arg) => !arg.includes("\0")), {
    message: "Use at most 32 arguments without NUL characters",
  })
  .refine((argv) => Buffer.byteLength(JSON.stringify(argv)) <= 16_384, {
    message: "The command must fit in 16 KiB",
  });

export const tuiPreferencesFileSchema = z
  .object({
    version: z.literal(1).optional(),
    statusLineScript: tuiStatusLineScriptSchema.nullable().optional(),
    statusLine: z
      .array(z.enum(TUI_STATUS_LINE_ITEMS))
      .max(TUI_STATUS_LINE_ITEMS.length)
      .refine((items) => new Set(items).size === items.length, {
        message: "statusLine lists an item twice",
      })
      .optional(),
    vimMode: z.boolean().optional(),
    terminalTitle: z
      .array(z.enum(TUI_TERMINAL_TITLE_ITEMS))
      .max(TUI_TERMINAL_TITLE_ITEMS.length)
      .refine((items) => new Set(items).size === items.length, {
        message: "terminalTitle lists an item twice",
      })
      .optional(),
    keymap: z.record(z.string().max(40), z.array(z.string().min(1).max(40)).max(8)).optional(),
    notifications: z
      .object({
        method: z.enum(TUI_NOTIFICATION_METHODS).optional(),
        when: z.enum(TUI_NOTIFICATION_WHEN).optional(),
      })
      .strict()
      .optional(),
    markdownGraphics: z.object({
      mode: z.enum(["auto", "off"]),
      browserExecutable: z.string().min(1).max(4096)
        .refine((path) => isAbsolute(path) && !path.includes("\0"), { message: "Use an absolute executable path without NUL" }).optional(),
    }).strict().optional(),
    syntaxTheme: z.enum(["auto", ...TUI_SYNTAX_THEMES]).optional(),
    // specs/tui-retro-look.md
    look: z.enum(TUI_LOOKS).optional(),
    seasonalTheme: z.enum(TUI_SEASONAL_THEMES).optional(),
    // specs/tui-v537-cli-refresh.md
    commandOutput: z.enum(TUI_COMMAND_OUTPUT_LEVELS).optional(),
    editorLastResponse: z.boolean().optional(),
    recentModels: z.array(z.string().min(1).max(300)).max(TUI_RECENT_MODELS_LIMIT).optional(),
    scrollSpeed: z.number().min(TUI_SCROLL_SPEED_MIN).max(TUI_SCROLL_SPEED_MAX).optional(),
    // specs/tui-v508-terminal-additions.md
    rawScrollback: z.boolean().optional(),
    screenReader: z.boolean().optional(),
    reducedMotion: z.boolean().optional(),
    // specs/tui-warnings-viewer.md: kept warnings survive restart; dismissed ids do not return.
    warnings: z
      .object({
        kept: z
          .array(
            z
              .object({
                id: z.string().min(1).max(200),
                severity: z.enum(["info", "warning"]),
                summary: z.string().min(1).max(500),
                detail: z.string().min(1).max(1000),
              })
              .strict(),
          )
          .max(TUI_WARNINGS_KEPT_LIMIT),
        dismissed: z.array(z.string().min(1).max(200)).max(TUI_WARNINGS_DISMISSED_LIMIT),
      })
      .strict()
      .optional(),
    leader: z
      .object({
        key: z.string().min(1).max(40).nullable(),
        bindings: z
          .record(z.string().max(8), z.string().min(1).max(220))
          .refine((bindings) => Object.keys(bindings).length <= 36, { message: "at most 36 bindings" }),
      })
      .strict()
      .superRefine((leader, context) => {
        const problem = tuiLeaderBindingsProblem(leader.bindings);
        if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: problem, path: ["bindings"] });
      })
      .optional(),
    pet: z
      .object({
        name: z.enum(TUI_PET_NAMES),
        spritePath: z
          .string()
          .min(1)
          .max(4096)
          .refine((path) => isAbsolute(path) && !path.includes("\0"), { message: "Use an absolute path without NUL" })
          .optional(),
      })
      .strict()
      .refine((pet) => pet.name !== "custom" || pet.spritePath !== undefined, {
        message: "a custom pet needs spritePath",
      })
      .optional(),
  })
  .passthrough();

export type TuiPreferencesRead =
  | { status: "ok"; preferences: TuiPreferencesInput; raw: Record<string, unknown> }
  | { status: "missing" }
  | { status: "invalid"; problem: string };

export function resolveTuiPreferencesPath(env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ".orvlet", "cli", "tui.json");
}

function toInput(parsed: z.infer<typeof tuiPreferencesFileSchema>): TuiPreferencesInput {
  return {
    ...(parsed.statusLineScript !== undefined ? { statusLineScript: parsed.statusLineScript } : {}),
    ...(parsed.statusLine ? { statusLine: parsed.statusLine } : {}),
    ...(parsed.terminalTitle ? { terminalTitle: parsed.terminalTitle } : {}),
    ...(parsed.vimMode !== undefined ? { vimMode: parsed.vimMode } : {}),
    ...(parsed.keymap ? { keymap: parsed.keymap } : {}),
    ...(parsed.notifications ? { notifications: parsed.notifications } : {}),
    ...(parsed.syntaxTheme ? { syntaxTheme: parsed.syntaxTheme } : {}),
    ...(parsed.look ? { look: parsed.look } : {}),
    ...(parsed.seasonalTheme ? { seasonalTheme: parsed.seasonalTheme } : {}),
    ...(parsed.commandOutput ? { commandOutput: parsed.commandOutput } : {}),
    ...(parsed.editorLastResponse !== undefined ? { editorLastResponse: parsed.editorLastResponse } : {}),
    ...(parsed.recentModels ? { recentModels: parsed.recentModels } : {}),
    ...(parsed.scrollSpeed !== undefined ? { scrollSpeed: parsed.scrollSpeed } : {}),
    ...(parsed.rawScrollback !== undefined ? { rawScrollback: parsed.rawScrollback } : {}),
    ...(parsed.screenReader !== undefined ? { screenReader: parsed.screenReader } : {}),
    ...(parsed.reducedMotion !== undefined ? { reducedMotion: parsed.reducedMotion } : {}),
    ...(parsed.leader ? { leader: parsed.leader } : {}),
    ...(parsed.pet ? { pet: parsed.pet } : {}),
    ...(parsed.warnings ? { warnings: parsed.warnings } : {}),
  };
}

export async function readTuiPreferences(path: string): Promise<TuiPreferencesRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return {
      status: "invalid",
      problem: `${TUI_PREFERENCES_FILE_LABEL} cannot be read; using defaults.`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return {
      status: "invalid",
      problem: `${TUI_PREFERENCES_FILE_LABEL} is invalid (not JSON); using defaults.`,
    };
  }
  const parsed = tuiPreferencesFileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "file";
    return {
      status: "invalid",
      problem: `${TUI_PREFERENCES_FILE_LABEL} is invalid (${where}: ${issue?.message ?? "unexpected value"}); using defaults.`,
    };
  }
  return {
    status: "ok",
    preferences: toInput(parsed.data),
    raw: parsed.data as Record<string, unknown>,
  };
}

export class TuiPreferencesWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TuiPreferencesWriteError";
  }
}

/** Sets the given keys, keeps every other key, and returns what the file now says. */
export async function updateTuiPreferences(
  path: string,
  changes: TuiPreferencesInput,
): Promise<TuiPreferencesInput> {
  const current = await readTuiPreferences(path);
  if (current.status === "invalid") {
    throw new TuiPreferencesWriteError(
      `Fix or remove ${TUI_PREFERENCES_FILE_LABEL} first; it was not changed.`,
    );
  }
  const raw = current.status === "ok" ? current.raw : {};
  const next = {
    ...raw,
    version: 1,
    ...changes,
    ...(changes.notifications
      ? {
          notifications: { ...(raw.notifications as object | undefined), ...changes.notifications },
        }
      : {}),
  };
  const checked = tuiPreferencesFileSchema.parse(next);
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    await writeFile(temporary, `${JSON.stringify(checked, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return toInput(checked);
}
