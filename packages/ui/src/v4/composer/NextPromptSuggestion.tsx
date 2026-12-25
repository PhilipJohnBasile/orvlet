// The next-prompt suggestion after an answer (specs/prompt-suggestions.md): one small request to
// the task's own model per finished turn, only when the user turned it on. Nothing is stored.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SparklesIcon, XIcon } from "lucide-react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import {
  NEXT_PROMPT_MAX_OUTPUT_TOKENS,
  NEXT_PROMPT_QUERY_SOURCE,
  NEXT_PROMPT_TIMEOUT_MS,
  buildNextPromptMessages,
  nextPromptSelection,
  parseNextPromptSuggestion,
  resolvePromptSuggestionSettings,
} from "@/v4/composer/promptSuggestions.js";

/** The latest successfully finished turn while the task is idle, as a stable key; else null. */
export function finishedTurnKey(snapshot: Pick<ConversationSnapshot, "rows" | "control"> | null, sessionId: string | null): string | null {
  if (!snapshot || !sessionId || snapshot.control.canStop) return null;
  const rows = snapshot.rows.window;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]! as { kind: string; state?: string; rowId?: unknown };
    if (row.kind !== "turnHeader") continue;
    return row.state === "completedSuccess" ? `${sessionId}:${String(row.rowId)}` : null;
  }
  return null;
}

type SuggestionOwner = {
  requested: boolean;
  dismissed: boolean;
  eligible: boolean;
};

export function useNextPromptSuggestion({
  workspacePath,
  workspaceIdentity,
  sessionId,
  snapshot,
  composerEmpty,
  providerIsLocal,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  composerEmpty: boolean;
  /** Row 1664: whether the task's provider is local (isLocalModelProvider); false needs the cloud opt-in. */
  providerIsLocal?: boolean;
}): { text: string; dismiss: () => void } | null {
  const { orvletAgentService, settingService } = useServices();
  const { settings, loading, error } = useSettings();
  const [settingsOwner, setSettingsOwner] = useState<typeof settingService | null>(null);
  // useSettings adopts and refreshes its store in an effect, including a warm cached provider.
  // The marker fences its old projection; public loading/error fence the current fresh read.
  useEffect(() => { setSettingsOwner(settingService); }, [settingService]);
  const ready = settingsOwner === settingService && !loading && error == null;
  const promptSettings = resolvePromptSuggestionSettings(settings?.promptSuggestions);
  // Row 1664: cloud providers need their own opt-in (the pane passes the task provider's locality).
  const providerAllowed = promptSettings.nextPromptCloud || providerIsLocal !== false;
  const enabled = promptSettings.nextPrompt && providerAllowed;
  const turnKey = enabled ? finishedTurnKey(snapshot, sessionId) : null;
  const identity = workspaceIdentity?.trim();
  const workspaceKey = identity || workspacePath;
  // A memoized generation becomes active only when committed. Suspended/abandoned renders must
  // not mutate the still-committed owner's request admission or dismissal.
  const owner = useMemo<SuggestionOwner>(() => ({ requested: false, dismissed: false, eligible: false }),
    [orvletAgentService, settingService, workspaceKey, turnKey]);
  const active = useRef<SuggestionOwner | null>(null);
  const [suggestion, setSuggestion] = useState<{ owner: SuggestionOwner; text: string } | null>(null);

  useLayoutEffect(() => {
    active.current = owner;
    return () => { if (active.current === owner) active.current = null; };
  }, [owner]);

  useLayoutEffect(() => {
    // Refresh readiness gates new admission/visibility without renewing a completed admission.
    // An already admitted reply can wait for its same-owner enabled refresh to finish.
    owner.eligible = !!turnKey && composerEmpty;
    if (!composerEmpty && owner.requested) owner.dismissed = true;
  }, [composerEmpty, owner, turnKey]);

  useEffect(() => {
    if (active.current !== owner || !ready || !owner.eligible || owner.requested || owner.dismissed) return;
    const current = snapshot;
    const messages = current ? buildNextPromptMessages(current.rows.window as never) : null;
    // The projected config carries the thin selection when the task set one, else provider/model.
    const taskModel =
      current?.config.modelSelection ??
      (current?.config.provider && current.config.model
        ? { providerId: current.config.provider, modelId: current.config.model }
        : undefined);
    const selection = current ? nextPromptSelection(taskModel, current.config.thoughtLevels ?? []) : null;
    if (!messages || !selection) return;
    owner.requested = true;
    // No AbortSignal: the service is reached over IPC from here and a signal cannot cross it. The
    // active owner generation admits results; stale IPC replies cannot replace its projection.
    void orvletAgentService
      .generateWorkspaceText({
        workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
        selection,
        messages,
        querySource: NEXT_PROMPT_QUERY_SOURCE,
        maxOutputTokens: NEXT_PROMPT_MAX_OUTPUT_TOKENS,
        requestTimeoutMs: NEXT_PROMPT_TIMEOUT_MS,
      })
      .then((result) => {
        if (active.current !== owner || !owner.eligible || owner.dismissed) return;
        const text = parseNextPromptSuggestion(result.text);
        if (text) setSuggestion({ owner, text });
      })
      .catch((error: unknown) => {
        logger.debug("[prompt-suggestions] the next-prompt request failed", error);
      });
  }, [composerEmpty, identity, orvletAgentService, owner, ready, snapshot, turnKey, workspacePath]);

  if (!ready || !turnKey || !composerEmpty || !suggestion || suggestion.owner !== owner || owner.dismissed) return null;
  return { text: suggestion.text, dismiss: () => {
    if (active.current !== owner) return;
    owner.dismissed = true;
    setSuggestion(null);
  } };
}

export function NextPromptSuggestionChip({ text, onUse, onDismiss }: { text: string; onUse: () => void; onDismiss: () => void }) {
  return (
    <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-4 pb-1.5" data-testid="next-prompt-suggestion">
      <SparklesIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle" title={text}>
        Suggested: {text}
      </span>
      <Button type="button" size="xs" variant="outline" onClick={onUse}>
        Use
      </Button>
      <Button type="button" size="icon-xs" variant="ghost" aria-label="Dismiss suggestion" onClick={onDismiss}>
        <XIcon />
      </Button>
    </div>
  );
}
