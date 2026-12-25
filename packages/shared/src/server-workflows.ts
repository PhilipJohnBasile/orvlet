import { z } from "zod";
import { isRemoteWorkspaceIdentity } from "./remote-workspace-identity.js";

export const key = z.string().min(1).max(512).regex(/\S/);
const integer = z.number().int().nonnegative();
const trigger = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("interval"), everyMs: integer.positive() }),
  z.strictObject({ kind: z.literal("daily"), minuteUTC: integer.max(1439) }),
  z.strictObject({ kind: z.literal("webhook"), perMinute: integer.positive().max(60) }),
  ...(["issue", "pr"] as const).map((kind) =>
    z.strictObject({ kind: z.literal(kind), event: key }),
  ),
]);
export const definition = z.strictObject({
  id: key,
  version: integer.positive(),
  workspaceKey: key,
  triggers: z
    .array(trigger)
    .max(32)
    .refine((triggers) => {
      const routes = triggers.map((t) =>
        "event" in t ? JSON.stringify([t.kind, t.event]) : t.kind,
      );
      return new Set(routes).size === routes.length;
    }, "Duplicate workflow trigger route"),
});
export const run = z
  .strictObject({
    id: key,
    workflow: key,
    workspaceKey: key,
    version: integer,
    startKey: z.string().min(1),
    status: z.enum([
      "running",
      "sleeping",
      "waiting_signal",
      "waiting_question",
      "completed",
      "failed",
      "cancelled",
    ]),
    wakeAt: integer.optional(),
    channel: key.optional(),
    question: key.optional(),
    questionId: key.optional(),
    result: z.json().optional(),
    waitingOrder: integer.optional(),
  })
  .refine((r) => {
    if (r.status === "sleeping") return r.wakeAt !== undefined;
    if (r.status === "waiting_signal")
      return r.channel !== undefined && r.waitingOrder !== undefined;
    if (r.status === "waiting_question")
      return r.question !== undefined && r.questionId !== undefined;
    return true;
  }, "Durable wait is missing its continuation");
export const signalEntry = z.strictObject({
  workspaceKey: key,
  channel: key,
  signalKey: key,
  expiresAt: integer,
  delivered: z.boolean(),
  payload: z.json(),
});
export const kvEntry = z.strictObject({
  workspaceKey: key,
  namespace: key,
  name: key,
  value: z.json(),
});
export const snapshot = z.strictObject({
  format: z.literal(1),
  definitions: z.array(definition),
  runs: z.array(run),
  signals: z.array(signalEntry),
  kv: z.array(kvEntry),
  sequence: integer,
  hooks: z.array(
    z.strictObject({
      workspaceKey: key,
      workflow: key,
      version: integer,
      minute: integer,
      count: integer,
    }),
  ),
});
export const diagnostic = z.enum([
  "nondeterministic-trigger",
  "unbounded-webhook",
  "missing-start-key",
  "unsafe-replay",
  "missing-approval",
]);
export type State = z.infer<typeof snapshot>;
export type Definition = z.infer<typeof definition>;
export type Json = z.infer<ReturnType<typeof z.json>>;

// Desktop commands carry a live source route. The Host derives the durable workspace key.
export const workflowScope = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("local"),
    workspacePath: key,
    workspaceIdentity: key
      .transform((value) => value.trim())
      .refine(
        (value) => !isRemoteWorkspaceIdentity(value),
        "Local workflow scope cannot use a remote workspace identity",
      )
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("remote"),
    workspacePath: key,
    workspaceIdentity: key.transform((value) => value.trim()),
    remoteSessionId: key,
  }),
]);
const runId = { runId: key };
const target = { workflow: key, version: integer.positive() };
const jsonValue = z.json().refine((value) => JSON.stringify(value).length <= 65_536);
export const workflowCommand = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("register"), definition: definition.omit({ workspaceKey: true }) }),
  z.strictObject({ kind: z.literal("start"), workflow: key, startKey: key }),
  z.strictObject({ kind: z.literal("activateWebhook"), ...target, ownerApproved: z.literal(true) }),
  z.strictObject({ kind: z.literal("webhook"), ...target, deliveryId: key }),
  z.strictObject({ kind: z.literal("issue"), ...target, deliveryId: key, event: key }),
  z.strictObject({ kind: z.literal("pr"), ...target, deliveryId: key, event: key }),
  z.strictObject({ kind: z.literal("sleep"), ...runId, wakeAt: integer.max(8_640_000_000_000_000) }),
  z.strictObject({ kind: z.literal("resume"), ...runId }),
  z.strictObject({ kind: z.literal("cancel"), ...runId }),
  z.strictObject({ kind: z.literal("finish"), ...runId, status: z.enum(["completed", "failed"]) }),
  z.strictObject({ kind: z.literal("wait"), ...runId, channel: key }),
  z.strictObject({ kind: z.literal("signal"), channel: key, signalKey: key, payload: jsonValue }),
  z.strictObject({ kind: z.literal("ask"), ...runId, question: key }),
  z.strictObject({ kind: z.literal("answer"), ...runId, questionId: key, answer: jsonValue }),
  z.strictObject({ kind: z.literal("set"), namespace: key, name: key, value: jsonValue }),
  z.strictObject({ kind: z.literal("delete"), namespace: key, name: key }),
]);
export const workflowRequest = z.strictObject({ scope: workflowScope, command: workflowCommand });
export const workflowProjection = snapshot.omit({ format: true, sequence: true }).extend({
  workspaceKey: key,
}).refine(({ workspaceKey, definitions, runs, hooks, signals, kv }) =>
  [definitions, runs, hooks, signals, kv].every((entries) =>
    entries.every((entry) => entry.workspaceKey === workspaceKey)));
export const workflowInspection = z.strictObject({ scope: workflowScope, ...runId, taskId: key });
export const workflowSubagent = z.strictObject({
  workspaceKey: key, ...runId, taskId: key,
  transcript: z.array(z.strictObject({ id: key, subagent: key, text: z.string().max(4096) })).max(20),
  pullRequests: z.array(z.strictObject({ url: z.string().max(600), title: key })).max(20),
});
export type WorkflowScope = z.infer<typeof workflowScope>;
export type WorkflowCommand = z.infer<typeof workflowCommand>;
export type WorkflowProjection = z.infer<typeof workflowProjection>;
export type WorkflowInspection = z.infer<typeof workflowInspection>;
export type WorkflowSubagent = z.infer<typeof workflowSubagent>;
