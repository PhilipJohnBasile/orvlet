import {
  AGENT_LAUNCHER_PROTOCOL_LABELS,
  type AgentLauncherListItem,
  type AgentLauncherProtocol,
  type AgentLauncherSetupPreview,
} from "@orvlet/shared/agent-launchers";
import type { AgentPromptFit } from "@orvlet/shared/agent-prompt-fit";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";

export function AgentLauncherTargetRow({
  target,
  protocol,
  ready,
  busy,
  restoreConfirm,
  preview,
  fit,
  onLaunch,
  onSetup,
  onCheck,
  onRestore,
  onCancelRestore,
  onApply,
  onCancelPreview,
}: {
  target: AgentLauncherListItem;
  protocol: AgentLauncherProtocol;
  ready: boolean;
  busy: string | null;
  restoreConfirm: boolean;
  preview: AgentLauncherSetupPreview | null;
  fit: AgentPromptFit | null;
  onLaunch: () => void;
  onSetup: () => void;
  onCheck: () => void;
  onRestore: (force: boolean) => void;
  onCancelRestore: () => void;
  onApply: () => void;
  onCancelPreview: () => void;
}) {
  const protocolOk = target.protocols.includes(protocol);
  const reason = !target.installed
    ? null
    : !protocolOk
      ? `Needs an ${target.protocols.map((entry) => AGENT_LAUNCHER_PROTOCOL_LABELS[entry]).join(" or ")} endpoint.`
      : !ready
        ? "Choose an endpoint and a model."
        : null;
  const disabled = !target.installed || !protocolOk || !ready || busy !== null;

  return (
    <li className="space-y-2 rounded-lg border border-border px-3 py-2" data-testid={`agent-launcher-${target.id}`}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <AgentProviderIcon agentId={target.id} className="text-foreground-subtle" />
            <span className="text-ui-base font-medium text-foreground">{target.title}</span>
            <Badge variant={target.installed ? "secondary" : "outline"}>{target.installed ? "Installed" : "Not installed"}</Badge>
            {target.setup ? <Badge variant="outline">Set up</Badge> : null}
          </div>
          <p className="text-ui-sm text-foreground-subtle">{target.summary}</p>
          {target.installed && target.path ? (
            <p className="break-all font-mono text-ui-sm text-foreground-subtle select-text">{target.path}</p>
          ) : null}
          {!target.installed ? (
            <p className="break-all font-mono text-ui-sm text-foreground-subtle select-text">Install: {target.installHint}</p>
          ) : null}
          {reason ? <p className="text-ui-sm text-foreground-subtle">{reason}</p> : null}
          {target.installed && fit ? (
            <p
              className={fit.state === "wont-fit" || fit.state === "tight" ? "text-ui-sm text-foreground" : "text-ui-sm text-foreground-subtle"}
              data-testid={`agent-launcher-fit-${target.id}`}
              data-fit-state={fit.state}
              data-fit-estimated={fit.estimated ? "true" : "false"}
            >
              {promptFitText(fit)}
            </p>
          ) : null}
          {target.installed && fit?.note ? <p className="text-ui-sm text-foreground-subtle" data-testid={`agent-launcher-fit-note-${target.id}`}>{fit.note}</p> : null}
          {target.setup ? (
            <p className="break-all text-ui-sm text-foreground-subtle">
              {target.setup.path} · {target.setup.model} · {new Date(target.setup.at).toLocaleString()}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap gap-1">
          <Button type="button" size="sm" disabled={disabled} onClick={onLaunch} data-testid={`agent-launcher-launch-${target.id}`}>
            Launch
          </Button>
          {target.setupPath ? (
            <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={onSetup} data-testid={`agent-launcher-setup-${target.id}`}>
              Set up…
            </Button>
          ) : null}
          {target.setup ? (
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => onRestore(false)} data-testid={`agent-launcher-restore-${target.id}`}>
              Restore
            </Button>
          ) : null}
          {target.checkable ? (
            <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={onCheck} data-testid={`agent-launcher-check-${target.id}`}>
              {busy === `check:${target.id}` ? "Checking…" : "Check"}
            </Button>
          ) : null}
        </div>
      </div>
      {restoreConfirm ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2 text-ui-sm">
          <span>{target.setup?.path} changed after Orvlet set it up. Restore anyway replaces those changes.</span>
          <Button type="button" size="sm" variant="destructive" disabled={busy !== null} onClick={() => onRestore(true)}>
            Restore anyway
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onCancelRestore}>
            Keep my changes
          </Button>
        </div>
      ) : null}
      {preview ? (
        <div className="space-y-2 rounded-md border border-border p-2" data-testid="agent-launcher-preview">
          <p className="break-all text-ui-sm text-foreground">
            {preview.exists ? "Changes to" : "New file"} <span className="font-mono">{preview.path}</span>
          </p>
          <pre className="max-h-64 overflow-auto rounded bg-muted p-2 font-mono text-ui-xs select-text">
            {preview.diff
              .filter((line) => line.kind !== "context" || preview.diff.length < 40)
              .map((line, index) => (
                <div
                  key={index}
                  className={line.kind === "added" ? "text-success" : line.kind === "removed" ? "text-destructive" : "text-foreground-subtle"}
                >
                  {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                  {line.text}
                </div>
              ))}
          </pre>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={busy !== null} onClick={onApply} data-testid="agent-launcher-apply">
              Write this change
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={onCancelPreview}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

const formatTokens = (tokens: number) => (tokens >= 10_000 ? `${Math.round(tokens / 1000)}K` : tokens.toLocaleString("en-US"));

export function promptFitText(fit: AgentPromptFit): string {
  const size = `${fit.estimated ? "About" : "Measured"} ${formatTokens(fit.promptTokens)} tokens of startup prompt${fit.agentVersion && !fit.estimated ? ` (version ${fit.agentVersion}, ${fit.counted === "model-tokenizer" ? "counted by the model" : "estimated from characters"})` : ""}`;
  if (fit.state === "no-model" || fit.contextTokens === null) return `${size}. No model context is known for this choice, so the fit is not judged.`;
  const share = `${Math.round((fit.ratio ?? 0) * 100)}% of the ${formatTokens(fit.contextTokens)} context`;
  if (fit.state === "wont-fit") return `${size}: ${share}. It does not fit; Launch will ask first.`;
  if (fit.state === "tight") return `${size}: ${share}. Tight fit, little room is left for the conversation.`;
  return `${size}: ${share}.`;
}
