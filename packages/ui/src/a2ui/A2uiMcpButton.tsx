// A Button of an A2UI surface from an MCP server whose action is `callMcpTool` / `updateDataModel`
// (specs/a2ui-surfaces.md, "MCP catalog"). The user's click is the request: it sends one tools/call to
// the server that produced the surface, through the task's MCP path, so the task's approvals apply.
import { useState, type ReactNode } from "react";
import {
  a2uiMcpResultValue,
  failingA2uiChecks,
  finishA2uiMcpAction,
  type A2uiEvalContext,
  type A2uiMcpPlan,
} from "@orvlet/shared/a2ui";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";
import { ChecksList, prop, type SurfaceRuntime } from "./A2uiParts.js";

export function A2uiMcpButton({ id, props, context, runtime, plan, children }: { id: string; props: Record<string, unknown>; context: A2uiEvalContext; runtime: SurfaceRuntime; plan: A2uiMcpPlan; children: ReactNode }) {
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  const failing = failingA2uiChecks(prop(props, "checks"), context);
  const variant = prop(props, "variant") === "primary" ? "default" : prop(props, "variant") === "borderless" ? "ghost" : "outline";
  const refused = plan.kind === "refused" ? `Refused: ${plan.path}: ${plan.reason}` : null;
  const needsCall = plan.kind === "mcp" && plan.call !== null;
  const unavailable = refused ?? (needsCall && !runtime.mcp?.call ? "Tools can be called only from the conversation this surface belongs to." : null);
  const press = async () => {
    if (plan.kind !== "mcp") return;
    setPending(true);
    let result: ReturnType<typeof a2uiMcpResultValue> | null = null;
    try {
      if (plan.call && runtime.mcp) {
        setStatus(`Waiting for approval to run ${plan.call.tool} on ${runtime.mcp.serverName} in the task…`);
        const outcome = await runtime.mcp.call(plan.call.tool, plan.call.arguments);
        result = a2uiMcpResultValue(outcome);
        if (outcome.isError === true) {
          const text = typeof (result as { text?: unknown }).text === "string" ? (result as { text: string }).text : "";
          setStatus(`${plan.call.tool} did not run or reported an error${text ? `: ${text.slice(0, 200)}` : ""}. Nothing was written.`);
          return;
        }
      }
      const finish = finishA2uiMcpAction(plan, result, context);
      for (const write of finish.writes) runtime.setValue(write.pointer, write.value);
      setStatus([plan.call ? `Ran ${plan.call.tool} on ${runtime.mcp?.serverName ?? ""}.` : "Done.", `Wrote ${finish.writes.length} ${finish.writes.length === 1 ? "value" : "values"}.`, ...finish.skipped].join(" "));
    } catch (error) {
      logger.warn("[a2ui] an MCP action failed", { error: error instanceof Error ? error.message : String(error) });
      setStatus(`Not run: ${error instanceof Error ? error.message.slice(0, 200) : "the tool call failed"}. Nothing was written.`);
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Button
        type="button"
        size="sm"
        variant={variant}
        disabled={failing.length > 0 || pending || Boolean(unavailable)}
        aria-busy={pending}
        title={unavailable ?? undefined}
        data-a2ui-action={needsCall ? "callMcpTool" : "updateDataModel"}
        data-a2ui-component-id={id}
        onClick={() => void press()}
        className="h-auto min-h-7 whitespace-normal"
      >
        {children}
      </Button>
      <ChecksList messages={failing} />
      {plan.kind === "mcp" && plan.call && runtime.mcp ? (
        <span className="text-ui-xs text-foreground-subtle">
          Runs {plan.call.tool} on {runtime.mcp.serverName} when you press it, through this task’s tool approvals.
        </span>
      ) : null}
      {unavailable ? (
        <span className="text-ui-xs text-foreground-subtle" data-a2ui-refusal={plan.kind === "refused" ? plan.path : undefined}>
          {unavailable}
        </span>
      ) : null}
      <span role="status" className="text-ui-xs text-foreground-subtle" data-a2ui-mcp-status="">
        {status}
      </span>
    </div>
  );
}
