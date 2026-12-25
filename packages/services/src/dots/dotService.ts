// The Local Host side of the user's dot (specs/dots.md). One writer per Host for
// `~/.orvlet/cli/dot.json` (atomic, serialized); the research schedule is an ordinary automation
// owned by AutomationService, reached through the agent service's automation methods. Asynchronous
// I/O only.
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import {
  buildDotResearchPrompt,
  DOT_OFF_ERROR,
  DOT_PAUSED_ERROR,
  DOT_RESEARCH_AGENT_PROFILE_ID,
  DOT_RESEARCH_DEFAULT_HOURS,
  DOT_RESEARCH_OFF_ERROR,
  DOT_SETTINGS_PATH_SEGMENTS,
  DOT_SETTINGS_VERSION,
  dotFeedbackSchema,
  dotProfileUpdateSchema,
  dotResearchAutomationTitle,
  dotResearchUpdateSchema,
  parseDotSettingsText,
  serializeDotSettings,
  type DotActivityEntry,
  type DotSettings,
  type DotView,
  type OrvletAutomation,
  type ParseDotSettingsResult,
} from "@orvlet/shared";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import type { OrvletAgentInternalPort } from "#src/orvlet-agent/orvletAgentInternalPorts.js";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";
import { atomicWriteText } from "#src/fs/atomicFileUtils.js";
import { getDotResearchWorkspaceDir } from "#src/paths.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IDotService } from "./dots.js";
import {
  cancelDotFollowUp,
  isDotFollowUpAutomation,
  listDotEditions,
  listDotFollowUps,
  scheduleDotFollowUp,
  type DotTaskTurnsReader,
} from "./dotEditions.js";

const logger = createServiceLogger("dots");

export type DotAutomationPort = Pick<
  IOrvletAgentService,
  "updateAutomation" | "setAutomationEnabled" | "listAutomations" | "runAutomationNow" | "listAutomationRuns"
> &
  // Host-internal: the renderer cannot create an automation with a profile (specs/dots.md).
  Pick<OrvletAgentInternalPort, "createProfiledAutomation">;
export type DotTaskPort = Pick<IOrvletTaskService, "stopGeneration">;

export interface DotServiceOptions {
  automations: DotAutomationPort;
  tasks: DotTaskPort;
  /** Reads a research task's turns for editions and follow-up results (specs/dots.md). */
  readTurns?: DotTaskTurnsReader;
  env?: NodeJS.ProcessEnv;
  /** Test seams. */
  settingsPath?: string;
  researchWorkspacePath?: string;
  now?: () => number;
}

export const DOT_NOT_SET_UP_SERVICE_ERROR = "Set up your bot first.";

/** `~/.orvlet/cli/dot.json` of this machine; `HOME` decides the folder. */
export function resolveDotSettingsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME?.trim() || homedir(), ...DOT_SETTINGS_PATH_SEGMENTS);
}

function resolveSettingsPath(options: DotServiceOptions): string {
  return options.settingsPath ?? resolveDotSettingsFilePath(options.env ?? process.env);
}

/** Reads the bot settings file; a missing file is "no bot", any other failure is unreadable. */
export async function loadDotSettingsFile(filePath: string): Promise<ParseDotSettingsResult> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, settings: null };
    return { ok: false, error: `The bot settings file could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  return parseDotSettingsText(text);
}

/**
 * The research automation to use: the recorded one when it lives in the research workspace and
 * carries the dot-research profile, else the oldest such automation (adopted), else none.
 * `extra` are other such automations, which are turned off.
 */
export function pickResearchAutomation(
  automations: readonly OrvletAutomation[],
  recordedId: string | undefined,
): { automation?: OrvletAutomation; extra: OrvletAutomation[] } {
  // A follow-up (bound to a research run's task) is never the research schedule.
  const candidates = automations
    .filter((automation) => automation.agentProfile === DOT_RESEARCH_AGENT_PROFILE_ID && !isDotFollowUpAutomation(automation))
    .sort((a, b) => a.createdAt - b.createdAt);
  const automation = candidates.find((candidate) => candidate.automationId === recordedId) ?? candidates[0];
  return { ...(automation ? { automation } : {}), extra: candidates.filter((candidate) => candidate !== automation) };
}

/** Research runs only while the bot is on, not paused and research is on. */
export function isDotResearchActive(settings: DotSettings): boolean {
  return settings.enabled && !settings.paused && settings.research.enabled;
}

function hourlyRule(intervalHours: number, now: number) {
  return { unit: "hourly" as const, interval: intervalHours, hour: 0, minute: new Date(now).getMinutes(), anchorAt: now };
}

export function createDotService(options: DotServiceOptions): IDotService & { dispose(): void } {
  const filePath = resolveSettingsPath(options);
  const workspacePath = options.researchWorkspacePath ?? getDotResearchWorkspaceDir();
  const now = options.now ?? Date.now;
  const changed = new Emitter<DotView>();
  let queue: Promise<unknown> = Promise.resolve();
  let idCounter = 0;
  const newId = (prefix: string) => `${prefix}${now().toString(36)}${(idCounter++).toString(36)}`;

  async function load(): Promise<{ settings: DotSettings | null; error?: string }> {
    const parsed = await loadDotSettingsFile(filePath);
    return parsed.ok ? { settings: parsed.settings } : { settings: null, error: parsed.error };
  }

  /** The recorded automation, only when it is a research automation of the research workspace. */
  async function findAutomation(automationId: string | undefined): Promise<OrvletAutomation | undefined> {
    if (!automationId) return undefined;
    const automations = await options.automations.listAutomations({ workspacePath });
    return automations.find(
      (automation) =>
        automation.automationId === automationId &&
        automation.agentProfile === DOT_RESEARCH_AGENT_PROFILE_ID &&
        !isDotFollowUpAutomation(automation),
    );
  }

  async function view(): Promise<DotView> {
    const loaded = await load();
    const automationId = loaded.settings?.research.automationId;
    let automation: OrvletAutomation | undefined;
    try {
      automation = await findAutomation(automationId);
    } catch (error) {
      logger.warn("bot research automation lookup failed", error);
    }
    return {
      filePath,
      settings: loaded.settings,
      ...(loaded.error ? { error: loaded.error } : {}),
      research: {
        ...(automationId ? { automationId } : {}),
        scheduled: automation?.enabled === true,
        ...(automation?.nextRunAt !== undefined ? { nextRunAt: automation.nextRunAt } : {}),
        ...(automation?.lastRunAt !== undefined ? { lastRunAt: automation.lastRunAt } : {}),
        ...(automationId && !automation ? { missing: true } : {}),
      },
      researchWorkspacePath: workspacePath,
    };
  }

  /**
   * Brings the research automation in line with the settings and returns the settings with its id.
   * The automation is created only when research is on; it is enabled only while research is active.
   */
  async function syncAutomation(input: DotSettings): Promise<DotSettings> {
    const picked = pickResearchAutomation(
      await options.automations.listAutomations({ workspacePath }),
      input.research.automationId,
    );
    const existing = picked.automation;
    for (const extra of picked.extra) {
      if (extra.enabled) await options.automations.setAutomationEnabled({ workspacePath, automationId: extra.automationId, enabled: false });
    }
    // Adopt the verified automation; a recorded id that is not one is never rewritten, only replaced.
    let settings = input;
    if (existing && existing.automationId !== input.research.automationId) {
      settings = { ...input, research: { ...input.research, automationId: existing.automationId } };
    } else if (!existing && input.research.automationId) {
      const { automationId: _stale, ...research } = input.research;
      settings = { ...input, research };
    }
    const active = isDotResearchActive(settings);
    if (!active) await cancelWaitingFollowUps();
    const title = dotResearchAutomationTitle(settings.name);
    const prompt = buildDotResearchPrompt(settings);
    if (!existing) {
      if (!settings.research.enabled) return settings;
      await mkdir(workspacePath, { recursive: true });
      const created = await options.automations.createProfiledAutomation({
        workspacePath,
        title,
        cronExpr: "0 * * * *",
        intervalUnit: "hourly",
        interval: settings.research.intervalHours,
        prompt,
        mode: "build",
        recurring: true,
        catchUpPolicy: "skip",
        agentProfile: DOT_RESEARCH_AGENT_PROFILE_ID,
      });
      if (!active) await options.automations.setAutomationEnabled({ workspacePath, automationId: created.automationId, enabled: false });
      return { ...settings, research: { ...settings.research, automationId: created.automationId } };
    }
    const sameInterval =
      existing.scheduleRule?.unit === "hourly" && existing.scheduleRule.interval === settings.research.intervalHours;
    if (existing.title !== title || existing.prompt !== prompt || !sameInterval) {
      await options.automations.updateAutomation({
        workspacePath,
        automationId: existing.automationId,
        title,
        prompt,
        ...(sameInterval ? {} : { scheduleRule: hourlyRule(settings.research.intervalHours, now()) }),
      });
    }
    if (existing.enabled !== active) {
      await options.automations.setAutomationEnabled({ workspacePath, automationId: existing.automationId, enabled: active });
    }
    return settings;
  }

  /** Research off, paused or the bot off: waiting follow-ups are cancelled, not run later. */
  async function cancelWaitingFollowUps(): Promise<void> {
    for (const row of await listDotFollowUps(followUpContext(), { results: false })) {
      if (row.status === "scheduled") {
        await options.automations.setAutomationEnabled({ workspacePath, automationId: row.automationId, enabled: false });
      }
    }
  }

  const readTurns: DotTaskTurnsReader = (taskId) =>
    options.readTurns ? options.readTurns(taskId) : Promise.resolve([]);
  const followUpContext = () => ({ automations: options.automations, readTurns, workspacePath });

  function mutate(change: (current: DotSettings | null) => DotSettings): Promise<DotView> {
    const run = async (): Promise<DotView> => {
      const loaded = await load();
      if (loaded.error) {
        // Never replace a file the user can no longer read back; they fix or remove it first.
        throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
      }
      const next = await syncAutomation({ ...change(loaded.settings), updatedAt: now() });
      await atomicWriteText(filePath, serializeDotSettings(next));
      const result = await view();
      changed.fire(result);
      return result;
    };
    const result = queue.then(run, run);
    queue = result.catch(() => undefined);
    return result;
  }

  const requireDot = (current: DotSettings | null): DotSettings => {
    if (!current) throw new Error(DOT_NOT_SET_UP_SERVICE_ERROR);
    return current;
  };

  async function researchAutomationId(): Promise<string> {
    const loaded = await load();
    if (loaded.error) throw new Error(loaded.error);
    const settings = requireDot(loaded.settings);
    if (!settings.enabled) throw new Error(DOT_OFF_ERROR);
    if (settings.paused) throw new Error(DOT_PAUSED_ERROR);
    if (!settings.research.enabled || !settings.research.automationId) throw new Error(DOT_RESEARCH_OFF_ERROR);
    return settings.research.automationId;
  }

  async function listActivity(): Promise<DotActivityEntry[]> {
    const loaded = await load();
    const automationId = loaded.settings?.research.automationId;
    if (!automationId) return [];
    const runs = await options.automations.listAutomationRuns({ workspacePath, automationId });
    return runs
      .map((run) => ({
        runId: run.runId,
        trigger: run.trigger,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        dispatchStatus: run.dispatchStatus,
        ...(run.outcome ? { outcome: run.outcome } : {}),
        ...(run.error ? { error: run.error } : {}),
        ...(run.sessionId ? { taskId: run.sessionId } : {}),
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  return {
    onDidChangeDot: changed.event,
    getDot: view,

    async saveProfile(update) {
      const parsed = dotProfileUpdateSchema.parse(update);
      return mutate((current) => {
        const createdAt = current?.createdAt ?? now();
        return {
          version: DOT_SETTINGS_VERSION,
          enabled: parsed.enabled,
          name: parsed.name,
          about: parsed.about,
          goals: parsed.goals.map((text, index) => {
            const kept = current?.goals[index];
            return { id: kept && kept.text === text ? kept.id : newId("g"), text };
          }),
          preferences: current?.preferences ?? [],
          paused: current?.paused ?? false,
          research: current?.research ?? { enabled: false, intervalHours: DOT_RESEARCH_DEFAULT_HOURS, allowWeb: false },
          createdAt,
          updatedAt: createdAt,
        };
      });
    },

    async setResearch(update) {
      const parsed = dotResearchUpdateSchema.parse(update);
      return mutate((current) => {
        const settings = requireDot(current);
        return { ...settings, research: { ...settings.research, ...parsed } };
      });
    },

    async setPaused(params) {
      const paused = params.paused === true;
      return mutate((current) => ({ ...requireDot(current), paused }));
    },

    async addFeedback(params) {
      const { text } = dotFeedbackSchema.parse(params);
      return mutate((current) => {
        const settings = requireDot(current);
        // The newest preferences are kept when the list is full.
        const preferences = [...settings.preferences, { id: newId("p"), text, createdAt: now() }].slice(-50);
        return { ...settings, preferences };
      });
    },

    async removePreference(params) {
      return mutate((current) => {
        const settings = requireDot(current);
        return { ...settings, preferences: settings.preferences.filter((preference) => preference.id !== params.id) };
      });
    },

    listActivity,

    async runResearchNow() {
      const automationId = await researchAutomationId();
      return options.automations.runAutomationNow({ workspacePath, automationId });
    },

    async listEditions() {
      return listDotEditions(await listActivity(), readTurns);
    },

    async listFollowUps() {
      return listDotFollowUps(followUpContext());
    },

    async scheduleFollowUp(request) {
      const loaded = await load();
      if (loaded.error) throw new Error(loaded.error);
      const settings = requireDot(loaded.settings);
      if (!isDotResearchActive(settings)) throw new Error("Turn on proactive research and resume your bot to schedule a follow-up.");
      const followUp = await scheduleDotFollowUp({ ...followUpContext(), settings, researchRuns: await listActivity() }, request);
      changed.fire(await view());
      return followUp;
    },

    async cancelFollowUp(params) {
      await cancelDotFollowUp(followUpContext(), params.automationId);
      changed.fire(await view());
    },

    async stopRun(params) {
      // Only a research run's task can be stopped from here.
      const runs = await listActivity();
      if (!runs.some((run) => run.taskId === params.taskId)) {
        throw new Error("This task is not one of your bot's research runs.");
      }
      await options.tasks.stopGeneration({ taskId: params.taskId, workspacePath });
    },

    dispose() {
      changed.dispose();
    },
  };
}
