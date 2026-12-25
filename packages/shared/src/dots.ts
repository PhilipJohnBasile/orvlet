/**
 * Bot (specs/dots.md): one named personal agent with the user's goals, standards, voice and
 * learned preferences, and optional read-only proactive research. Shared by the agent runtime
 * (which resolves the bot profiles), the Host (which writes the settings file and the research
 * automation) and the renderer (which shows and edits them).
 *
 * This module is pure: no file system or process access, so it is safe in every environment.
 */
import { z } from "zod";
import { APP_CONTROL_TOOL_NAMES } from "./app-control-tool-registry.js";

export const DOT_SETTINGS_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine where the agent runs. */
export const DOT_SETTINGS_FILE_NAME = "dot.json";

/** Path segments below the user's home folder. */
export const DOT_SETTINGS_PATH_SEGMENTS = [".orvlet", "cli", DOT_SETTINGS_FILE_NAME] as const;

/** Main-agent profile ids of the bot (specs/agent-profiles.md, specs/dots.md). */
export const DOT_MAIN_AGENT_PROFILE_ID = "dot";
export const DOT_RESEARCH_AGENT_PROFILE_ID = "dot-research";

export const DOT_NAME_MAX_LENGTH = 40;
export const DOT_ABOUT_MAX_LENGTH = 2_000;
/** All goals together (specs/dots.md, "Instructions and their size"). */
export const DOT_GOALS_TOTAL_MAX_LENGTH = 2_000;
/** Preferences used in the instructions; the newest that fit are used. */
export const DOT_PREFERENCES_BUDGET = 1_500;
/** The cap of every main-agent profile's instructions (MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS). */
export const DOT_INSTRUCTIONS_MAX_CHARS = 8_000;
export const DOT_GOALS_MAX = 20;
export const DOT_PREFERENCES_MAX = 50;
export const DOT_ITEM_MAX_LENGTH = 500;
export const DOT_RESEARCH_MIN_HOURS = 1;
export const DOT_RESEARCH_MAX_HOURS = 168;
export const DOT_RESEARCH_DEFAULT_HOURS = 24;
/** Scheduled research waits until the user has been away this long (specs/dots.md). */
export const DOT_RESEARCH_DEFAULT_IDLE_MINUTES = 5;
export const DOT_RESEARCH_MAX_IDLE_MINUTES = 120;
/** A deferred research run is tried again this much later. */
export const DOT_RESEARCH_DEFER_MS = 5 * 60_000;
/** Model steps with tools in one research turn; then one tool-free step reports (specs/dots.md). */
export const DOT_RESEARCH_MAX_TOOL_STEPS = 30;

const itemIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const itemTextSchema = z.string().trim().min(1).max(DOT_ITEM_MAX_LENGTH);
const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(DOT_NAME_MAX_LENGTH)
  // No control characters: the name is placed into instructions and titles.
  .refine(
    (value) => [...value].every((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f),
    "The name contains control characters.",
  );
const intervalHoursSchema = z.number().int().min(DOT_RESEARCH_MIN_HOURS).max(DOT_RESEARCH_MAX_HOURS);

const GOALS_TOO_LONG = `Goals may use at most ${DOT_GOALS_TOTAL_MAX_LENGTH} characters together.`;

/** Characters the goals use together (the Settings counter uses the same count). */
export function goalsLength(goals: readonly string[]): number {
  return goals.reduce((sum, goal) => sum + goal.trim().length, 0);
}

export const dotGoalSchema = z.object({ id: itemIdSchema, text: itemTextSchema }).strict();
export type DotGoal = z.infer<typeof dotGoalSchema>;

export const dotPreferenceSchema = z
  .object({ id: itemIdSchema, text: itemTextSchema, createdAt: z.number().int().nonnegative() })
  .strict();
export type DotPreference = z.infer<typeof dotPreferenceSchema>;

export const dotResearchSettingsSchema = z
  .object({
    enabled: z.boolean(),
    intervalHours: intervalHoursSchema,
    allowWeb: z.boolean(),
    /** Other tasks and the Apple connectors; absent means off (specs/dots.md). */
    allowPersonalData: z.boolean().optional(),
    /**
     * Minutes without keyboard or mouse input before a scheduled run starts (specs/dots.md, "Only
     * while you are away"); absent means DOT_RESEARCH_DEFAULT_IDLE_MINUTES, 0 waits only for
     * running tasks.
     */
    idleMinutes: z.number().int().min(0).max(DOT_RESEARCH_MAX_IDLE_MINUTES).optional(),
    /** The research automation; written by the Host service only. */
    automationId: z.string().min(1).max(200).optional(),
  })
  .strict();
export type DotResearchSettings = z.infer<typeof dotResearchSettingsSchema>;

export const dotSettingsSchema = z
  .object({
    version: z.literal(DOT_SETTINGS_VERSION),
    enabled: z.boolean(),
    name: nameSchema,
    about: z.string().trim().max(DOT_ABOUT_MAX_LENGTH),
    goals: z
      .array(dotGoalSchema)
      .max(DOT_GOALS_MAX)
      .refine((goals) => goalsLength(goals.map((goal) => goal.text)) <= DOT_GOALS_TOTAL_MAX_LENGTH, GOALS_TOO_LONG),
    preferences: z.array(dotPreferenceSchema).max(DOT_PREFERENCES_MAX),
    paused: z.boolean(),
    research: dotResearchSettingsSchema,
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type DotSettings = z.infer<typeof dotSettingsSchema>;

/** Renderer → Host: the bot's identity, goals and on/off. The Host validates it again. */
export const dotProfileUpdateSchema = z
  .object({
    enabled: z.boolean(),
    name: nameSchema,
    about: z.string().trim().max(DOT_ABOUT_MAX_LENGTH),
    goals: z
      .array(itemTextSchema)
      .max(DOT_GOALS_MAX)
      .refine((goals) => goalsLength(goals) <= DOT_GOALS_TOTAL_MAX_LENGTH, GOALS_TOO_LONG),
  })
  .strict();
export type DotProfileUpdate = z.infer<typeof dotProfileUpdateSchema>;

/** Renderer → Host: proactive research settings. */
export const dotResearchUpdateSchema = z
  .object({
    enabled: z.boolean(),
    intervalHours: intervalHoursSchema,
    allowWeb: z.boolean(),
    allowPersonalData: z.boolean().optional(),
    idleMinutes: z.number().int().min(0).max(DOT_RESEARCH_MAX_IDLE_MINUTES).optional(),
  })
  .strict();
export type DotResearchUpdate = z.infer<typeof dotResearchUpdateSchema>;

export const dotFeedbackSchema = z.object({ text: itemTextSchema }).strict();

/** One entry of the Activity section: a research run. */
export interface DotActivityEntry {
  runId: string;
  trigger: string;
  createdAt: number;
  updatedAt: number;
  dispatchStatus: string;
  outcome?: string;
  error?: string;
  /** The run's task, when it was created. */
  taskId?: string;
}

export interface DotResearchState {
  automationId?: string;
  /** The automation is enabled in the scheduler. */
  scheduled: boolean;
  nextRunAt?: number;
  lastRunAt?: number;
  /** The automation id in the file names no automation any more. */
  missing?: boolean;
}

export interface DotView {
  filePath: string;
  /** Null when no bot is set up (no file). */
  settings: DotSettings | null;
  /** Present when the file exists but cannot be read or is invalid. */
  error?: string;
  research: DotResearchState;
  /** Where research runs: Orvlet's own workspace ("No project"). */
  researchWorkspacePath: string;
}

export type ParseDotSettingsResult =
  | { ok: true; settings: DotSettings | null }
  | { ok: false; error: string };

export function parseDotSettingsText(text: string | undefined): ParseDotSettingsResult {
  if (text === undefined || text.trim().length === 0) return { ok: true, settings: null };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: `The bot settings file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = dotSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "<root>";
    return {
      ok: false,
      error: `The bot settings file is invalid at ${path}: ${issue?.message ?? "unknown error"}`,
    };
  }
  return { ok: true, settings: parsed.data };
}

export function serializeDotSettings(settings: DotSettings): string {
  return `${JSON.stringify(dotSettingsSchema.parse(settings), null, 2)}\n`;
}

/** Refusal messages of the bot profiles (specs/dots.md, "Profiles"). */
export const DOT_NOT_SET_UP_ERROR = "Your bot is not set up. Set it up in Settings → Bot.";
export const DOT_UNREADABLE_ERROR = "Your bot's settings could not be read.";
export const DOT_OFF_ERROR = "Your bot is turned off.";
export const DOT_PAUSED_ERROR = "Your bot is paused.";
export const DOT_RESEARCH_OFF_ERROR = "Proactive research is turned off.";

/** The only app-control tools research can be offered, and only with `research.allowPersonalData`. */
const DOT_RESEARCH_PERSONAL_DATA_APP_CONTROL_TOOL_NAMES: readonly string[] = [
  APP_CONTROL_TOOL_NAMES.listTasks,
  APP_CONTROL_TOOL_NAMES.getSettings,
  APP_CONTROL_TOOL_NAMES.storageUsage,
];

/**
 * Tools a research run is never offered, on top of the Reviewer's hidden tools. The read-only gate
 * of the permission service denies every other non-read-only call; this list is defense in depth.
 */
export const DOT_RESEARCH_HIDDEN_TOOL_NAMES: readonly string[] = [
  "AskUserQuestion",
  "RequestPermissions",
  "SendMessage",
  "TeamBoard",
  "TeamChannel",
  "TeamDispatch",
  "TeamElect",
  "TerminalStart",
  "TerminalWrite",
  "TerminalClose",
  "PluginManager",
  "GenerateImage",
  "CreateDocument",
  "EditDocumentElements",
  "MemoryRetain",
  "MemoryEdit",
  "MemoryReflect",
  "SuggestTask",
  "DismissSuggestedTask",
  "lsp_rename",
  "ResolveConflicts",
  "Debug",
  "mcp__node_repl__js",
  "AndroidEmulator",
  // Seen offered in a real research run (Electron check, 2026-09-30): code execution, routines,
  // the simulator, private screen and terminal content, baselines and Orvlet app control.
  "RunCode",
  "SaveRoutine",
  "RunRoutine",
  "IosSimulator",
  "ChronicleSearch",
  "UserTerminalRead",
  "TerminalRead",
  "security_baseline",
  // Findings ledger writes, sandboxed reproduction runs and the user's reviews
  // (specs/security-finding-validation.md).
  "security_finding",
  "security_validate",
  "security_review",
  "security_report",
  "security_hardening",
  "security_export",
  "ContextRewind",
  "EvalWorkflowSnippet",
  "ResolveWorkflowQuestion",
  // Every Orvlet app-control tool, from the registry so a tool added later is hidden as well. The
  // three read tools named in DOT_RESEARCH_PERSONAL_DATA_TOOL_NAMES are offered back only with
  // `research.allowPersonalData`.
  ...Object.values(APP_CONTROL_TOOL_NAMES).filter(
    (name) => !DOT_RESEARCH_PERSONAL_DATA_APP_CONTROL_TOOL_NAMES.includes(name),
  ),
];

/** Other tasks and Orvlet's settings, offered to research only with `research.allowPersonalData`. */
export const DOT_RESEARCH_PERSONAL_DATA_TOOL_NAMES: readonly string[] = [
  "SearchSessions",
  "ReadSessionContext",
  ...DOT_RESEARCH_PERSONAL_DATA_APP_CONTROL_TOOL_NAMES,
];

/** Built-in MCP servers research never uses, and the Apple connectors unless personal data is allowed. */
export function dotResearchHiddenBuiltInServers(research: Pick<DotResearchSettings, "allowPersonalData">): string[] {
  return research.allowPersonalData === true ? ["node_repl"] : ["node_repl", "apple_data"];
}

/** Web tools, offered to research only when the user allowed web research. */
export const DOT_RESEARCH_WEB_TOOL_NAMES: readonly string[] = ["WebSearch", "WebFetch"];

function bulletList(items: readonly string[]): string {
  return items.map((item) => `- ${item.replace(/\s+/gu, " ").trim()}`).join("\n");
}

/** Always first: never cut, whatever the user wrote (specs/dots.md, "Instructions and their size"). */
const DOT_SAFETY_GUIDANCE =
  "Ask before anything that affects the user's accounts, sends messages or shares information. Never handle passwords yourself; leave sign-ins and password changes to the user. Report progress, questions and decisions plainly.";
const DOT_RESEARCH_NOTICE =
  `This is proactive research in the background. Only read-only tools are available: you cannot change files, send messages, change app content, or control the browser or the computer, and write attempts are denied. Do not ask the user questions during this run; put open questions in your report instead. The run is bounded: after ${DOT_RESEARCH_MAX_TOOL_STEPS} tool steps no tools are offered and you must write your report.`;

export interface DotInstructionsPlan {
  text: string;
  /** Preferences in the text, newest first. */
  usedPreferences: DotPreference[];
  /** Older preferences left out because they did not fit in DOT_PREFERENCES_BUDGET. */
  droppedPreferences: DotPreference[];
}

/** Which preferences fit: the newest first, until DOT_PREFERENCES_BUDGET is used. */
export function selectDotPreferences(preferences: readonly DotPreference[]): {
  used: DotPreference[];
  dropped: DotPreference[];
} {
  const newestFirst = [...preferences].sort((a, b) => b.createdAt - a.createdAt);
  const used: DotPreference[] = [];
  let length = 0;
  let full = false;
  const dropped: DotPreference[] = [];
  for (const preference of newestFirst) {
    const cost = preference.text.length + 3;
    if (!full && length + cost <= DOT_PREFERENCES_BUDGET) {
      used.push(preference);
      length += cost;
    } else {
      // Once one does not fit, every older one is left out too (newest win, never a gap).
      full = true;
      dropped.push(preference);
    }
  }
  return { used, dropped };
}

/**
 * The instructions of the `dot` or `dot-research` profile: safety guidance first, the research
 * notice next, then name, goals, standards and voice, then the newest preferences that fit.
 */
export function planDotInstructions(settings: DotSettings, kind: "dot" | "research"): DotInstructionsPlan {
  const lines = [DOT_SAFETY_GUIDANCE];
  if (kind === "research") lines.push("", DOT_RESEARCH_NOTICE);
  lines.push(
    "",
    `You are ${settings.name}, the user's personal agent in Orvlet. Keep working toward the user's goals, in their standards and voice.`,
  );
  if (settings.goals.length > 0) lines.push("", "The user's goals:", bulletList(settings.goals.map((goal) => goal.text)));
  if (settings.about.trim()) lines.push("", "Standards and voice:", settings.about.trim());
  const { used, dropped } = selectDotPreferences(settings.preferences);
  if (used.length > 0) {
    lines.push(
      "",
      "Preferences the user gave as feedback on your earlier work, newest first (follow them):",
      bulletList(used.map((preference) => preference.text)),
    );
  }
  if (dropped.length > 0) lines.push(`${dropped.length} older preferences are not used.`);
  return { text: lines.join("\n"), usedPreferences: used, droppedPreferences: dropped };
}

/** Instructions of the `dot` profile. */
export function buildDotInstructions(settings: DotSettings): string {
  return planDotInstructions(settings, "dot").text;
}

/** Instructions of the `dot-research` profile. */
export function buildDotResearchInstructions(settings: DotSettings): string {
  return planDotInstructions(settings, "research").text;
}

/**
 * Why a research run must not start now, or null when it may (specs/dots.md, "Stale runs stop").
 * The same conditions the runtime refuses the dot-research profile for.
 */
export function dotResearchBlockReason(loaded: ParseDotSettingsResult): string | null {
  if (!loaded.ok) return DOT_UNREADABLE_ERROR;
  const settings = loaded.settings;
  if (!settings) return DOT_NOT_SET_UP_ERROR;
  if (!settings.enabled) return DOT_OFF_ERROR;
  if (settings.paused) return DOT_PAUSED_ERROR;
  if (!settings.research.enabled) return DOT_RESEARCH_OFF_ERROR;
  return null;
}

/** The fixed prompt of the research automation. */
export function buildDotResearchPrompt(settings: Pick<DotSettings, "name" | "research">): string {
  return [
    `Proactive research for ${settings.name}.`,
    "Look for concrete ways to help with my goals using read-only tools only.",
    settings.research.allowWeb
      ? "You may search and read the web."
      : "Do not use the web; work from this workspace and what you can read here.",
    "Finish with today's edition: at most 5 cards. Start each card with a line `## ` and a short title, then a few sentences: what you found (with sources), a next step I can start as a task, or a question or decision for me.",
  ].join("\n");
}

export function dotResearchAutomationTitle(name: string): string {
  return `${name}: proactive research`;
}

/** Local signals of whether the user is working, read by Main at dispatch. */
export interface DotUserActivity {
  /** Seconds since the last keyboard or mouse input on this Mac. */
  idleSeconds: number;
  /** Tasks with a running turn in all windows. */
  runningTaskCount: number;
}

/**
 * Why a scheduled research run waits now, or null when the user is away (specs/dots.md, "Only while
 * you are away"): a task is running, or there was input in the last `idleMinutes` minutes.
 */
export function dotResearchUserActiveReason(
  research: Pick<DotResearchSettings, "idleMinutes">,
  activity: DotUserActivity,
): string | null {
  if (activity.runningTaskCount > 0) return "Research waits while a task is running.";
  const idleMinutes = research.idleMinutes ?? DOT_RESEARCH_DEFAULT_IDLE_MINUTES;
  if (activity.idleSeconds < idleMinutes * 60) {
    return `Research waits until you have been away for ${idleMinutes} minute${idleMinutes === 1 ? "" : "s"}.`;
  }
  return null;
}
