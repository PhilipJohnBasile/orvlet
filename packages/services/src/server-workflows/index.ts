import { randomUUID } from "node:crypto";
import {
  definition,
  key,
  type Definition,
  type Json,
  type State,
} from "@orvlet/shared/server-workflows";
import { ServerWorkflowStore } from "./store.js";
export { ServerWorkflowStore };
export { IServerWorkflowService } from "./contract.js";
export { evaluateWorkflowAuthoringSafety, evaluateWorkflowReplay } from "./authoringEvals.js";

type Run = State["runs"][number];
export class ServerWorkflowEngine {
  readonly workspace: string;
  constructor(
    private store: ServerWorkflowStore,
    scope: { workspaceIdentity?: string; workspacePath: string },
    private now = Date.now,
    private lease?: { current(): boolean; changed(): void },
  ) {
    this.workspace = key.parse(scope.workspaceIdentity?.trim() || scope.workspacePath);
  }
  private transact<T>(update: (state: State) => T): Promise<T> {
    return this.store.transact((state) => {
      // The command can have waited behind a different window's file lock.
      if (this.lease && !this.lease.current()) throw Error("Workflow workspace lease ended");
      return update(state);
    }, this.lease?.changed);
  }
  register(input: Definition) {
    const d = definition.parse(input);
    return this.transact((s) => {
      if (d.workspaceKey !== this.workspace) throw Error("Workspace mismatch");
      const prior = s.definitions.find(
        (x) => x.workspaceKey === this.workspace && x.id === d.id && x.version === d.version,
      );
      if (prior && JSON.stringify(prior) !== JSON.stringify(d))
        throw Error("Immutable workflow version");
      if (!prior) s.definitions.push(d);
      return d;
    });
  }
  private latest(s: State, workflow: string) {
    const d = s.definitions
      .filter((x) => x.workspaceKey === this.workspace && x.id === workflow)
      .sort((a, b) => b.version - a.version)[0];
    if (!d) throw Error("Unknown workflow");
    return d;
  }
  private admit(s: State, d: Definition, startKey: string) {
    const prior = s.runs.find(
      (x) => x.workspaceKey === this.workspace && x.workflow === d.id && x.startKey === startKey,
    );
    if (prior) return prior;
    const r: Run = {
      id: randomUUID(),
      workspaceKey: this.workspace,
      workflow: d.id,
      version: d.version,
      startKey,
      status: "running",
    };
    s.runs.push(r);
    return r;
  }
  start(workflow: string, idempotencyKey: string) {
    return this.transact((s) =>
      this.admit(
        s,
        this.latest(s, workflow),
        JSON.stringify(["manual", key.parse(idempotencyKey)]),
      ),
    );
  }
  activateWebhook(workflow: string, ownerApproved: boolean, expectedVersion?: number) {
    return this.transact((s) => {
      const d = this.latest(s, workflow);
      if (expectedVersion !== undefined && expectedVersion !== d.version) throw Error("Stale workflow version");
      if (ownerApproved !== true || !d.triggers.some((t) => t.kind === "webhook"))
        throw Error("Webhook activation requires owner approval");
      if (
        !s.hooks.some(
          (h) =>
            h.workspaceKey === this.workspace && h.workflow === workflow && h.version === d.version,
        )
      )
        s.hooks.push({
          workspaceKey: this.workspace,
          workflow,
          version: d.version,
          minute: 0,
          count: 0,
        });
    });
  }
  async hooks() {
    return (await this.store.read()).hooks.filter((x) => x.workspaceKey === this.workspace);
  }
  dispatch(
    workflow: string,
    kind: "interval" | "daily" | "webhook" | "issue" | "pr",
    delivery?: string,
    event?: string,
    expectedVersion?: number,
  ) {
    return this.transact((s) => {
      const d = this.latest(s, workflow),
        now = this.now();
      if (expectedVersion !== undefined && expectedVersion !== d.version) throw Error("Stale workflow version");
      for (const t of d.triggers) {
        if (t.kind !== kind) continue;
        if ((t.kind === "issue" || t.kind === "pr") && t.event !== event) continue;
        if (t.kind === "daily" && Math.floor(now / 60000) % 1440 !== t.minuteUTC) continue;
        const slot =
          t.kind === "interval"
            ? Math.floor(now / t.everyMs)
            : t.kind === "daily"
              ? Math.floor(now / 86400000)
              : key.parse(delivery);
        const startKey = JSON.stringify([kind, slot]);
        if (kind === "webhook" && t.kind === "webhook") {
          const h = s.hooks.find(
            (x) =>
              x.workspaceKey === this.workspace &&
              x.workflow === workflow &&
              x.version === d.version,
          );
          if (!h) throw Error("Inactive webhook");
          const prior = s.runs.find(
            (x) =>
              x.workspaceKey === this.workspace &&
              x.workflow === workflow &&
              x.startKey === startKey,
          );
          if (prior) return prior;
          const minute = Math.floor(now / 60000);
          if (minute < h.minute) throw Error("Webhook clock moved backward");
          if (minute > h.minute) {
            h.minute = minute;
            h.count = 0;
          }
          if (h.count >= t.perMinute) throw Error("Webhook rate limit");
          h.count++;
        }
        return this.admit(s, d, startKey);
      }
      return null;
    });
  }
  async list() {
    return (await this.store.read()).runs.filter((r) => r.workspaceKey === this.workspace);
  }
  async workbenchSnapshot() {
    const state = await this.store.read();
    const now = this.now();
    const inWorkspace = (entry: { workspaceKey: string }) => entry.workspaceKey === this.workspace;
    return {
      workspaceKey: this.workspace,
      definitions: state.definitions.filter(inWorkspace),
      runs: state.runs.filter(inWorkspace),
      hooks: state.hooks.filter(inWorkspace),
      signals: state.signals.filter(
        (signal) => inWorkspace(signal) && !signal.delivered && signal.expiresAt > now,
      ),
      kv: state.kv.filter(inWorkspace),
    };
  }
  async show(id: string) {
    return (await this.list()).find((r) => r.id === id) ?? null;
  }
  private change(id: string, allowed: Run["status"][], update: (r: Run, s: State) => void) {
    return this.transact((s) => {
      const r = s.runs.find((x) => x.workspaceKey === this.workspace && x.id === id);
      if (!r || !allowed.includes(r.status)) throw Error("Invalid workflow transition");
      update(r, s);
      return r;
    });
  }
  sleepUntil(id: string, wakeAt: number) {
    return this.change(id, ["running"], (r) => {
      r.status = "sleeping";
      r.wakeAt = wakeAt;
    });
  }
  resume(id: string) {
    return this.change(id, ["sleeping"], (r) => {
      if (r.wakeAt === undefined || r.wakeAt > this.now()) throw Error("Sleep deadline pending");
      delete r.wakeAt;
      r.status = "running";
    });
  }
  tick() {
    return this.transact((s) => {
      for (const r of s.runs)
        if (
          r.workspaceKey === this.workspace &&
          r.status === "sleeping" &&
          r.wakeAt !== undefined &&
          r.wakeAt <= this.now()
        ) {
          delete r.wakeAt;
          r.status = "running";
        }
    });
  }
  cancel(id: string) {
    return this.change(id, ["running", "sleeping", "waiting_question", "waiting_signal"], (r) => {
      r.status = "cancelled";
    });
  }
  finish(id: string, status: "completed" | "failed") {
    return this.change(id, ["running"], (r) => {
      r.status = status;
    });
  }
  askQuestion(id: string, question: string) {
    return this.change(id, ["running"], (r) => {
      r.question = key.parse(question);
      r.questionId = randomUUID();
      r.status = "waiting_question";
    });
  }
  answerQuestion(id: string, questionId: string, answer: Json) {
    return this.change(id, ["waiting_question"], (r) => {
      if (r.questionId !== questionId) throw Error("Stale question");
      r.result = answer;
      delete r.question;
      delete r.questionId;
      r.status = "running";
    });
  }
  waitForSignal(id: string, channel: string) {
    return this.change(id, ["running"], (r, s) => {
      s.signals = s.signals.filter((x) => x.expiresAt > this.now());
      const pending = s.signals.find(
        (x) => !x.delivered && x.workspaceKey === this.workspace && x.channel === channel,
      );
      if (pending) {
        pending.delivered = true;
        r.result = pending.payload;
        return;
      }
      r.channel = key.parse(channel);
      r.waitingOrder = ++s.sequence;
      r.status = "waiting_signal";
    });
  }
  signal(channel: string, signalKey: string, payload: Json) {
    return this.transact((s) => {
      s.signals = s.signals.filter((x) => x.expiresAt > this.now());
      const local = s.signals.filter((x) => x.workspaceKey === this.workspace);
      if (local.some((x) => x.channel === channel && x.signalKey === signalKey)) return;
      if (local.length >= 4096) throw Error("Signal buffer full");
      const waiter = s.runs
        .filter(
          (r) =>
            r.workspaceKey === this.workspace &&
            r.channel === channel &&
            r.status === "waiting_signal",
        )
        .sort((a, b) => (a.waitingOrder ?? 0) - (b.waitingOrder ?? 0))[0];
      if (waiter) {
        waiter.result = payload;
        waiter.status = "running";
        delete waiter.channel;
        delete waiter.waitingOrder;
      }
      s.signals.push({
        workspaceKey: this.workspace,
        channel,
        signalKey,
        payload,
        expiresAt: this.now() + 7 * 86400000,
        delivered: !!waiter,
      });
    });
  }
  async entries(namespace: string) {
    return (await this.store.read()).kv.filter(
      (x) => x.workspaceKey === this.workspace && x.namespace === namespace,
    );
  }
  async get(namespace: string, name: string) {
    return (await this.entries(namespace)).find((x) => x.name === name)?.value;
  }
  set(namespace: string, name: string, value: Json) {
    return this.writeValue(namespace, name, value);
  }
  delete(namespace: string, name: string) {
    return this.writeValue(namespace, name);
  }
  private writeValue(namespace: string, name: string, value?: Json) {
    return this.transact((s) => {
      s.kv = s.kv.filter(
        (x) => x.workspaceKey !== this.workspace || x.namespace !== namespace || x.name !== name,
      );
      if (value !== undefined) s.kv.push({ workspaceKey: this.workspace, namespace, name, value });
    });
  }
}
