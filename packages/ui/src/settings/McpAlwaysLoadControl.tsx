import { useState } from "react";
import type { OrvletMcpInspectResult } from "@orvlet/shared";
import { MCP_ALWAYS_LOAD_TOKEN_BUDGET } from "@orvlet/shared/mcp-server-limits";
import { Switch } from "@/components/ui/switch.js";

/** Stores the user's always-load choice for one tool (specs/mcp-always-loaded-tools.md). */
export type SetToolAlwaysLoad = (toolName: string, alwaysLoad: boolean) => Promise<void>;

type InspectTool = OrvletMcpInspectResult["tools"][number];

/** The schema tokens of the tools that skip tool search, and whether they exceed the budget. */
export function alwaysLoadTotals(tools: readonly InspectTool[]): { tokens: number; overBudget: boolean } {
  const tokens = tools
    .filter((tool) => tool.alwaysLoad?.active === true)
    .reduce((sum, tool) => sum + (tool.alwaysLoad?.schemaTokens ?? 0), 0);
  return { tokens, overBudget: tokens > MCP_ALWAYS_LOAD_TOKEN_BUDGET };
}

/** The budget summary above the tool list; shown only when some tool is always loaded. */
export function AlwaysLoadSummary({ tools }: { tools: readonly InspectTool[] }) {
  const { tokens, overBudget } = alwaysLoadTotals(tools);
  if (tokens === 0) return null;
  return (
    <div
      className={
        overBudget
          ? "rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-ui-sm text-foreground"
          : "text-ui-sm text-foreground-subtle"
      }
      data-testid="mcp-always-load-summary"
      role={overBudget ? "alert" : "status"}
    >
      Always-loaded tools use about {tokens.toLocaleString("en-US")} of {MCP_ALWAYS_LOAD_TOKEN_BUDGET.toLocaleString("en-US")} schema
      tokens.
      {overBudget ? " Only the first tools within the budget are loaded; the others stay deferred." : null}
    </div>
  );
}

/** The per-tool "Always load" switch with the tool's schema size and the server's own flag. */
export function AlwaysLoadControl({
  tool,
  onSetAlwaysLoad,
  onChanged,
}: {
  tool: InspectTool;
  onSetAlwaysLoad?: SetToolAlwaysLoad;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const state = tool.alwaysLoad;
  if (!state) return null;
  const change = async (checked: boolean) => {
    if (!onSetAlwaysLoad) return;
    setBusy(true);
    setFailure(null);
    try {
      await onSetAlwaysLoad(tool.name, checked);
      onChanged();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1" data-testid={`mcp-always-load-${tool.name}`}>
      <label className="flex items-center gap-2 text-ui-sm text-foreground">
        <Switch
          aria-label={`Always load ${tool.name}`}
          data-testid={`mcp-always-load-switch-${tool.name}`}
          checked={state.active}
          disabled={busy || !onSetAlwaysLoad}
          onCheckedChange={(checked) => void change(checked)}
        />
        Always load (skips tool search)
        <span className="text-foreground-subtle">· about {state.schemaTokens.toLocaleString("en-US")} tokens</span>
      </label>
      {state.serverFlag ? (
        <p className="text-ui-sm text-foreground-subtle">
          {state.active ? "The server asks to load this tool from the start." : "The server asks to load this tool; you turned it off."}
        </p>
      ) : null}
      {failure ? (
        <p className="text-ui-sm text-destructive" role="alert">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
