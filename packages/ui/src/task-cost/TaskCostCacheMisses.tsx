import { promptCacheMissCauseLabel, type PromptCacheMissUsage } from "@orvlet/shared";

/** The usage owner supplied these facts; the presentation does not infer another cause. */
export function TaskCostCacheMisses({ misses, truncated }: {
  misses: readonly PromptCacheMissUsage[];
  truncated?: boolean;
}) {
  return (
    <section className="space-y-2" data-task-cost-cache-misses="">
      <h3 className="text-ui-sm font-medium text-foreground">Prompt cache misses</h3>
      <div className="max-h-64 overflow-auto rounded-md border border-border">
        <ul className="divide-y divide-border text-ui-sm">
          {misses.map((miss) => (
            <li className="space-y-1 px-3 py-2" key={`${miss.sessionId}:${miss.requestId}`}>
              <div className="text-foreground">Likely cause: {promptCacheMissCauseLabel(miss.cause)}.</div>
              <div className="break-all text-ui-xs text-foreground-subtle">
                {miss.depth === 0 ? "This task" : `${miss.agentType || "Child agent"} · ${miss.sessionId}`}
                {" · "}{miss.providerId}/{miss.modelId}
              </div>
              <div className="break-all font-mono text-ui-xs text-foreground-subtlest">
                {miss.requestId}{" · "}<time dateTime={new Date(miss.recordedAt).toISOString()}>
                  {new Date(miss.recordedAt).toLocaleString("en-US")}
                </time>
              </div>
            </li>
          ))}
        </ul>
      </div>
      {truncated ? <p className="text-ui-xs text-foreground-subtle">Showing the latest 200 recorded cache misses.</p> : null}
    </section>
  );
}
