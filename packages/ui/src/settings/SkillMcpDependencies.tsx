import { useState } from "react";
import { sameProjectMcpLaunch } from "@orvlet/shared/project-mcp-approval";
import type { SkillMcpDependency } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  useSkillMcpDependencies,
  type SkillMcpDependencyTarget,
} from "./useSkillMcpDependencies.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function SkillMcpDependencies({
  onManage,
  ...target
}: SkillMcpDependencyTarget & { onManage: (scope: "user" | "workspace") => void }) {
  const state = useSkillMcpDependencies(target);
  const [review, setReview] = useState<{
    owner: object;
    dependency: SkillMcpDependency;
    fingerprint: string;
  } | null>(null);
  const [destination, setDestination] = useState<"user" | "workspace">("workspace");
  const active = review?.owner === state.scope ? review : null;
  const remote = Boolean(target.workspaceIdentity?.trim());
  const scope = remote ? "workspace" : destination;
  return (
    <section
      className="min-w-0 space-y-3 border-t border-border pt-4"
      data-testid="skill-mcp-dependencies"
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-ui-base font-medium">MCP dependencies</h3>
        <Button
          size="sm"
          variant="ghost"
          disabled={state.loading || state.installing || !target.rpcReady}
          onClick={() => {
            setReview(null);
            void state.refresh();
          }}
        >
          Refresh dependencies
        </Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Declarations from this installed skill. Reviewing or saving them does not start a server or
        grant tool permissions.
      </p>
      {!target.rpcReady ? (
        <p>Connect to this workspace to read its dependencies.</p>
      ) : state.loading ? (
        <p>Reading dependencies…</p>
      ) : null}
      {state.error || state.data?.error ? (
        <p role="alert" className="break-words text-ui-sm text-destructive">
          {state.error || state.data?.error}
        </p>
      ) : null}
      {state.success ? (
        <p role="status" className="text-ui-sm">
          {state.success}
        </p>
      ) : null}
      {state.data?.sourcePath ? (
        <p className="break-all font-mono text-ui-xs text-foreground-subtle">
          {state.data.sourcePath} ({state.data.sourceFormat})
        </p>
      ) : null}
      {state.data && !state.data.error && state.data.dependencies.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">
          This skill declares no MCP dependencies.
        </p>
      ) : null}
      {state.data?.dependencies.map((dependency) => {
        const configured = state.servers.filter(
          (server) => server.name.toLowerCase() === dependency.name.toLowerCase(),
        );
        const matches = configured.filter(
          (server) => dependency.config && sameProjectMcpLaunch(server.config, dependency.config),
        );
        return (
          <div
            key={dependency.id}
            className="min-w-0 space-y-2 rounded-lg border border-border p-3"
            data-dependency-name={dependency.name}
          >
            <h4 className="break-words text-ui-base font-medium">{dependency.name}</h4>
            {dependency.description ? (
              <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">
                {dependency.description}
              </p>
            ) : null}
            {dependency.error ? (
              <p className="text-ui-sm text-destructive">{dependency.error}</p>
            ) : configured.length ? (
              <p className="text-ui-sm">
                {matches.length === configured.length
                  ? `Configured (${matches.map((server) => `${server.scope}, ${server.enabled === false ? "disabled" : "enabled"}`).join("; ")}). Runtime connection has not been checked here.`
                  : "Name conflict: a configured server has different settings. No entry will be overwritten."}
              </p>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={state.installing || !dependency.config}
                onClick={() =>
                  setReview({
                    owner: state.scope,
                    dependency,
                    fingerprint: state.data!.fingerprint,
                  })
                }
              >
                Review {dependency.name}
              </Button>
            )}
          </div>
        );
      })}
      {active ? (
        <div
          className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
          data-testid="skill-mcp-review"
        >
          <h4 className="break-words text-ui-base font-medium">Review {active.dependency.name}</h4>
          <p className="text-ui-sm">
            Save the exact declaration below as disabled. A command may execute code when you later
            enable it. Review its source and settings first.
          </p>
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded bg-background p-2 font-mono text-ui-xs">
            {JSON.stringify(active.dependency.config, null, 2)}
          </pre>
          <p className="break-all text-ui-sm">
            Destination: {target.workspaceIdentity?.trim() || "Local Host"} · {target.workspacePath}
          </p>
          <label className="flex items-center gap-2 text-ui-sm">
            Install scope
            <Select disabled={state.installing || remote} value={scope} onValueChange={(nextValue) => setDestination(nextValue === "user" ? "user" : "workspace")}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Dependency install scope">
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value="workspace">This workspace</SelectItem>
              {!remote ? <SelectItem value="user">This Host's user settings</SelectItem> : null}
            </SelectContent>
</Select>
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={state.installing}
              onClick={() => {
                void state
                  .install(active.dependency.id, active.fingerprint, scope)
                  .then((saved) => {
                    if (saved) setReview(null);
                  });
              }}
            >
              {state.installing ? "Saving…" : "Install disabled"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={state.installing}
              onClick={() => setReview(null)}
            >
              Cancel dependency review
            </Button>
          </div>
        </div>
      ) : null}
      {state.data ? (
        <Button
          size="sm"
          variant="outline"
          disabled={state.installing}
          onClick={() => onManage(scope)}
        >
          Open MCP settings
        </Button>
      ) : null}
    </section>
  );
}
