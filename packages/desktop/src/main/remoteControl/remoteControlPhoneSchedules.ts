/**
 * The scheduled-task editor's routes (row 3219, specs/remote-control.md, "Opt-in phone pages"). The window
 * owns the automation service; Main checks the device, validates the input and relays one operation to it.
 * Projects are only the owner's phone allowlist (local projects), and a model must be one a window reported.
 */
import { baseBranchProblem } from "@orvlet/shared/automation-types";
import { parseCronSchedule } from "@orvlet/shared/cron-schedule";
import type { PhoneScheduleView, RemoteControlPhoneOpRequest } from "@orvlet/shared/remoteControlPhoneOps";
import { gateAdvanced, refuse, reply, type AdvancedHandler } from "./remoteControlPhoneRoutes.js";
import type { WorkspaceProject } from "./remoteControlPhoneWorkspace.js";

export interface PhoneScheduleDeps {
  projects(): readonly WorkspaceProject[];
  models(): ReadonlyArray<{ provider: string; model: string; label: string }>;
  /** Relays one operation to a window and waits for its answer. */
  request(request: Omit<RemoteControlPhoneOpRequest, "requestId">): Promise<{ ok: boolean; message?: string; data?: unknown }>;
}

function modelOf(deps: PhoneScheduleDeps, key: unknown): { ok: true; value: { providerId: string; modelId: string } | null } | { ok: false; message: string } {
  if (key === undefined || key === null || key === "") return { ok: true, value: null };
  if (typeof key !== "string") return { ok: false, message: "Choose a model from the list." };
  const [provider, model] = (() => {
    try {
      const parsed = JSON.parse(key) as unknown;
      return Array.isArray(parsed) ? [String(parsed[0]), String(parsed[1])] : ["", ""];
    } catch {
      return ["", ""];
    }
  })();
  const found = deps.models().find((candidate) => candidate.provider === provider && candidate.model === model);
  return found ? { ok: true, value: { providerId: found.provider, modelId: found.model } } : { ok: false, message: "That model is not available on your Mac." };
}

function checkBranch(value: unknown): { ok: true; value: string } | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true, value: "" };
  if (typeof value !== "string") return { ok: false, message: "Type a branch name." };
  const text = value.trim();
  if (!text) return { ok: true, value: "" };
  const problem = baseBranchProblem(text);
  return problem ? { ok: false, message: problem } : { ok: true, value: text };
}

function checkCron(value: unknown): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof value !== "string" || value.length > 100 || value.trim().split(/\s+/u).length !== 5) return { ok: false, message: "Use five fields: minute hour day month weekday." };
  try {
    parseCronSchedule(value.trim());
    return { ok: true, value: value.trim() };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message.slice(0, 200) : "That schedule is not valid." };
  }
}

export function createPhoneSchedulesHandler(deps: PhoneScheduleDeps): AdvancedHandler {
  return async (context) => {
    const gate = gateAdvanced(context.device, "schedules", ["orchestration:operate"]);
    if (gate) return gate;
    const { method, path, url } = context;
    if (method !== "GET" && !context.device.scopes?.includes("orchestration:operate")) {
      return refuse(403, "Changing a schedule requires an explicit orchestration:operate grant.");
    }
    const projects = deps.projects();
    const projectFor = (id: unknown) => (typeof id === "string" ? projects.find((project) => project.id === id) : undefined);
    if (path === "phone/schedules" && method === "GET") {
      const schedules: Array<PhoneScheduleView & { projectId: string; projectName: string }> = [];
      for (const project of projects) {
        const listed = await deps.request({ op: "schedules.list", workspacePath: project.path });
        const found = (listed.data as { schedules?: PhoneScheduleView[] } | undefined)?.schedules ?? [];
        for (const item of found) schedules.push({ ...item, projectId: project.id, projectName: project.name });
      }
      return reply(200, {
        schedules,
        projects: projects.map((project) => ({ id: project.id, name: project.name })),
        models: deps.models().map((model) => ({ key: JSON.stringify([model.provider, model.model]), label: model.label })),
      });
    }
    if (path === "phone/schedules" && method === "POST") {
      const body = (await context.readJson()) as Record<string, unknown>;
      const project = projectFor(body.project);
      if (!project) return refuse(404, "Choose one of the projects your Mac allows.");
      const cron = checkCron(body.cronExpr);
      if (!cron.ok) return refuse(400, cron.message);
      const model = modelOf(deps, body.model);
      if (!model.ok) return refuse(400, model.message);
      const branch = checkBranch(body.baseBranch);
      if (!branch.ok) return refuse(400, branch.message);
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "";
      const prompt = typeof body.prompt === "string" ? body.prompt.slice(0, 20_000) : "";
      if (!title || !prompt.trim()) return refuse(400, "Give the task a name and a prompt.");
      const done = await deps.request({ op: "schedules.create", workspacePath: project.path, input: { title, prompt, cronExpr: cron.value, model: model.value, ...(branch.value ? { baseBranch: branch.value } : {}) } });
      return done.ok ? reply(201, { ...(done.data as Record<string, unknown>) }) : refuse(409, done.message ?? "The Mac could not create that.");
    }
    const match = /^phone\/schedules\/([A-Za-z0-9._:-]{1,128})$/u.exec(path);
    if (match?.[1]) {
      const automationId = match[1];
      if (method === "DELETE") {
        const project = projectFor(url.searchParams.get("project"));
        if (!project) return refuse(404, "Choose one of the projects your Mac allows.");
        const done = await deps.request({ op: "schedules.delete", workspacePath: project.path, automationId });
        return done.ok ? reply(200, { ok: true }) : refuse(409, done.message ?? "The Mac could not delete that.");
      }
      if (method === "POST") {
        const body = (await context.readJson()) as Record<string, unknown>;
        const project = projectFor(body.project);
        if (!project) return refuse(404, "Choose one of the projects your Mac allows.");
        const input: NonNullable<RemoteControlPhoneOpRequest["input"]> = {};
        if (body.title !== undefined) {
          if (typeof body.title !== "string" || !body.title.trim()) return refuse(400, "The name cannot be empty.");
          input.title = body.title.trim().slice(0, 200);
        }
        if (body.prompt !== undefined) {
          if (typeof body.prompt !== "string" || !body.prompt.trim()) return refuse(400, "The prompt cannot be empty.");
          input.prompt = body.prompt.slice(0, 20_000);
        }
        if (body.cronExpr !== undefined) {
          const cron = checkCron(body.cronExpr);
          if (!cron.ok) return refuse(400, cron.message);
          input.cronExpr = cron.value;
        }
        if (body.model !== undefined) {
          const model = modelOf(deps, body.model);
          if (!model.ok) return refuse(400, model.message);
          input.model = model.value;
        }
        if (body.baseBranch !== undefined) {
          const branch = checkBranch(body.baseBranch);
          if (!branch.ok) return refuse(400, branch.message);
          input.baseBranch = branch.value;
        }
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== "boolean") return refuse(400, "Choose on or off.");
          input.enabled = body.enabled;
        }
        if (Object.keys(input).length === 0) return refuse(400, "Change something first.");
        const done = await deps.request({ op: "schedules.update", workspacePath: project.path, automationId, input });
        return done.ok ? reply(200, { ...(done.data as Record<string, unknown>) }) : refuse(409, done.message ?? "The Mac could not change that.");
      }
    }
    return null;
  };
}
