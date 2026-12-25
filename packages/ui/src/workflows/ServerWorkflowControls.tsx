// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ReactNode } from "react";
import { workflowCommand, type Definition, type WorkflowCommand } from "@orvlet/shared/server-workflows";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { Textarea } from "../components/ui/textarea.js";
import { WorkflowActionForm } from "./WorkflowActions.js";
import type { WorkflowRun } from "./workbenchTypes.js";

type Send = (command: WorkflowCommand) => Promise<void>;
function Field({ label, name, type = "text" }: { label: string; name: string; type?: string }) {
  return (
    <label className="block space-y-1">
      <span>{label}</span>
      <Input name={name} required type={type} maxLength={512} />
    </label>
  );
}

function CommandForm({ label, children, build, send }: {
  label: string;
  children?: ReactNode;
  build: (fields: FormData) => unknown;
  send: Send;
}) {
  return (
    <WorkflowActionForm submitLabel={label} invalidMessage="Check the values and JSON format."
      rejectedMessage="The workflow owner declined the request. Refresh and check the current version and run state."
      successMessage="Request accepted."
      submit={(fields) => {
        try {
          const result = workflowCommand.safeParse(build(fields));
          if (result.success) return send(result.data);
        } catch { return; }
      }}>
      {children}
    </WorkflowActionForm>
  );
}

function DefinitionActions({ definition, send }: { definition: Definition; send: Send }) {
  const target = { workflow: definition.id, version: definition.version };
  return (
    <details className="border-t border-border py-2">
      <summary className="cursor-pointer break-words font-medium">{definition.id} · Version {definition.version} controls</summary>
      <div className="mt-3 grid gap-4 md:grid-cols-2">
        <CommandForm label="Start run" build={(f) => ({ kind: "start", workflow: definition.id, startKey: f.get("startKey") })} send={send}>
          <Field name="startKey" label="Start key" />
        </CommandForm>
        {definition.triggers.map((trigger) => {
          const { kind } = trigger;
          if (kind === "interval" || kind === "daily") return null;
          const event = "event" in trigger ? trigger.event : undefined;
          const label = kind === "webhook" ? "webhook" : `${kind === "pr" ? "pull request" : "issue"} · ${event}`;
          return (
            <div className="space-y-3" key={JSON.stringify(trigger)}>
              {kind === "webhook" && (
                <CommandForm label="Activate webhook" send={send} build={(f) => ({
                  kind: "activateWebhook", ...target, ownerApproved: f.get("approve") === "on",
                })}>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" name="approve" required />
                    Allow webhook deliveries for this version
                  </label>
                </CommandForm>
              )}
              <CommandForm label={`Submit ${label}`} send={send} build={(f) => ({
                kind, ...target, deliveryId: f.get("deliveryId"), ...(event ? { event } : {}),
              })}>
                <Field label="Delivery ID" name="deliveryId" />
              </CommandForm>
            </div>
          );
        })}
      </div>
    </details>
  );
}

export function ServerWorkflowControls({ send, definitions, refresh }: {
  send: Send; definitions: readonly Definition[]; refresh?: () => void;
}) {
  const current = new Map<string, Definition>();
  for (const entry of definitions) {
    if ((current.get(entry.id)?.version ?? 0) < entry.version) current.set(entry.id, entry);
  }
  return (
    <section aria-label="Workflow controls" className="space-y-3 border-b border-border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Workflow controls</h2>
        <Button type="button" size="sm" variant="outline" onClick={refresh}>Refresh live runs</Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Submit deliveries from this desktop. Registration and starts record run state without authorizing tools or opening a listener.
      </p>
      <details>
        <summary className="cursor-pointer font-medium">Register a workflow version</summary>
        <div className="mt-3">
          <CommandForm label="Register version" send={send} build={(f) => ({
            kind: "register", definition: {
              id: f.get("workflow"), version: Number(f.get("version")), triggers: JSON.parse(String(f.get("triggers"))),
            },
          })}>
            <Field name="workflow" label="Workflow ID" />
            <Field name="version" label="Version" type="number" />
            <label className="block space-y-1">
              <span>Triggers (JSON array)</span>
              <Textarea name="triggers" required defaultValue="[]" maxLength={65536} />
            </label>
            <p className="text-ui-sm text-foreground-subtle">
              Use [] for manual starts or <code>{'[{"kind":"interval","everyMs":3600000}]'}</code> for hourly runs.
              A new version keeps previous runs and their start keys.
            </p>
          </CommandForm>
        </div>
      </details>
      {[...current.values()].map((entry) => (
        <DefinitionActions key={JSON.stringify([entry.id, entry.version])} definition={entry} send={send} />
      ))}
      <details>
        <summary className="cursor-pointer font-medium">Edit stored values</summary>
        <div className="mt-3 grid gap-4 md:grid-cols-2">
          <CommandForm label="Save value" send={send} build={(f) => ({
            kind: "set", namespace: f.get("namespace"), name: f.get("name"), value: JSON.parse(String(f.get("value"))),
          })}>
            <Field name="namespace" label="Namespace" /><Field name="name" label="Key" />
            <label className="block space-y-1"><span>Value (JSON)</span><Textarea name="value" required maxLength={65536} /></label>
          </CommandForm>
          <CommandForm label="Delete value" send={send} build={(f) => ({
            kind: "delete", namespace: f.get("namespace"), name: f.get("name"),
          })}>
            <Field name="namespace" label="Namespace" /><Field name="name" label="Key" />
          </CommandForm>
        </div>
      </details>
    </section>
  );
}

export function WorkflowRunControls({ run, send, inspect }: {
  run: WorkflowRun; send: Send; inspect?: (runId: string, taskId: string) => Promise<void>;
}) {
  const runId = run.id;
  const pending = ["running", "waiting_question", "waiting_signal", "sleeping"].includes(run.status);
  return (
    <details>
      <summary className="cursor-pointer font-medium">Selected run controls</summary>
      <div className="mt-3 space-y-3">
        {run.status === "running" && <>
          <CommandForm label="Sleep until" send={send} build={(f) => ({
            kind: "sleep", runId, wakeAt: Date.parse(String(f.get("wakeAt"))),
          })}><Field name="wakeAt" label="Wake time (local)" type="datetime-local" /></CommandForm>
          <CommandForm label="Wait for signal" send={send} build={(f) => ({ kind: "wait", runId, channel: f.get("channel") })}>
            <Field name="channel" label="Channel" />
          </CommandForm>
          <CommandForm label="Ask question" send={send} build={(f) => ({ kind: "ask", runId, question: f.get("question") })}>
            <Field name="question" label="Question" />
          </CommandForm>
          <CommandForm label="Complete run" send={send} build={() => ({ kind: "finish", runId, status: "completed" })} />
        </>}
        {run.status === "sleeping" && <CommandForm label="Resume run" send={send} build={() => ({ kind: "resume", runId })} />}
        {pending && <CommandForm label="Cancel run" send={send} build={() => ({ kind: "cancel", runId })} />}
        {inspect && <WorkflowActionForm submitLabel="Inspect subagent" invalidMessage="Enter a child task ID."
          successMessage="Loaded the selected task." rejectedMessage="No matching subagent is available in this workspace."
          submit={(f) => {
            const taskId = String(f.get("taskId")).trim();
            if (taskId) return inspect(runId, taskId);
          }}>
          <Field name="taskId" label="Related child task ID" />
        </WorkflowActionForm>}
      </div>
    </details>
  );
}
