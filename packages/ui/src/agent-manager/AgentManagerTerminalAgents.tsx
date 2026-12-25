// Terminal agents in the Agent Manager (specs/herdr-integration.md, "Surfaces"): agents in the user's
// herdr sessions with their status. Read shows recent output as plain text; Send text and Prompt
// show the exact text in a confirmation before anything is sent.
import { useEffect, useRef, useState } from "react";
import { TerminalSquareIcon } from "lucide-react";
import type {
  HerdPaneView,
  IHerdPaneService,
  IHerdService,
  OrvletPaneView,
} from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { logger } from "@/logger.js";
import { HERD_MAX_SEND_TEXT, herdStatusLabel } from "@/herd/herdStatusText.js";
import { useHerdrSessions } from "@/herd/useHerdrSessions.js";
import { useOrvletPaneWatch } from "@/herd/useOrvletPanes.js";
import {
  useAgentManagerTerminalEndpoints,
  type AgentManagerTerminalEndpoint,
} from "./useAgentManagerTerminalEndpoints.js";

function PaneRow({
  service,
  socketPath,
  pane,
}: {
  service: IHerdService;
  socketPath: string;
  pane: HerdPaneView;
}) {
  const confirm = useConfirmDialog();
  const [output, setOutput] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const name = pane.agent ?? "Shell";
  const run = (action: () => Promise<unknown>) =>
    void action().then(
      () => setError(null),
      (failure: unknown) => {
        logger.warn("[herd] pane action failed", failure);
        setError(failure instanceof Error ? failure.message : "The action failed.");
      },
    );
  const send = async (kind: "prompt" | "text") => {
    if (!draft || draft.length > HERD_MAX_SEND_TEXT) return;
    const confirmed = await confirm({
      title: kind === "prompt" ? `Prompt ${name}?` : `Send text to ${name}?`,
      // The exact text, in full: longer text cannot be sent.
      description: draft,
      confirmLabel: kind === "prompt" ? "Prompt" : "Send",
      testId: "herd-send-confirmation",
    });
    if (!confirmed) return;
    run(async () => {
      if (kind === "prompt")
        await service.promptHerdrAgent({ socketPath, paneId: pane.paneId, text: draft });
      else await service.sendHerdrPaneText({ socketPath, paneId: pane.paneId, text: draft });
      setDraft("");
    });
  };
  return (
    <li
      className="flex flex-col gap-1 rounded-xl px-2 py-1.5"
      data-testid="agent-manager-terminal-agent"
    >
      <div className="flex min-w-0 items-center gap-2">
        <TerminalSquareIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui-base font-medium text-foreground">{name}</span>
          <span className="truncate text-ui-sm text-foreground-subtle">
            {pane.workspaceLabel} › {pane.tabLabel} · {pane.paneId}
          </span>
        </span>
        <span className="text-ui-sm text-foreground-subtle" data-testid="terminal-agent-status">
          {herdStatusLabel(pane.status)}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => run(() => service.focusHerdrPane({ socketPath, paneId: pane.paneId }))}
        >
          Focus
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() =>
            run(async () =>
              setOutput(
                await service.readHerdrPane({ socketPath, paneId: pane.paneId, lines: 40 }),
              ),
            )
          }
        >
          Read
        </Button>
      </div>
      {output !== null ? (
        <pre
          className="max-h-48 overflow-auto rounded-lg bg-surface-subtle p-2 text-ui-sm whitespace-pre-wrap"
          data-testid="terminal-agent-output"
        >
          {output}
        </pre>
      ) : null}
      <div className="flex items-center gap-2">
        <input
          className="min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 py-1 text-ui-sm"
          aria-label={`Text for ${name}`}
          value={draft}
          maxLength={HERD_MAX_SEND_TEXT}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!draft || draft.length > HERD_MAX_SEND_TEXT}
          onClick={() => void send("text")}
        >
          Send text
        </Button>
        {pane.agent ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!draft || draft.length > HERD_MAX_SEND_TEXT}
            onClick={() => void send("prompt")}
          >
            Prompt
          </Button>
        ) : null}
      </div>
      {error ? <span className="text-ui-sm text-destructive">{error}</span> : null}
    </li>
  );
}

function OrvletPaneRow({ service, pane }: { service: IHerdPaneService; pane: OrvletPaneView }) {
  const confirm = useConfirmDialog();
  const [output, setOutput] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const name = pane.agent ?? "Shell";
  const run = (action: () => Promise<unknown>) =>
    void action().then(
      () => setError(null),
      (failure: unknown) => {
        logger.warn("[herd] terminal pane action failed", failure);
        setError(failure instanceof Error ? failure.message : "The action failed.");
      },
    );
  const live = useRef({ active: false });
  useEffect(() => {
    const admission = { active: true };
    live.current = admission;
    return () => {
      admission.active = false;
    };
  }, [service, pane.terminalId]);
  const send = async () => {
    const admission = live.current;
    if (!draft || draft.length > HERD_MAX_SEND_TEXT) return;
    const confirmed = await confirm({
      title: `Send text to ${name}?`,
      description: draft,
      confirmLabel: "Send",
      testId: "herd-send-confirmation",
    });
    if (!confirmed || !admission.active) return;
    run(async () => {
      await service.sendOrvletPaneText({ terminalId: pane.terminalId, text: draft });
      setDraft("");
    });
  };
  return (
    <li
      className="flex flex-col gap-1 rounded-xl px-2 py-1.5"
      data-testid="agent-manager-orvlet-pane"
    >
      <div className="flex min-w-0 items-center gap-2">
        <TerminalSquareIcon aria-hidden className="size-4 shrink-0 text-foreground-subtle" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui-base font-medium text-foreground">{name}</span>
          <span className="truncate text-ui-sm text-foreground-subtle">
            {pane.title ?? pane.cwd}
          </span>
        </span>
        <span className="text-ui-sm text-foreground-subtle" data-testid="orvlet-pane-status">
          {herdStatusLabel(pane.status)}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() =>
            run(async () => {
              setOutput(await service.readOrvletPane({ terminalId: pane.terminalId, lines: 40 }));
              await service.acknowledgeOrvletPane({ terminalId: pane.terminalId });
            })
          }
        >
          Read
        </Button>
      </div>
      {output !== null ? (
        <pre
          className="max-h-48 overflow-auto rounded-lg bg-surface-subtle p-2 text-ui-sm whitespace-pre-wrap"
          data-testid="orvlet-pane-output"
        >
          {output}
        </pre>
      ) : null}
      <div className="flex items-center gap-2">
        <input
          className="min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 py-1 text-ui-sm"
          aria-label={`Text for ${name}`}
          value={draft}
          maxLength={HERD_MAX_SEND_TEXT}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!draft}
          onClick={() => void send()}
        >
          Send text
        </Button>
      </div>
      {error ? <span className="text-ui-sm text-destructive">{error}</span> : null}
    </li>
  );
}

function TerminalEndpoint({ endpoint }: { endpoint: AgentManagerTerminalEndpoint }) {
  const [revision, setRevision] = useState(0);
  const { panes: allPanes, status } = useOrvletPaneWatch(endpoint.service, revision);
  const panes = allPanes.filter((pane) => pane.agent !== null);
  if (!endpoint.remote && panes.length === 0 && status !== "disconnected") return null;
  return (
    <div
      data-testid="agent-manager-terminal-endpoint"
      data-endpoint-key={endpoint.key}
      className="flex flex-col gap-1"
    >
      <h2 className="px-2 py-1 text-ui-sm font-medium text-foreground-subtle">
        {endpoint.remote ? `Terminal agents · ${endpoint.label}` : endpoint.label}
      </h2>
      {status !== "live" ? (
        <div
          className="flex items-center gap-2 px-2 text-ui-sm text-foreground-subtle"
          role="status"
        >
          <span>{status === "connecting" ? "Connecting…" : "Disconnected"}</span>
          {status === "disconnected" && endpoint.service ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setRevision((value) => value + 1)}
            >
              Retry
            </Button>
          ) : null}
        </div>
      ) : endpoint.remote && panes.length === 0 ? (
        <span className="px-2 text-ui-sm text-foreground-subtle">No terminal agents</span>
      ) : null}
      <ul className="flex flex-col gap-1" data-testid="agent-manager-orvlet-panes">
        {panes.map((pane) => (
          <OrvletPaneRow key={pane.terminalId} service={endpoint.service!} pane={pane} />
        ))}
      </ul>
    </div>
  );
}

export function AgentManagerTerminalAgents() {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.herdService ?? null;
  const endpoints = useAgentManagerTerminalEndpoints();
  const sessions = useHerdrSessions(service);

  if ((!service || sessions.length === 0) && endpoints.length === 0) return null;
  return (
    <section
      aria-label="Terminal agents"
      data-testid="agent-manager-terminal-agents"
      className="flex flex-col gap-1"
    >
      {endpoints.map((endpoint) => (
        <TerminalEndpoint key={endpoint.key} endpoint={endpoint} />
      ))}
      {sessions.length > 0 ? (
        <h2 className="px-2 py-1 text-ui-sm font-medium text-foreground-subtle">
          Terminal agents (herdr)
        </h2>
      ) : null}
      {sessions.map(({ info, state }) => (
        <div key={info.socketPath} className="flex flex-col gap-1">
          <div className="flex items-center gap-2 px-2 text-ui-sm text-foreground-subtle">
            <span className="truncate">herdr · {info.session}</span>
            {state.status === "disconnected" ? (
              <>
                <span>{state.reason}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    void service?.reconnectHerdrSession({ socketPath: info.socketPath })
                  }
                >
                  Reconnect
                </Button>
              </>
            ) : state.status === "connecting" ? (
              <span>Connecting…</span>
            ) : !info.available ? (
              <span>Not running</span>
            ) : null}
          </div>
          {state.status === "live" || state.status === "disconnected" ? (
            <ul className="flex flex-col gap-1">
              {state.panes.map((pane) => (
                <PaneRow
                  key={pane.paneId}
                  service={service!}
                  socketPath={info.socketPath}
                  pane={pane}
                />
              ))}
            </ul>
          ) : null}
        </div>
      ))}
    </section>
  );
}
