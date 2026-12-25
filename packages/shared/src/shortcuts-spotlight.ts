/**
 * Shortcuts and Spotlight (specs/shortcuts-and-spotlight.md): the `orvlet://shortcuts/...` actions
 * the Shortcuts app (and Siri, through a shortcut) can open, and the opt-in Spotlight index of
 * recent task titles. Pure: parsing and schemas only.
 */
import { z } from "zod";
import { normalizeGitRemoteOrigin } from "./git-remote-origin.js";
import { ARTIFACT_ID_PATTERN, ARTIFACT_VIEW_ANCHOR_PATTERN } from "./artifactViews.js";

/** Longest prompt an "Ask Orvlet" action may carry (the same limit as the MCP bridge). */
export const SHORTCUT_PROMPT_MAX_CHARS = 20_000;
const SHORTCUT_QUERY_MAX_CHARS = 500;
const SHORTCUT_PROJECT_MAX_CHARS = 4096;
const TASK_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;

/** Exact canonical identity, never a path to open or a remote connection instruction. */
export const taskLinkTargetSchema = z.strictObject({
  taskId: z.string().regex(TASK_ID_PATTERN),
  workspace: z
    .string()
    .min(1)
    .max(SHORTCUT_PROJECT_MAX_CHARS)
    .refine(
      (value) =>
        value === value.trim() &&
        ![...value].some((character) => {
          const code = character.codePointAt(0)!;
          return code < 0x20 || code === 0x7f;
        }),
    ),
});

export type ShortcutAction =
  | { kind: "ask"; project: string; prompt: string; mode: "ask" | "plan" }
  /** Row 1854: the open local project whose Git remote matches `origin` (a `host/owner/repo` key) gets a new-task draft. */
  | { kind: "new-task"; origin: string; prompt?: string }
  | { kind: "open-task"; taskId: string; workspace?: string }
  /** Row 1867: a task's artifact, optionally on one view (the link's `#anchor`). */
  | { kind: "open-artifact"; taskId: string; workspace: string; artifactId: string; anchor?: string }
  | { kind: "search"; query: string }
  | { kind: "quick-entry" };

export type ShortcutParseResult =
  | { ok: true; action: ShortcutAction }
  | { ok: false; error: string };

/** True for any `orvlet://shortcuts/...` link, valid or not, so the router can answer it. */
export function isShortcutUrl(url: URL): boolean {
  return url.protocol === "orvlet:" && url.hostname === "shortcuts";
}

function stripControls(value: string): string {
  // Keep newlines, carriage returns and tabs in prompts; drop other control characters.
  let result = "";
  for (const character of value) {
    const code = character.codePointAt(0)!;
    const isControl = code < 0x20 || code === 0x7f;
    if (!isControl || character === "\n" || character === "\r" || character === "\t")
      result += character;
  }
  return result;
}

/**
 * Parses `orvlet://shortcuts/ask?project=…&prompt=…&mode=ask|plan`,
 * `orvlet://shortcuts/open-task?id=…` and `orvlet://shortcuts/search?q=…`. Unknown actions and
 * parameters out of range are errors; nothing is guessed.
 */
export function parseShortcutUrl(raw: string): ShortcutParseResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "The link is not a valid address." };
  }
  const taskLink = parseTaskUrl(url);
  if (taskLink) return { ok: true, action: taskLink };
  if (!isShortcutUrl(url)) return { ok: false, error: "This is not an Orvlet shortcut link." };
  const action = url.pathname.replace(/^\/+|\/+$/gu, "");
  const params = url.searchParams;
  switch (action) {
    case "quick-entry": {
      if (url.username || url.password || url.port || url.hash || url.search) {
        return { ok: false, error: "The Quick Entry link does not accept arguments." };
      }
      return { ok: true, action: { kind: "quick-entry" } };
    }
    case "ask": {
      const project = (params.get("project") ?? "").trim();
      const prompt = stripControls(params.get("prompt") ?? "").trim();
      const modeParam = (params.get("mode") ?? "ask").trim().toLowerCase();
      if (!project) return { ok: false, error: "Choose the project the task should run in." };
      if (project.length > SHORTCUT_PROJECT_MAX_CHARS)
        return { ok: false, error: "The project name is too long." };
      if (!prompt) return { ok: false, error: "The prompt is empty." };
      if ([...prompt].length > SHORTCUT_PROMPT_MAX_CHARS) {
        return {
          ok: false,
          error: `The prompt is longer than ${SHORTCUT_PROMPT_MAX_CHARS.toLocaleString("en-US")} characters.`,
        };
      }
      if (modeParam !== "ask" && modeParam !== "plan") {
        return {
          ok: false,
          error: "The mode must be ask or plan. Shortcuts cannot choose any other mode.",
        };
      }
      return { ok: true, action: { kind: "ask", project, prompt, mode: modeParam } };
    }
    case "new-task": {
      // `originUrl` is the address of a Git remote of the project (https, ssh or scp-like), as Codex's
      // `originUrl`; it is compared as a key, never opened or fetched.
      const originUrl = (params.get("originUrl") ?? "").trim();
      if (!originUrl) return { ok: false, error: "The link does not name the repository (originUrl)." };
      if (
        url.username ||
        url.password ||
        url.port ||
        url.hash ||
        [...params.keys()].some((key) => !["originUrl", "prompt"].includes(key)) ||
        params.getAll("originUrl").length !== 1 ||
        params.getAll("prompt").length > 1
      ) {
        return { ok: false, error: "The new-task link contains unsupported or repeated parameters." };
      }
      const origin = normalizeGitRemoteOrigin(originUrl);
      if (!origin) return { ok: false, error: "originUrl is not a Git remote address (https, ssh or user@host:owner/repo)." };
      const prompt = stripControls(params.get("prompt") ?? "").trim();
      if ([...prompt].length > SHORTCUT_PROMPT_MAX_CHARS) {
        return {
          ok: false,
          error: `The prompt is longer than ${SHORTCUT_PROMPT_MAX_CHARS.toLocaleString("en-US")} characters.`,
        };
      }
      return { ok: true, action: { kind: "new-task", origin, ...(prompt ? { prompt } : {}) } };
    }
    case "open-task": {
      const taskId = (params.get("id") ?? "").trim();
      if (!TASK_ID_PATTERN.test(taskId))
        return { ok: false, error: "The task id is missing or invalid." };
      if (
        url.username ||
        url.password ||
        url.port ||
        url.hash ||
        [...params.keys()].some((key) => !["id", "workspace"].includes(key)) ||
        params.getAll("id").length !== 1 ||
        params.getAll("workspace").length > 1
      ) {
        return { ok: false, error: "The task link contains unsupported or repeated parameters." };
      }
      const workspace = params.get("workspace");
      if (workspace !== null && !taskLinkTargetSchema.safeParse({ taskId, workspace }).success) {
        return { ok: false, error: "The task workspace is missing or invalid." };
      }
      return {
        ok: true,
        action: { kind: "open-task", taskId, ...(workspace !== null ? { workspace } : {}) },
      };
    }
    case "open-artifact": {
      const taskId = (params.get("task") ?? "").trim();
      const workspace = params.get("workspace");
      const artifactId = (params.get("artifact") ?? "").trim();
      if (
        url.username ||
        url.password ||
        url.port ||
        [...params.keys()].some((key) => !["task", "workspace", "artifact"].includes(key)) ||
        params.getAll("task").length !== 1 ||
        params.getAll("workspace").length !== 1 ||
        params.getAll("artifact").length !== 1
      ) {
        return { ok: false, error: "The artifact link contains unsupported or repeated parameters." };
      }
      if (workspace === null || !taskLinkTargetSchema.safeParse({ taskId, workspace }).success) {
        return { ok: false, error: "The artifact link does not name a valid task and workspace." };
      }
      if (!ARTIFACT_ID_PATTERN.test(artifactId)) return { ok: false, error: "The artifact id is missing or invalid." };
      const anchor = url.hash.startsWith("#") ? decodeURIComponent(url.hash.slice(1)) : "";
      if (anchor && !ARTIFACT_VIEW_ANCHOR_PATTERN.test(anchor)) return { ok: false, error: "The view anchor is invalid." };
      return { ok: true, action: { kind: "open-artifact", taskId, workspace, artifactId, ...(anchor ? { anchor } : {}) } };
    }
    case "search": {
      const query = stripControls(params.get("q") ?? "")
        .replace(/\s+/gu, " ")
        .trim();
      if (query.length > SHORTCUT_QUERY_MAX_CHARS)
        return { ok: false, error: "The search text is too long." };
      return { ok: true, action: { kind: "search", query } };
    }
    default:
      return { ok: false, error: "Orvlet does not know this shortcut action." };
  }
}

/** Builds the link for an action (used by the App Intents target's tests and the Settings help). */
export function buildShortcutUrl(action: ShortcutAction): string {
  const url = new URL(`orvlet://shortcuts/${action.kind}`);
  if (action.kind === "new-task") {
    url.searchParams.set("originUrl", `https://${action.origin}`);
    if (action.prompt) url.searchParams.set("prompt", action.prompt);
  } else if (action.kind === "ask") {
    url.searchParams.set("project", action.project);
    url.searchParams.set("prompt", action.prompt);
    url.searchParams.set("mode", action.mode);
  } else if (action.kind === "open-task") {
    url.searchParams.set("id", action.taskId);
    if (action.workspace !== undefined) url.searchParams.set("workspace", action.workspace);
  } else if (action.kind === "open-artifact") {
    url.searchParams.set("task", action.taskId);
    url.searchParams.set("workspace", action.workspace);
    url.searchParams.set("artifact", action.artifactId);
    if (action.anchor) url.hash = action.anchor;
  } else if (action.kind === "search") {
    url.searchParams.set("q", action.query);
  }
  return url.toString();
}

const TASK_LINK_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;

/** `orvlet://task/<id>[?workspace=…]` read as the open-task action (row 3188). */
function parseTaskUrl(url: URL): { kind: "open-task"; taskId: string; workspace?: string } | null {
  if (url.protocol !== "orvlet:") return null;
  const parts = [url.hostname, ...url.pathname.split("/")].filter((part) => part.length > 0);
  if (parts.length !== 2 || parts[0]!.toLowerCase() !== "task") return null;
  let taskId: string;
  try {
    taskId = decodeURIComponent(parts[1]!);
  } catch {
    return null;
  }
  if (!TASK_LINK_ID.test(taskId)) return null;
  const workspace = (url.searchParams.get("workspace") ?? "").trim();
  return { kind: "open-task", taskId, ...(workspace ? { workspace } : {}) };
}

/** A task menu copies `orvlet://task/<id>?workspace=…`; transient remote session IDs never enter it. */
export function buildTaskLink(task: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  const workspace = task.workspaceIdentity?.trim() || task.workspacePath;
  if (TASK_LINK_ID.test(task.taskId)) {
    return `orvlet://task/${encodeURIComponent(task.taskId)}?${new URLSearchParams({ workspace }).toString()}`;
  }
  return buildShortcutUrl({
    kind: "open-task",
    taskId: task.taskId,
    workspace: task.workspaceIdentity?.trim() || task.workspacePath,
  });
}

// ---------------------------------------------------------------------------------------------
// Spotlight
// ---------------------------------------------------------------------------------------------

/** NSUserActivity type macOS uses when the user opens a Core Spotlight result. */
export const SPOTLIGHT_ACTIVITY_TYPE = "com.apple.corespotlight.searchableitem";
/** userInfo key (CSSearchableItemActivityIdentifier) holding the item's unique identifier. */
export const SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY = "kCSSearchableItemActivityIdentifier";
/** Domain of every item Orvlet indexes; removing it removes all of them. */
export const SPOTLIGHT_DOMAIN = "app.orvlet.tasks";
/** Prefix of an item's unique identifier: `orvlet-task:<taskId>`. */
export const SPOTLIGHT_ITEM_PREFIX = "orvlet-task:";
/** At most this many tasks are in the index at once. */
export const SPOTLIGHT_MAX_ITEMS = 200;
/** Tasks one window reports per project (the most recent first). */
export const SPOTLIGHT_MAX_TASKS_PER_PROJECT = 50;
/** Items expire after this many days unless reported again, so a stale title cannot linger. */
export const SPOTLIGHT_ITEM_LIFETIME_DAYS = 30;

export const SPOTLIGHT_CONTENT_PREFIXES = {
  knowledgeCollections: "orvlet-collection:",
  meetingNotes: "orvlet-meeting-note:",
  artifacts: "orvlet-artifact:",
} as const;
export type SpotlightContentScope = keyof typeof SPOTLIGHT_CONTENT_PREFIXES;

/** Discriminated target resolved from a Core Spotlight continuation activity (MAC-07). */
export type SpotlightContinuationTarget =
  | { kind: "task"; id: string }
  | { kind: "knowledgeCollection"; id: string }
  | { kind: "meetingNote"; id: string }
  | { kind: "artifact"; id: string };

/** Validates an opaque Spotlight item identifier (no empty, control chars, traversal, or >256 chars). */
export function isValidSpotlightOpaqueId(value: string): boolean {
  if (!TASK_ID_PATTERN.test(value)) return false;
  return value !== "." && value !== ".." && !value.includes("..");
}

export function spotlightItemId(taskId: string): string {
  return `${SPOTLIGHT_ITEM_PREFIX}${taskId}`;
}

export function spotlightContentItemId(scope: SpotlightContentScope, id: string): string {
  return `${SPOTLIGHT_CONTENT_PREFIXES[scope]}${id}`;
}

const SPOTLIGHT_CONTINUATION_PREFIXES: ReadonlyArray<
  readonly [prefix: string, kind: SpotlightContinuationTarget["kind"]]
> = [
  [SPOTLIGHT_ITEM_PREFIX, "task"],
  [SPOTLIGHT_CONTENT_PREFIXES.knowledgeCollections, "knowledgeCollection"],
  [SPOTLIGHT_CONTENT_PREFIXES.meetingNotes, "meetingNote"],
  [SPOTLIGHT_CONTENT_PREFIXES.artifacts, "artifact"],
];

/** The Orvlet item a continued Core Spotlight activity opens, or null when unrecognized or invalid. */
export function parseSpotlightContinuationTarget(
  type: string,
  userInfo: unknown,
): SpotlightContinuationTarget | null {
  if (
    type !== SPOTLIGHT_ACTIVITY_TYPE ||
    typeof userInfo !== "object" ||
    userInfo === null ||
    Array.isArray(userInfo) ||
    !Object.hasOwn(userInfo, SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY)
  ) {
    return null;
  }
  const identifier = (userInfo as Record<string, unknown>)[SPOTLIGHT_ACTIVITY_IDENTIFIER_KEY];
  if (typeof identifier !== "string") return null;
  for (const [prefix, kind] of SPOTLIGHT_CONTINUATION_PREFIXES) {
    if (!identifier.startsWith(prefix)) continue;
    const id = identifier.slice(prefix.length);
    return isValidSpotlightOpaqueId(id) ? { kind, id } : null;
  }
  return null;
}

/** The task a continued Spotlight activity opens, or null when it is not one of Orvlet's items. */
export function parseSpotlightContinuation(type: string, userInfo: unknown): string | null {
  const target = parseSpotlightContinuationTarget(type, userInfo);
  return target?.kind === "task" ? target.id : null;
}

export const spotlightTaskSchema = z.strictObject({
  taskId: z.string().refine(isValidSpotlightOpaqueId),
  title: z.string().max(500),
  /** Epoch milliseconds of the task's last update. */
  updatedAt: z.number().int().nonnegative().optional(),
});
export type SpotlightTask = z.infer<typeof spotlightTaskSchema>;

/**
 * A window's recent tasks of one project. The list is complete for that project as the window
 * sees it: tasks of this project that were indexed before and are missing now are removed.
 */
export const spotlightProjectReportSchema = z.strictObject({
  workspaceKey: z.string().trim().min(1).max(SHORTCUT_PROJECT_MAX_CHARS),
  projectName: z.string().max(200),
  tasks: z.array(spotlightTaskSchema).max(SPOTLIGHT_MAX_TASKS_PER_PROJECT),
});
export type SpotlightProjectReport = z.infer<typeof spotlightProjectReportSchema>;

export const spotlightTaskReportSchema = z.strictObject({
  projects: z.array(spotlightProjectReportSchema).max(100),
  content: z.strictObject({
    knowledgeCollections: z.array(spotlightProjectReportSchema).max(1).optional(),
    meetingNotes: z.array(spotlightProjectReportSchema).max(12).optional(),
    artifacts: z.array(spotlightProjectReportSchema).max(12).optional(),
  }).optional(),
});
export type SpotlightTaskReport = z.infer<typeof spotlightTaskReportSchema>;

export const spotlightConfigSchema = z.strictObject({ enabled: z.boolean(), includeContent: z.boolean().optional() });
export type SpotlightConfig = z.infer<typeof spotlightConfigSchema>;

export const spotlightStateSchema = z.strictObject({
  /** False when the helper is not in this installation (for example a development build). */
  available: z.boolean(),
  enabled: z.boolean(),
  includeContent: z.boolean().optional(),
  indexedCount: z.number().int().nonnegative(),
  error: z.string().optional(),
});
export type SpotlightState = z.infer<typeof spotlightStateSchema>;

/** Main → renderer: open the task search with this text (Search tasks shortcut). */
export const shortcutSearchRequestSchema = z.strictObject({
  query: z.string().max(SHORTCUT_QUERY_MAX_CHARS),
});
export type ShortcutSearchRequest = z.infer<typeof shortcutSearchRequestSchema>;
