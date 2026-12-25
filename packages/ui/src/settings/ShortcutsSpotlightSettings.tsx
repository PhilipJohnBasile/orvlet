// Settings → General → Shortcuts and Spotlight (specs/shortcuts-and-spotlight.md). The Spotlight
// index of recent task titles is off by default because titles may be private; turning it off
// removes every item Orvlet added. The Shortcuts actions are links; Orvlet asks before starting a
// task. Desktop only; renders nothing elsewhere.
import { Fragment, useEffect, useState } from "react";
import { buildShortcutUrl, type SpotlightConfig, type SpotlightState } from "@orvlet/shared/shortcuts-spotlight";
import type { McpBridgeState } from "@orvlet/shared/mcp-bridge";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { StatusDot } from "@/settings/StatusDot.js";

const EXAMPLES: Array<{ label: string; helper?: string; url: string }> = [
  {
    label: "Ask Orvlet",
    helper: "Opens a confirmation preview in Orvlet and runs in Ask before changes.",
    url: buildShortcutUrl({ kind: "ask", project: "My Project", prompt: "Summarize today's changes", mode: "ask" }),
  },
  {
    label: "Open a task",
    helper: "Jumps directly to a saved task by its ID.",
    url: buildShortcutUrl({ kind: "open-task", taskId: "TASK-ID" }),
  },
  {
    label: "Search tasks",
    helper: "Opens task search prefilled with your query.",
    url: buildShortcutUrl({ kind: "search", query: "release notes" }),
  },
];

/** Inserts zero-width `<wbr>` break points before query delimiters so long URLs wrap cleanly without altering copy text. */
function renderBreakableUrl(url: string) {
  const parts = url.split(/(?=[?&])/u);
  return parts.map((part, index) => (
    <Fragment key={`${index}:${part}`}>
      {index > 0 ? <wbr /> : null}
      {part}
    </Fragment>
  ));
}

export function ShortcutsSpotlightSettings() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<SpotlightState | null>(null);
  const [busy, setBusy] = useState(false);
  const [bridgeStatus, setBridgeStatus] = useState<McpBridgeState["status"] | "unavailable" | "loading">("loading");

  useEffect(() => {
    let current = true;
    let receivedEvent = false;
    const unsubscribe = platform?.onMcpBridgeStateChanged?.(({ status }) => {
      receivedEvent = true;
      setBridgeStatus(status);
    });
    if (platform?.getMcpBridgeState) {
      void platform.getMcpBridgeState().then(({ status }) => {
        if (current && !receivedEvent) setBridgeStatus(status);
      }).catch(() => {
        if (current && !receivedEvent) setBridgeStatus("unavailable");
      });
    } else {
      setBridgeStatus("unavailable");
    }
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [platform]);

  useEffect(() => {
    if (!platform?.getSpotlightState) return undefined;
    let disposed = false;
    void platform
      .getSpotlightState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[spotlight] state read failed", error));
    const dispose = platform.onSpotlightStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  if (!platform?.getSpotlightState || !platform.configureSpotlight || !state) return null;
  const configure = platform.configureSpotlight;

  const updateSpotlight = async (config: SpotlightConfig) => {
    setBusy(true);
    try {
      setState(await configure(config));
    } catch (error) {
      logger.warn("[spotlight] configure failed", error);
      toast("Orvlet could not change this setting.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast("Copied the link.");
    } catch {
      toast("Could not copy. Select the text and copy it instead.", { variant: "warning" });
    }
  };

  const spotlightDescription = !state.available
    ? "Not available in this installation (the Spotlight helper is missing)."
    : state.error
      ? `Spotlight reported a problem: ${state.error}`
      : state.enabled
        ? `On. ${state.indexedCount} recent ${state.indexedCount === 1 ? "task is" : "tasks are"} in Spotlight. Turning this off removes them.`
        : "Off. Task titles may be private, so nothing is added to Spotlight unless you turn this on.";

  return (
    <div data-testid="settings-shortcuts-spotlight">
      <SettingsSubsection
        title="Shortcuts and Spotlight"
        description="Use Orvlet from the Shortcuts app and Siri, and find recent tasks in Spotlight. Everything stays on this Mac."
      >
        <SwitchRow
          label="Show recent tasks in Spotlight"
          description={spotlightDescription}
          checked={state.enabled}
          disabled={busy || (!state.available && !state.enabled)}
          testId="settings-spotlight-enabled"
          onChange={(enabled) => updateSpotlight({ enabled })}
        />
        {state.enabled && (
          <SwitchRow
            label="Show local knowledge and artifacts in Spotlight"
            description="Adds global knowledge collection names and recent local artifact and meeting note titles to macOS Spotlight."
            checked={state.includeContent === true}
            disabled={busy || !state.available}
            testId="settings-spotlight-content"
            onChange={(includeContent) => updateSpotlight({ enabled: true, includeContent })}
          />
        )}
        <div className="space-y-3 py-3">
          <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
            Add an Open URLs action in the Shortcuts app with any link below. Orvlet always previews the request and
            waits for your confirmation before starting a task.
          </p>
          {EXAMPLES.map((example) => (
            <div key={example.label} className="min-w-0 space-y-1">
              <div className="space-y-0.5">
                <div className="text-ui-base font-medium text-foreground">{example.label}</div>
                {example.helper ? (
                  <p className="text-ui-sm text-foreground-subtle">{example.helper}</p>
                ) : null}
              </div>
              <div className="flex min-w-0 items-start gap-2">
                <code
                  data-testid="settings-shortcut-example-url"
                  className="block min-h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-1 font-mono text-ui-sm leading-5 text-foreground select-text [overflow-wrap:anywhere]"
                >
                  {renderBreakableUrl(example.url)}
                </code>
                <Button variant="outline" size="default" className="shrink-0" onClick={() => void copy(example.url)}>
                  Copy
                </Button>
              </div>
            </div>
          ))}
        </div>
        <NativeAppIntentsStatus bridgeStatus={bridgeStatus} />
      </SettingsSubsection>
      <SettingsSubsection title="Desktop widgets">
        <div className="space-y-2 py-3 text-ui-sm text-foreground-subtle">
          <p>A build with the widget extension writes recent task status to its local widget snapshot.</p>
          <p>Orvlet’s privacy lock hides task details in the snapshot. WidgetKit controls when the widget refreshes.</p>
          <p>Provider limits, when reported by an active local task, come from existing records on this Mac.</p>
        </div>
      </SettingsSubsection>
    </div>
  );
}

const BRIDGE_STATUS_LABELS = {
  off: "Off",
  starting: "Starting",
  listening: "Listening",
  error: "Unavailable",
  unavailable: "Unavailable",
  loading: "Checking…",
} satisfies Record<McpBridgeState["status"] | "unavailable" | "loading", string>;

export function NativeAppIntentsStatus({
  bridgeStatus,
}: {
  bridgeStatus: keyof typeof BRIDGE_STATUS_LABELS;
}) {
  return (
    <section aria-label="Native app intents" className="space-y-2 py-3 text-ui-sm text-foreground-subtle">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">Native app intents</h3>
        <p className="inline-flex items-center gap-1.5 text-ui-xs font-medium text-foreground-subtle">
          <StatusDot
            tone={
              bridgeStatus === "listening"
                ? "green"
                : bridgeStatus === "starting"
                  ? "amber"
                  : bridgeStatus === "error"
                    ? "red"
                    : "muted"
            }
          />
          <span>Local Orvlet bridge · {BRIDGE_STATUS_LABELS[bridgeStatus]}</span>
        </p>
      </div>
      <ul className="list-disc space-y-1 pl-4">
        <li>Ask Orvlet</li>
        <li>Run Orvlet Agent</li>
        <li>Open Orvlet Task</li>
        <li>Search Orvlet Tasks opens Orvlet when the extension cannot reach the bridge.</li>
        <li>Search Knowledge requires authorized access to the Local Orvlet bridge.</li>
        <li>Start Dictation</li>
      </ul>
    </section>
  );
}
