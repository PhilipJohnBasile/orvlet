import { ShieldCheck } from "lucide-react";
import type { ProjectEnvironmentState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";

function CommandBlock({ label, command }: { label: string; command: string }) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="text-ui-sm font-medium text-foreground">{label}</div>
      <pre className="max-h-40 overflow-auto rounded-md border border-border bg-card px-2 py-1.5 font-mono text-ui-sm whitespace-pre-wrap break-all text-foreground">
        {command}
      </pre>
    </div>
  );
}

/**
 * Review-before-enable dialog: lists every command in the exact file content being enabled
 * (specs/project-environments.md, "Trust and enablement").
 */
export function EnvironmentTrustDialog({
  open,
  state,
  busy,
  onOpenChange,
  onEnable,
}: {
  open: boolean;
  state: ProjectEnvironmentState | null;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onEnable: (contentHash: string) => void;
}) {
  const file = state?.file;
  const definition = file?.status === "ok" ? file.definition : null;
  const secretNames = definition ? [...new Set(Object.values(definition.secrets))] : [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-testid="environment-trust-dialog">
        <DialogHeader>
          <DialogTitle>Enable this project's environment?</DialogTitle>
          <DialogDescription>
            {state?.trust === "changed"
              ? "The environment file changed since you enabled it. "
              : ""}
            These commands come from {file?.filePath ?? "the environment file"} and run on this computer
            with your permissions when you start them, and setup and cleanup run when worktrees are
            created or removed. Enable it only if you trust this project.
          </DialogDescription>
        </DialogHeader>
        {definition ? (
          <div className="max-h-[55vh] min-w-0 space-y-3 overflow-y-auto pr-1">
            {definition.setup ? <CommandBlock label="Setup script" command={definition.setup.script} /> : null}
            {definition.cleanup ? (
              <CommandBlock label="Cleanup script" command={definition.cleanup.script} />
            ) : null}
            {definition.actions.map((action) => (
              <CommandBlock key={action.id} label={`Action: ${action.name}`} command={action.command} />
            ))}
            {definition.servers.map((server) => (
              <CommandBlock key={server.id} label={`Dev server: ${server.name}`} command={server.command} />
            ))}
            {Object.keys(definition.env).length > 0 ? (
              <CommandBlock
                label="Environment variables"
                command={Object.entries(definition.env)
                  .map(([name, value]) => `${name}=${value}`)
                  .join("\n")}
              />
            ) : null}
            {secretNames.length > 0 ? (
              <div className="text-ui-sm text-foreground-subtle">
                Uses saved secrets: {secretNames.join(", ")}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="text-ui-base text-foreground-subtle">
            Only a valid environment file can be enabled.
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!definition || busy || file?.status !== "ok"}
            data-testid="environment-trust-enable"
            onClick={() => {
              if (file?.status === "ok") onEnable(file.contentHash);
            }}
          >
            <ShieldCheck className="size-4" />
            Enable environment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
