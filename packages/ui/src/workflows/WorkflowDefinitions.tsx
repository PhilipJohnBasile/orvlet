// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { Definition } from "@orvlet/shared/server-workflows";
import { Empty } from "../components/ui/empty.js";
import type { WorkflowWorkbenchSnapshot } from "./workbenchTypes.js";

function triggerLabel(trigger: Definition["triggers"][number], webhookActive: boolean) {
  switch (trigger.kind) {
    case "interval":
      return `Interval · every ${trigger.everyMs} ms`;
    case "daily": {
      const hour = String(Math.floor(trigger.minuteUTC / 60)).padStart(2, "0");
      const minute = String(trigger.minuteUTC % 60).padStart(2, "0");
      return `Daily · ${hour}:${minute} UTC`;
    }
    case "webhook":
      return `Webhook · ${webhookActive ? "Active" : "Inactive"} · ${trigger.perMinute} per minute`;
    case "issue":
      return `Issue · ${trigger.event}`;
    case "pr":
      return `Pull request · ${trigger.event}`;
  }
}

export function WorkflowDefinitions({
  definitions,
  hooks,
}: Pick<WorkflowWorkbenchSnapshot, "definitions" | "hooks">) {
  const latest = new Map<string, number>();
  for (const definition of definitions) {
    latest.set(definition.id, Math.max(latest.get(definition.id) ?? 0, definition.version));
  }
  const activeHooks = new Set(hooks.map((hook) => JSON.stringify([hook.workflow, hook.version])));

  return (
    <section aria-label="Workflow definitions" className="min-w-0 border-b border-border p-4">
      <h2 className="text-ui-lg font-semibold">Definitions</h2>
      {definitions.length === 0 ? <Empty title="No workflow definitions" /> : (
        <ul className="mt-2 divide-y divide-border">
          {definitions.map((definition) => {
            const versionKey = JSON.stringify([definition.id, definition.version]);
            const current = definition.version === latest.get(definition.id);
            return (
              <li key={versionKey} className="space-y-1 py-2">
                <h3 className="break-words font-medium">{definition.id} · Version {definition.version}</h3>
                <p className="text-ui-sm text-foreground-subtle">
                  {current ? "Current version" : "Earlier version"}
                </p>
                {definition.triggers.length === 0 ? (
                  <p className="text-ui-sm text-foreground-subtle">Manual starts only</p>
                ) : (
                  <ul className="space-y-1 break-words text-ui-sm text-foreground-subtle">
                    {definition.triggers.map((trigger) => (
                      <li key={JSON.stringify(trigger)}>
                        {triggerLabel(trigger, current && activeHooks.has(versionKey))}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
