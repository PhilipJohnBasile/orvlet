import { useEffect, useState } from "react";
import {
  EXTERNAL_AGENT_IDLE_COMPACTION_MODES,
  EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS,
  type ExternalAgentIdleCompactionMode,
} from "@orvlet/shared/external-agents";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

const BEFORE_EXPIRY_WINDOW_MS = 30_000;

export function shouldOfferIdleCompactionChip(
  mode: ExternalAgentIdleCompactionMode,
  lastPromptAt: number,
  lastTurnEndedAt: number | undefined,
  compactionHandledForPromptAt: number | undefined,
  now: number,
  isIdle: boolean,
  isWindowFocused: boolean,
): boolean {
  if (
    !isIdle ||
    !EXTERNAL_AGENT_IDLE_COMPACTION_MODES.includes(mode) ||
    !Number.isFinite(lastPromptAt) ||
    typeof lastTurnEndedAt !== "number" ||
    !Number.isFinite(lastTurnEndedAt) ||
    !Number.isFinite(now) ||
    lastPromptAt === compactionHandledForPromptAt
  ) {
    return false;
  }
  const idleFor = now - lastTurnEndedAt;
  if (mode === "never") return false;
  if (mode === "before-cache-expires") {
    return (
      idleFor >= EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS - BEFORE_EXPIRY_WINDOW_MS &&
      idleFor < EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS
    );
  }
  return isWindowFocused && idleFor >= EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS;
}

export function IdleExternalAgentCompactChip({
  mode,
  lastPromptAt,
  lastTurnEndedAt,
  compactionHandledForPromptAt,
  isIdle,
  onCompact,
  onKeep,
}: {
  mode: ExternalAgentIdleCompactionMode;
  lastPromptAt: number;
  lastTurnEndedAt: number | undefined;
  compactionHandledForPromptAt?: number;
  isIdle: boolean;
  onCompact: () => Promise<void>;
  onKeep: (lastPromptAt: number) => Promise<void>;
}) {
  const { intl } = useOrvletIntl();
  const [now, setNow] = useState(Date.now);
  const [isWindowFocused, setWindowFocused] = useState(() =>
    typeof document !== "undefined" ? document.hasFocus() : false,
  );

  useEffect(() => {
    const handleFocus = () => {
      setWindowFocused(true);
      setNow(Date.now());
    };
    const handleBlur = () => setWindowFocused(false);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  useEffect(() => {
    if (mode !== "before-cache-expires" || !isIdle || lastTurnEndedAt === undefined) return;
    const beginsAt =
      lastTurnEndedAt + EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS - BEFORE_EXPIRY_WINDOW_MS;
    const expiresAt = lastTurnEndedAt + EXTERNAL_AGENT_PROMPT_CACHE_LIFETIME_MS;
    const nextBoundary = now < beginsAt ? beginsAt : now < expiresAt ? expiresAt : undefined;
    if (nextBoundary === undefined) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, nextBoundary - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [isIdle, lastTurnEndedAt, mode, now]);

  if (
    !shouldOfferIdleCompactionChip(
      mode,
      lastPromptAt,
      lastTurnEndedAt,
      compactionHandledForPromptAt,
      now,
      isIdle,
      isWindowFocused,
    )
  ) {
    return null;
  }

  return (
    <span
      className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-popover px-2 text-ui-sm text-foreground-subtle"
      data-testid="v4-pane-idle-agent-compaction"
      title={intl.formatMessage({ id: "externalAgents.compaction.hint" })}
    >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => void onCompact()}
        data-testid="v4-pane-idle-agent-compact"
      >
        {intl.formatMessage({ id: "externalAgents.compaction.compact" })}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => void onKeep(lastPromptAt)}
        data-testid="v4-pane-idle-agent-keep"
      >
        {intl.formatMessage({ id: "externalAgents.compaction.keep" })}
      </Button>
    </span>
  );
}
