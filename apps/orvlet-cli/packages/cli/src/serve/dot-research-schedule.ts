// The bot's proactive research on an always-on machine (specs/headless-server.md, "The bot on an
// always-on host"). The bot file belongs to the user and is only read here; this module owns the
// schedule's state file. Every check reads both again, so Pause, research off, the bot turned off or
// a new interval take effect at the next check, without a restart.
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  buildDotResearchPrompt,
  DOT_MAIN_AGENT_PROFILE_ID,
  DOT_RESEARCH_AGENT_PROFILE_ID,
  DOT_SETTINGS_PATH_SEGMENTS,
  dotResearchBlockReason,
  parseDotSettingsText,
  type ParseDotSettingsResult,
} from "@orvlet/shared/dots";
import type { ServeAuthenticator } from "./auth.js";
import { writeJsonFileAtomic } from "./file-io.js";
import type { ServeRunManager } from "./run-manager.js";

/** The in-memory device that owns the schedule's runs. */
export const DOT_RESEARCH_OWNER_NAME = "dot:research";
/** How often the bot file and the schedule are checked. */
export const DOT_RESEARCH_CHECK_MS = 30_000;
const HOUR_MS = 3_600_000;

const scheduleStateSchema = z.strictObject({
  version: z.literal(1),
  /** When this server first found research on; the first run is one interval later. */
  anchorAt: z.number().int().nonnegative(),
  lastRunAt: z.number().int().nonnegative().optional(),
  lastRunId: z.string().min(1).max(64).optional(),
});
export type DotResearchScheduleState = z.infer<typeof scheduleStateSchema>;

type StateRead = { ok: true; state: DotResearchScheduleState | null } | { ok: false; error: string };

/** What `GET /v1/dot` reports about the schedule. Never goals, standards, preferences or prompts. */
export interface DotScheduleStatus {
  onThisServer: boolean;
  anchorAt?: number;
  lastRunAt?: number;
  nextRunAt?: number;
  lastRunId?: string;
  heldReason?: string;
}

/** `~/.orvlet/cli/dot.json` of the user the server runs as (the same file the runtime reads). */
export function serveDotSettingsPath(env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ...DOT_SETTINGS_PATH_SEGMENTS);
}

/** `<data root>/.orvlet/dot/research`, the desktop's research workspace path on this machine. */
export function serveDotResearchWorkspace(env: NodeJS.ProcessEnv): string {
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || env.HOME?.trim() || homedir(), ".orvlet", "dot", "research");
}

/** The bot file; a missing file is "no bot", any other failure is unreadable. */
export async function readServeDotSettings(env: NodeJS.ProcessEnv): Promise<ParseDotSettingsResult> {
  let text: string;
  try {
    text = await readFile(serveDotSettingsPath(env), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, settings: null };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return parseDotSettingsText(text);
}

/** The `dot` agent entry of `GET /v1/agents`, only while the bot is set up, readable and on. */
export async function dotAgentEntry(
  env: NodeJS.ProcessEnv,
): Promise<{ id: string; name: string; description: string } | undefined> {
  const loaded = await readServeDotSettings(env);
  if (!loaded.ok || !loaded.settings?.enabled) return undefined;
  return {
    id: DOT_MAIN_AGENT_PROFILE_ID,
    name: loaded.settings.name,
    description: "Your bot on this machine, with its goals, standards and voice.",
  };
}

async function readScheduleState(path: string): Promise<StateRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, state: null };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const parsed = scheduleStateSchema.safeParse(JSON.parse(text));
    if (parsed.success) return { ok: true, state: parsed.data };
    return { ok: false, error: parsed.error.issues[0]?.message ?? "invalid" };
  } catch {
    return { ok: false, error: "not valid JSON" };
  }
}

export interface DotResearchScheduleDeps {
  /** `serve.json` `dot.research`: this server runs the schedule. */
  enabled: boolean;
  env: NodeJS.ProcessEnv;
  auth: ServeAuthenticator;
  runs: ServeRunManager;
  log: (line: string) => void;
  /** `dot-research.json` in the server folder. */
  stateFile: string;
  now?: () => number;
  checkMs?: number;
}

export class DotResearchSchedule {
  private timer: NodeJS.Timeout | undefined;
  private deviceId: string | undefined;
  private checking: Promise<void> | undefined;
  private loggedHold: string | undefined;
  private current: DotScheduleStatus;

  constructor(private readonly deps: DotResearchScheduleDeps) {
    this.current = { onThisServer: deps.enabled };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  start(): void {
    if (!this.deps.enabled || this.deviceId) return;
    this.deviceId = this.deps.auth.addEphemeralDevice(DOT_RESEARCH_OWNER_NAME, "start").deviceId;
    void this.check();
    this.timer = setInterval(() => void this.check(), this.deps.checkMs ?? DOT_RESEARCH_CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.deviceId) this.deps.auth.removeEphemeralDevice(this.deviceId);
    this.deviceId = undefined;
  }

  status(): DotScheduleStatus {
    return { ...this.current };
  }

  /** One check; overlapping calls share the check that is already running. */
  check(): Promise<void> {
    if (!this.deviceId) return Promise.resolve();
    this.checking ??= this.checkOnce()
      .catch((error: unknown) => {
        this.deps.log(`Bot research check failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private hold(reason: string): void {
    this.current = { onThisServer: true, ...this.timesOf(undefined), heldReason: reason };
    if (this.loggedHold === reason) return;
    this.loggedHold = reason;
    this.deps.log(`Bot research is held: ${reason}`);
  }

  private timesOf(state: DotResearchScheduleState | undefined, intervalMs?: number): Partial<DotScheduleStatus> {
    const known = state ?? this.knownState;
    if (!known) return {};
    return {
      anchorAt: known.anchorAt,
      ...(known.lastRunAt !== undefined ? { lastRunAt: known.lastRunAt } : {}),
      ...(known.lastRunId ? { lastRunId: known.lastRunId } : {}),
      ...(intervalMs !== undefined ? { nextRunAt: (known.lastRunAt ?? known.anchorAt) + intervalMs } : {}),
    };
  }

  private knownState: DotResearchScheduleState | undefined;

  private async save(state: DotResearchScheduleState): Promise<void> {
    await writeJsonFileAtomic(this.deps.stateFile, state);
    this.knownState = state;
  }

  private async checkOnce(): Promise<void> {
    const deviceId = this.deviceId;
    if (!deviceId) return;
    const now = this.now();
    const loaded = await readServeDotSettings(this.deps.env);
    const blocked = dotResearchBlockReason(loaded);
    if (blocked || !loaded.ok || !loaded.settings) return this.hold(blocked ?? "Your bot is not set up.");
    const settings = loaded.settings;
    const read = await readScheduleState(this.deps.stateFile);
    // An unreadable state file is never overwritten (the user fixes or removes it).
    if (!read.ok) return this.hold(`The bot's schedule file cannot be read: ${read.error}`);
    let state = read.state;
    if (!state) {
      state = { version: 1, anchorAt: now };
      await this.save(state);
    }
    this.knownState = state;
    const intervalMs = settings.research.intervalHours * HOUR_MS;
    const dueAt = (state.lastRunAt ?? state.anchorAt) + intervalMs;
    this.loggedHold = undefined;
    this.current = { onThisServer: true, ...this.timesOf(state, intervalMs) };
    if (now < dueAt) return;
    if (this.deps.runs.ownerBusy(deviceId)) {
      this.deps.log("Bot research skipped: the previous research run is still running.");
      await this.save({ ...state, lastRunAt: now });
      this.current = { onThisServer: true, ...this.timesOf(undefined, intervalMs) };
      return;
    }
    const workspace = serveDotResearchWorkspace(this.deps.env);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    // Stale runs stop: the bot file is read once more right before the start.
    const again = dotResearchBlockReason(await readServeDotSettings(this.deps.env));
    if (again) return this.hold(again);
    let next: DotResearchScheduleState = { ...state, lastRunAt: now };
    try {
      const run = await this.deps.runs.start(
        { agentId: DOT_RESEARCH_AGENT_PROFILE_ID, prompt: buildDotResearchPrompt(settings), cwd: workspace, mode: "build" },
        { deviceId, name: DOT_RESEARCH_OWNER_NAME },
        undefined,
        { internalWorkspace: workspace },
      );
      next = { ...next, lastRunId: run.id };
      this.deps.log(`Bot research started run ${run.id}.`);
    } catch (error) {
      // Retried at the next interval, not at once.
      this.deps.log(`Bot research could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
    await this.save(next);
    this.current = { onThisServer: true, ...this.timesOf(undefined, intervalMs) };
  }
}
