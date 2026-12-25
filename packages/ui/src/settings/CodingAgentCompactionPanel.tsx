/**
 * Claude local compaction controls inside Settings → Coding agents.
 * Split from CodingAgentRow.tsx to keep each Settings component focused and readable.
 */
import { useEffect, useState } from "react";
import {
  EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS,
  EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS,
  EXTERNAL_AGENT_IDLE_COMPACTION_MODES,
  type ExternalAgentCompactionSettings,
  type ExternalAgentListItem,
} from "@orvlet/shared/external-agents";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function CodingAgentCompactionPanel({
  agent,
  busy,
  onCompactionSettings,
}: {
  agent: ExternalAgentListItem;
  busy: boolean;
  onCompactionSettings: (settings: ExternalAgentCompactionSettings) => Promise<void>;
}) {
  const { intl } = useOrvletIntl();
  const [compactionError, setCompactionError] = useState<string | null>(null);
  const [autoCompactAfter, setAutoCompactAfter] = useState(
    agent.compactionSettings?.autoCompactAfter?.toString() ?? "",
  );

  useEffect(() => {
    setAutoCompactAfter(agent.compactionSettings?.autoCompactAfter?.toString() ?? "");
  }, [agent.compactionSettings?.autoCompactAfter, agent.id]);

  const updateCompactionSettings = (settings: ExternalAgentCompactionSettings) => {
    setCompactionError(null);
    void onCompactionSettings(settings).catch((error: unknown) =>
      setCompactionError(error instanceof Error ? error.message : String(error)),
    );
  };

  return (
    <div
      className="space-y-2 rounded-md border border-border px-3 py-2"
      data-testid={`settings-coding-agent-compaction-${agent.id}`}
    >
      <p className="text-ui-sm font-medium text-foreground">
        {intl.formatMessage({ id: "settings.codingAgents.compaction.title" })}
      </p>
      <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
        <span className="shrink-0">
          {intl.formatMessage({ id: "settings.codingAgents.compaction.threshold" })}
        </span>
        <Input
          type="number"
          min={EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS}
          max={EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS}
          step={1}
          value={autoCompactAfter}
          disabled={busy}
          onChange={(event) => setAutoCompactAfter(event.currentTarget.value)}
          onBlur={() => {
            const raw = autoCompactAfter.trim();
            const previous = agent.compactionSettings?.autoCompactAfter?.toString() ?? "";
            if (raw === previous) return;
            const { autoCompactAfter: _previousThreshold, ...rest } = agent.compactionSettings ?? {};
            updateCompactionSettings({
              ...rest,
              ...(raw ? { autoCompactAfter: Number(raw) } : {}),
            });
          }}
          aria-label={intl.formatMessage({ id: "settings.codingAgents.compaction.threshold" })}
          data-testid={`settings-coding-agent-auto-compact-${agent.id}`}
          className="w-32"
        />
        <span>{intl.formatMessage({ id: "settings.codingAgents.compaction.tokens" })}</span>
      </label>
      <p className="text-ui-xs text-foreground-subtle">
        {intl.formatMessage({ id: "settings.codingAgents.compaction.range" })}
      </p>
      <p className="text-ui-xs text-foreground-subtle">
        {intl.formatMessage({ id: "settings.codingAgents.compaction.newTasksOnly" })}
      </p>
      <p className="text-ui-xs text-foreground-subtle">
        {intl.formatMessage({ id: "settings.codingAgents.compaction.heuristic" })}
      </p>
      <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
        <span>{intl.formatMessage({ id: "settings.codingAgents.compaction.idleMode" })}</span>
        <Select value={agent.compactionSettings?.idleCompactionMode ?? "when-you-return"} disabled={busy} onValueChange={(nextValue) => {
            const mode = EXTERNAL_AGENT_IDLE_COMPACTION_MODES.find(
              (candidate) => candidate === nextValue,
            );
            if (!mode) return;
            const rawThreshold = autoCompactAfter.trim();
            updateCompactionSettings({
              ...(rawThreshold ? { autoCompactAfter: Number(rawThreshold) } : {}),
              idleCompactionMode: mode,
            });
          }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={intl.formatMessage({ id: "settings.codingAgents.compaction.idleMode" })} data-testid={`settings-coding-agent-idle-compaction-${agent.id}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
          {EXTERNAL_AGENT_IDLE_COMPACTION_MODES.map((mode) => (
            <SelectItem value={mode} key={mode}>
              {mode === "when-you-return"
                ? intl.formatMessage({ id: "settings.codingAgents.compaction.whenYouReturn" })
                : mode === "before-cache-expires"
                  ? intl.formatMessage({ id: "settings.codingAgents.compaction.beforeCacheExpires" })
                  : intl.formatMessage({ id: "settings.codingAgents.compaction.never" })}
            </SelectItem>
          ))}
        </SelectContent>
</Select>
      </label>
      {compactionError ? <p role="alert" className="text-ui-xs text-destructive">{compactionError}</p> : null}
    </div>
  );
}
