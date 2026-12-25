// The one dispatcher behind the HTTP API, the socket JSON-RPC API, sidecars and routines
// (specs/headless-server.md). Every call is authorized here by role and, for changes to a run, by a
// signed grant bound to the calling device.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  dotAgentAllowed,
  requireAdminUser,
  requireFeature,
  requireRunStart,
  requireWorkspace,
  workspaceAllowed,
  type AccessGrant,
  type ServeAccessControl,
} from "./access-policy.js";
import type { Principal, ServeAuthenticator } from "./auth.js";
import { runModeSchema } from "./config-files.js";
import { dotAgentEntry, readServeDotSettings, type DotScheduleStatus } from "./dot-research-schedule.js";
import { ServeApiError, toServeApiError } from "./errors.js";
import type { ServeRunManager } from "./run-manager.js";
import type { ServeEvent } from "./run-types.js";
import type { ServerWorkflowEngine } from "@orvlet/services/server-workflows";
import { handleWorkflowApiCall, isWorkflowApiMethod } from "./workflow-api.js";

export interface SidecarControl {
  list(): unknown[];
  logs(name: string): string[];
  restart(name: string): Promise<void>;
}

const BUILT_IN_AGENTS = [
  { id: "default", name: "Default", description: "The built-in agent without a profile." },
  { id: "reviewer", name: "Reviewer", description: "Reviews and reports; editing tools are not offered." },
  { id: "planner", name: "Planner", description: "Starts in plan mode and proposes a plan." },
  { id: "orchestrator", name: "Orchestrator", description: "Routes each request to the right built-in path." },
];

const startSchema = z.strictObject({
  agentId: z.string().min(1).max(80),
  prompt: z.string().min(1).max(100_000),
  cwd: z.string().min(1).max(4096).optional(),
  mode: runModeSchema.optional(),
  environment: z.string().min(1).max(64).optional(),
  sessionId: z.string().min(1).max(512).optional(),
});
const runIdSchema = z.object({ runId: z.string().min(1).max(64) });
const sendSchema = runIdSchema.extend({
  text: z.string().min(1).max(100_000),
  /** The host's id for the message (specs/sdk-host-control.md, row 1768). */
  messageId: z.string().min(1).max(128).optional(),
  mode: z.enum(["queue", "steer"]).optional(),
  merge: z.boolean().optional(),
});
const cancelSchema = runIdSchema.extend({ cancelQueued: z.boolean().optional() });
const cancelMessageSchema = runIdSchema.extend({ messageId: z.string().min(1).max(128) });
const approveSchema = runIdSchema.extend({ approvalId: z.string().min(1).max(64), optionId: z.string().min(1).max(256).nullable() });
const eventsSchema = runIdSchema.extend({
  after: z.number().int().min(0).default(0),
  /** Re-initialize the stream: also deliver the run's state and every pending approval again (row 1824). */
  reinit: z.boolean().default(false),
});
const sidecarSchema = z.object({ name: z.string().min(1).max(64) });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new ServeApiError("invalid_params", `${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}`);
}

async function customAgents(directories: string[]): Promise<Array<{ id: string; name: string; description: string }>> {
  const found = new Map<string, { id: string; name: string; description: string }>();
  for (const directory of directories) {
    const entries = await readdir(directory).catch(() => [] as string[]);
    for (const entry of entries.filter((file) => file.endsWith(".md")).slice(0, 200)) {
      const text = await readFile(join(directory, entry), "utf8").catch(() => "");
      const frontmatter = /^---\n([\s\S]*?)\n---/u.exec(text)?.[1] ?? "";
      const name = /^name:\s*["']?([A-Za-z0-9._-]{1,64})["']?\s*$/mu.exec(frontmatter)?.[1];
      if (!name) continue;
      const description = /^description:\s*(.{0,200})$/mu.exec(frontmatter)?.[1]?.replace(/^["']|["']$/gu, "") ?? "";
      found.set(name, { id: `custom:${name}`, name, description });
    }
  }
  return [...found.values()];
}

export class ServeApi {
  constructor(
    private readonly deps: {
      auth: ServeAuthenticator;
      runs: ServeRunManager;
      sidecars: SidecarControl;
      env: NodeJS.ProcessEnv;
      workspaces: string[];
      version: string;
      /** Users, groups and permissions (specs/serve-access-control.md); absent means device roles only. */
      access?: ServeAccessControl;
      /** How often an open event stream re-checks that its reader may still read the run. */
      streamRecheckMs?: number;
      /** The bot's research schedule on this server (specs/headless-server.md). */
      dotSchedule?: { status(): DotScheduleStatus };
      /** Owner-bound durable server workflow engine for the server's primary workspace (specs/server-workflows.md). */
      workflowEngine?: ServerWorkflowEngine;
    },
  ) {}

  private grant(principal: Principal): Promise<AccessGrant> {
    return this.deps.access ? this.deps.access.resolve(principal.deviceId) : Promise.resolve({ kind: "device" });
  }

  health() {
    return { ok: true, version: this.deps.version };
  }

  /**
   * Local video jobs (specs/local-video-endpoint.md): the view role (and for a linked user runs.view)
   * to read them, the start role (and runs.start) to create, cancel, retry or delete them.
   */
  async authorizeVideos(principal: Principal, need: "view" | "start"): Promise<void> {
    this.deps.auth.requireRole(principal, need);
    requireFeature(await this.grant(principal), need === "view" ? "runs.view" : "runs.start");
  }

  /** Runs one API method for an authenticated device. */
  async call(principal: Principal, method: string, params: unknown, grant?: string): Promise<unknown> {
    const { auth, runs } = this.deps;
    const access = await this.grant(principal);
    switch (method) {
      case "agents.list": {
        auth.requireRole(principal, "view");
        requireFeature(access, "agents.view");
        const home = this.deps.env.HOME?.trim() || homedir();
        const custom = await customAgents([
          join(home, ".orvlet", "agents"),
          ...this.deps.workspaces.map((workspace) => join(workspace, ".orvlet", "agents")),
        ]);
        // The machine owner's dot, while it is set up and on (and, for a linked user, granted).
        const dot = dotAgentAllowed(access, "dot") ? await dotAgentEntry(this.deps.env) : undefined;
        return { agents: [...BUILT_IN_AGENTS, ...(dot ? [dot] : []), ...custom] };
      }
      case "dot.status": {
        auth.requireRole(principal, "view");
        requireFeature(access, "agents.view");
        return this.dotStatus(access);
      }
      case "runs.start": {
        auth.requireRole(principal, "start");
        requireFeature(access, "runs.start");
        const input = parse(startSchema, params);
        const run = await runs.start(input, { deviceId: principal.deviceId, name: principal.name }, (admitted) =>
          requireRunStart(access, admitted),
        );
        const issued = await auth.issueGrant(run.id, principal.deviceId);
        run.emit("grant_issued", { deviceId: principal.deviceId, device: principal.name });
        return { run: run.summary(), grant: issued };
      }
      case "runs.list":
        auth.requireRole(principal, "view");
        requireFeature(access, "runs.view");
        return { runs: runs.list().filter((run) => workspaceAllowed(access, run.cwd)) };
      case "runs.get":
        return { run: this.readable(principal, access, parse(runIdSchema, params).runId).summary() };
      case "runs.events": {
        const request = parse(eventsSchema, params);
        const run = this.readable(principal, access, request.runId);
        return { events: run.eventsAfter(request.after), notices: run.resumeNotices(request.after, request.reinit) };
      }
      case "runs.grant": {
        auth.requireRole(principal, "admin");
        requireAdminUser(access);
        const run = runs.get(parse(runIdSchema, params).runId);
        const issued = await auth.issueGrant(run.id, principal.deviceId);
        run.emit("grant_issued", { deviceId: principal.deviceId, device: principal.name, byAdmin: true });
        return { grant: issued };
      }
      case "runs.send": {
        const request = parse(sendSchema, params);
        const run = await this.mutable(principal, request.runId, grant);
        const sent = run.send(request.text, {
          ...(request.messageId ? { messageId: request.messageId } : {}),
          ...(request.mode ? { mode: request.mode } : {}),
          ...(request.merge ? { merge: true } : {}),
        });
        return { accepted: true, ...sent, run: run.summary() };
      }
      case "runs.cancelMessage": {
        const request = parse(cancelMessageSchema, params);
        const run = await this.mutable(principal, request.runId, grant);
        return { ...run.cancelMessage(request.messageId), run: run.summary() };
      }
      case "runs.approve": {
        const request = parse(approveSchema, params);
        const run = await this.mutable(principal, request.runId, grant);
        run.answer(request.approvalId, request.optionId);
        return { answered: true };
      }
      case "runs.cancel": {
        const request = parse(cancelSchema, params);
        const run = await this.mutable(principal, request.runId, grant);
        run.cancel(request.cancelQueued ? { cancelQueued: true } : {});
        return { cancelled: true, run: run.summary() };
      }
      case "runs.close": {
        const run = await this.mutable(principal, parse(runIdSchema, params).runId, grant);
        await run.close();
        return { run: run.summary() };
      }
      case "sidecars.list":
        auth.requireRole(principal, "view");
        requireFeature(access, "sidecars.view");
        return { sidecars: this.deps.sidecars.list() };
      case "sidecars.logs":
        auth.requireRole(principal, "view");
        requireFeature(access, "sidecars.view");
        return { lines: this.deps.sidecars.logs(parse(sidecarSchema, params).name) };
      case "sidecars.restart":
        auth.requireRole(principal, "admin");
        requireAdminUser(access);
        await this.deps.sidecars.restart(parse(sidecarSchema, params).name);
        return { restarted: true };
      default:
        if (isWorkflowApiMethod(method)) {
          return handleWorkflowApiCall(this.deps, principal, access, method, params);
        }
        throw new ServeApiError("not_found", `Unknown method ${method}.`);
    }
  }

  /**
   * Live events of a run for a subscriber with the view role. Callers first read the run with
   * `runs.get`, which applies a linked user's permissions (specs/serve-access-control.md). While the
   * stream is open the same check runs again every second; when it fails the stream stops and
   * `onEnd` receives the refusal (a revoked workspace permission ends an open stream).
   */
  subscribe(
    principal: Principal,
    runId: string,
    after: number,
    listener: (event: ServeEvent) => void,
    onEnd?: (error: ServeApiError) => void,
    options: { reinit?: boolean } = {},
  ): () => void {
    this.deps.auth.requireRole(principal, "view");
    const run = this.deps.runs.get(runId);
    let ended = false;
    const deliver = (event: ServeEvent) => {
      if (!ended) listener(event);
    };
    // A resumed stream first says what it cannot replay and, re-initialized, what is pending now.
    const notices = run.resumeNotices(after, options.reinit === true);
    for (const notice of notices.filter((entry) => entry.type === "history_truncated")) deliver(notice);
    for (const event of run.eventsAfter(after)) deliver(event);
    for (const notice of notices.filter((entry) => entry.type !== "history_truncated")) deliver(notice);
    const unsubscribe = run.subscribe(deliver);
    let checking = false;
    const timer = setInterval(() => {
      if (ended || checking) return;
      checking = true;
      this.call(principal, "runs.get", { runId }).then(
        () => {
          checking = false;
        },
        (error: unknown) => {
          checking = false;
          if (ended) return;
          stop();
          onEnd?.(toServeApiError(error));
        },
      );
    }, this.deps.streamRecheckMs ?? 1_000);
    timer.unref?.();
    const stop = () => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      unsubscribe();
    };
    return stop;
  }

  /** The bot of this machine and its schedule; never its goals, standards, preferences or prompt. */
  private async dotStatus(access: AccessGrant) {
    const schedule = this.deps.dotSchedule?.status() ?? { onThisServer: false };
    if (!dotAgentAllowed(access, "dot")) return { dot: null, schedule: { onThisServer: schedule.onThisServer } };
    const loaded = await readServeDotSettings(this.deps.env);
    if (!loaded.ok) return { dot: null, error: "Your bot's settings could not be read.", schedule };
    const settings = loaded.settings;
    if (!settings) return { dot: null, schedule };
    return {
      dot: {
        name: settings.name,
        enabled: settings.enabled,
        paused: settings.paused,
        research: {
          enabled: settings.research.enabled,
          intervalHours: settings.research.intervalHours,
          allowWeb: settings.research.allowWeb,
        },
      },
      schedule,
    };
  }

  /** A run the caller may read: the view role, and for a linked user runs.view and its folder. */
  private readable(principal: Principal, access: AccessGrant, runId: string) {
    this.deps.auth.requireRole(principal, "view");
    requireFeature(access, "runs.view");
    const run = this.deps.runs.get(runId);
    requireWorkspace(access, run.summary().cwd);
    return run;
  }

  private async mutable(principal: Principal, runId: string, grant: string | undefined) {
    this.deps.auth.requireRole(principal, "start");
    const access = await this.grant(principal);
    requireFeature(access, "runs.control");
    const run = this.deps.runs.get(runId);
    // Checked on every call: a grant issued before a workspace permission was revoked stops working.
    requireWorkspace(access, run.summary().cwd);
    await this.deps.auth.verifyGrant(grant, run.id, principal);
    return run;
  }
}
