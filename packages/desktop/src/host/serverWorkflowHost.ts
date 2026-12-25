// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { join } from "node:path";
import { Emitter, Event, ProxyChannel, type IChannelServer } from "@orvlet/rpc";
import { IServerWorkflowService, ServerWorkflowEngine, ServerWorkflowStore } from "@orvlet/services/server-workflows";
import type { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import { pullRequestLinkFromUrl } from "@orvlet/shared/pull-request-reference";
import {
  workflowInspection, workflowProjection, workflowRequest, workflowScope, workflowSubagent,
  type WorkflowCommand, type WorkflowProjection, type WorkflowScope,
} from "@orvlet/shared/server-workflows";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import { ServerWorkflowTriggerHost } from "./serverWorkflowTriggerHost.js";
import type { WindowHostControllerSourceScope } from "./windowHostControllerProjection.js";

type Tasks = Pick<IOrvletTaskService, "getTaskMeta" | "getTaskSnapshot">;
interface Options {
  dataRoot: string;
  enabled(): Promise<boolean>;
  webhookAllowed(): Promise<boolean>;
  reportFailure(): void;
  now?: () => number;
}
interface Lease {
  scope: WorkflowScope;
  engine: ServerWorkflowEngine;
  tasks: Tasks;
  clock?: ServerWorkflowTriggerHost;
  revision: number;
}

function route(scope: WindowHostControllerSourceScope) {
  const workspaceIdentity = scope.workspaceIdentity?.trim();
  return workflowScope.safeParse(
    scope.kind === "remote"
      ? {
          kind: "remote",
          workspacePath: scope.workspacePath,
          workspaceIdentity,
          remoteSessionId: scope.remoteSessionId,
        }
      : {
          kind: "local",
          workspacePath: scope.workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        },
  );
}
function sameSource(a: WorkflowScope, b: WorkflowScope) {
  return a.kind === b.kind &&
    a.workspacePath === b.workspacePath &&
    a.workspaceIdentity === b.workspaceIdentity &&
    (a.kind === "remote" && b.kind === "remote" ? a.remoteSessionId === b.remoteSessionId : true);
}

function needsClock(view: WorkflowProjection) {
  if (view.runs.some((run) => run.status === "sleeping")) return true;
  const latest = new Map<string, WorkflowProjection["definitions"][number]>();
  for (const entry of view.definitions) {
    if ((latest.get(entry.id)?.version ?? 0) < entry.version) latest.set(entry.id, entry);
  }
  return [...latest.values()].some((entry) => entry.triggers.some(({ kind }) => kind === "interval" || kind === "daily"));
}

async function execute(engine: ServerWorkflowEngine, command: WorkflowCommand) {
  switch (command.kind) {
    case "register": return engine.register({ ...command.definition, workspaceKey: engine.workspace });
    case "start": return engine.start(command.workflow, command.startKey);
    case "activateWebhook": return engine.activateWebhook(command.workflow, command.ownerApproved, command.version);
    case "webhook":
    case "issue":
    case "pr": {
      const admitted = await engine.dispatch(command.workflow, command.kind, command.deliveryId,
        command.kind === "webhook" ? undefined : command.event, command.version);
      if (!admitted) throw Error("No matching workflow route");
      return admitted;
    }
    case "sleep": return engine.sleepUntil(command.runId, command.wakeAt);
    case "resume": return engine.resume(command.runId);
    case "cancel": return engine.cancel(command.runId);
    case "finish": return engine.finish(command.runId, command.status);
    case "ask": return engine.askQuestion(command.runId, command.question);
    case "answer": return engine.answerQuestion(command.runId, command.questionId, command.answer);
    case "wait": return engine.waitForSignal(command.runId, command.channel);
    case "signal": return engine.signal(command.channel, command.signalKey, command.payload);
    case "set": return engine.set(command.namespace, command.name, command.value);
    case "delete": return engine.delete(command.namespace, command.name);
  }
}

export function createServerWorkflowHost(options: Options) {
  const leases = new Map<string, Lease>();
  const store = new ServerWorkflowStore(join(options.dataRoot, "server-workflows", "state.json"));
  const changed = new Emitter<WorkflowScope>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;

  function track<T>(operation: Promise<T>) {
    pending.add(operation);
    const settled = () => pending.delete(operation);
    void operation.then(settled, settled);
    return operation;
  }
  function current(lease: Lease) {
    return !closed && leases.get(lease.engine.workspace) === lease;
  }
  function assertCurrent(lease: Lease) {
    if (!current(lease)) throw Error("Workflow source disconnected");
  }
  async function resolve(scope: WorkflowScope) {
    const lease = leases.get(resolveWorkspaceKey(scope));
    if (!lease || !sameSource(lease.scope, scope)) throw Error("Workflow source unavailable");
    let enabled = false;
    try {
      enabled = await options.enabled();
    } finally {
      if (!enabled && current(lease)) void stop(lease);
    }
    if (!enabled) throw Error("Workflow source unavailable");
    assertCurrent(lease);
    return lease;
  }
  function stop(lease: Lease) {
    const clock = lease.clock;
    lease.clock = undefined;
    if (!clock) return Promise.resolve();
    return track(clock.dispose()).catch(options.reportFailure);
  }
  async function reconcile(lease: Lease) {
    const revision = ++lease.revision;
    let enabled = false;
    try {
      enabled = await options.enabled();
    } catch (error) {
      if (current(lease) && lease.revision === revision) await stop(lease);
      throw error;
    }
    if (!current(lease) || lease.revision !== revision) return;
    if (!enabled) return stop(lease);
    const view = await lease.engine.workbenchSnapshot();
    if (!current(lease) || lease.revision !== revision) return;
    if (!needsClock(view)) return stop(lease);
    if (!lease.clock) {
      const clock = new ServerWorkflowTriggerHost(lease.engine, {
        workspacePath: lease.scope.workspacePath,
        ...(lease.scope.workspaceIdentity ? { workspaceIdentity: lease.scope.workspaceIdentity } : {}),
        enabled: async () => {
          if (!current(lease) || lease.clock !== clock) return false;
          let allowed = false;
          try {
            allowed = await options.enabled();
          } catch {
            allowed = false;
          }
          if (!allowed || !current(lease) || lease.clock !== clock) {
            if (lease.clock === clock) void stop(lease);
            return false;
          }
          return true;
        },
      });
      lease.clock = clock;
      clock.start();
    }
  }
  function notify(lease: Lease) {
    if (!current(lease)) return;
    changed.fire(lease.scope);
    void track(reconcile(lease)).catch(options.reportFailure);
  }
  function forget(lease: Lease) {
    leases.delete(lease.engine.workspace);
    void stop(lease);
    changed.fire(lease.scope);
  }

  // RPC failure logs must never contain a raw Zod issue, filesystem path, payload or transcript.
  function handle<T>(operation: () => Promise<T>): Promise<T> {
    return track(operation()).catch(() => { throw Error("The workflow owner could not accept this request."); });
  }
  const service: IServerWorkflowService = {
    read: (input) => handle(async () => {
      const lease = await resolve(workflowScope.parse(input));
      const view = workflowProjection.parse(await lease.engine.workbenchSnapshot());
      assertCurrent(lease);
      if (needsClock(view) !== Boolean(lease.clock)) {
        void track(reconcile(lease)).catch(options.reportFailure);
      }
      return view;
    }),
    execute: (input) => handle(async () => {
      const { scope, command } = workflowRequest.parse(input);
      const lease = await resolve(scope);
      if ((command.kind === "activateWebhook" || command.kind === "webhook") && !await options.webhookAllowed())
        throw Error("Webhook intake disabled");
      assertCurrent(lease);
      await execute(lease.engine, command);
      assertCurrent(lease);
    }),
    inspectSubagent: (input) => handle(async () => {
      const { scope, runId, taskId } = workflowInspection.parse(input);
      const lease = await resolve(scope);
      if (!await lease.engine.show(runId)) throw Error("Unknown workflow run");
      assertCurrent(lease);
      const target = { workspacePath: scope.workspacePath, workspaceIdentity: scope.workspaceIdentity, taskId };
      const child = await lease.tasks.getTaskMeta(target);
      if (!child?.parentTaskId?.trim() || child.parentTaskId === taskId || child.taskId !== taskId ||
          child.workspacePath !== scope.workspacePath ||
          (child.workspaceIdentity?.trim() || undefined) !== scope.workspaceIdentity) throw Error("Unknown child task");
      assertCurrent(lease);
      const snapshot = await lease.tasks.getTaskSnapshot({ ...target, messageLimit: 20, byteBudget: 96 * 1024, toolLimit: 0 });
      assertCurrent(lease);
      if (!snapshot || snapshot.meta.taskId !== taskId || snapshot.meta.parentTaskId !== child.parentTaskId ||
          snapshot.meta.workspacePath !== scope.workspacePath ||
          (snapshot.meta.workspaceIdentity?.trim() || undefined) !== scope.workspaceIdentity)
        throw Error("Child task changed");
      return workflowSubagent.parse({
        workspaceKey: lease.engine.workspace, runId, taskId,
        transcript: snapshot.messages.slice(-20).flatMap((message, index) =>
          message.role === "assistant" && message.content ? [{
            id: String(index), subagent: taskId, text: message.content.slice(0, 4096),
          }] : []),
        pullRequests: (snapshot.meta.pullRequests ?? []).slice(0, 20).flatMap((pr) => {
          const link = pullRequestLinkFromUrl(pr.url);
          return link && link.host === pr.host && link.owner === pr.owner && link.repo === pr.repo && link.number === pr.number
            ? [{ url: link.url, title: `${link.owner}/${link.repo}#${link.number}` }] : [];
        }),
      });
    }),
    onDynamicChange(input) {
      const parsed = workflowScope.safeParse(input);
      if (!parsed.success || closed) return Event.None;
      return Event.map(Event.filter(changed.event, (scope) => sameSource(parsed.data, scope)), () => undefined);
    },
  };

  return {
    service,
    sourceReady(source: WindowHostControllerSourceScope, tasks: Tasks) {
      const parsed = route(source);
      if (closed || !parsed.success) return;
      const scope = parsed.data;
      const prior = leases.get(resolveWorkspaceKey(scope));
      if (prior && sameSource(prior.scope, scope) && prior.tasks === tasks) return;
      if (prior && prior.scope.kind !== scope.kind) return;
      if (prior) forget(prior);
      const engine = new ServerWorkflowEngine(store, scope, options.now, {
        current: () => current(lease), changed: () => notify(lease),
      });
      const lease: Lease = { scope, tasks, engine, revision: 0 };
      leases.set(engine.workspace, lease);
      notify(lease);
    },
    sourceReleased(source: WindowHostControllerSourceScope) {
      const parsed = route(source);
      if (!parsed.success) return;
      const lease = leases.get(resolveWorkspaceKey(parsed.data));
      if (lease && sameSource(lease.scope, parsed.data)) forget(lease);
    },
    reconcileAll() {
      if (closed) return Promise.resolve();
      return Promise.all([...leases.values()].map((lease) => {
        if (current(lease)) changed.fire(lease.scope);
        return track(reconcile(lease)).catch(options.reportFailure);
      })).then(() => undefined);
    },
    async dispose() {
      closed = true;
      for (const lease of leases.values()) forget(lease);
      changed.dispose();
      await Promise.allSettled([...pending]);
    },
  };
}

export function exposeServerWorkflowChannel(
  server: IChannelServer, service: IServerWorkflowService, mode: string, scope: string, access: string,
) {
  if (mode === "desktop-continuous" && scope === "local" && access === "interactive")
    server.registerChannel(IServerWorkflowService.channelName, ProxyChannel.fromService(service));
}
