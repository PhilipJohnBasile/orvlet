/**
 * Agent choice of the composer (specs/external-agents.md).
 *
 * - New-task draft: an "Agent: <name>" menu (icon-only while the built-in agent is chosen) with Orvlet (the built-in agent) and every external ACP
 *   agent of the host that runs the workspace. An agent that is not installed is listed disabled
 *   with its install hint; nothing in the menu does nothing. With an external agent chosen the menu
 *   also offers "Use a separate worktree" (on by default).
 * - Existing task: a read-only chip with the task's external agent, or nothing for an Orvlet task.
 */
import { memo, useCallback, useState } from "react";
import { ChevronDownIcon, GitBranchIcon } from "lucide-react";
import { ORVLET_AGENT_PROVIDER, TID_V4_COMPOSER_INPUT } from "@orvlet/shared";
import { ORVLET_BUILT_IN_AGENT_ID } from "@orvlet/shared/external-agents";
import type { SessionConfigState } from "@orvlet/shared/orvlet-protocol-v4";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { ChatContextUsage } from "@/chat-input-toolbar/contextUsage.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isCoarseTouchDevice } from "@/lib/pickerFocus.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useDraftExternalAgentStore } from "@/store/draftExternalAgentStore.js";
import { useTabStore } from "@/store/TabStoreProvider.js";

type SessionExternalAgent = NonNullable<SessionConfigState["externalAgent"]>;

interface V4ComposerExternalAgentPickerProps {
  workspacePath: string;
  workspaceIdentity?: string;
  /** null for the new-task draft. */
  sessionId: string | null;
  /** The task's external agent from the conversation snapshot (`config.externalAgent`). */
  sessionExternalAgent?: SessionExternalAgent;
  disabled: boolean;
}

function V4ComposerExternalAgentPickerImpl(props: V4ComposerExternalAgentPickerProps) {
  const { intl } = useOrvletIntl();
  if (props.sessionId !== null) {
    const agent = props.sessionExternalAgent;
    if (!agent) return null;
    return (
      <ControlHintTooltip
        title={
          agent.worktree
            ? intl.formatMessage(
                { id: "externalAgents.chip.worktreeHint" },
                { name: agent.title, branch: agent.worktree.branch },
              )
            : intl.formatMessage({ id: "externalAgents.chip.hint" }, { name: agent.title })
        }
      >
        <span
          data-testid="v4-composer-external-agent-chip"
          aria-label={intl.formatMessage({ id: "externalAgents.trigger" }, { name: agent.title })}
          className="flex h-7 items-center gap-1 rounded-lg px-1.5 text-ui-base text-foreground-subtle"
        >
          <AgentProviderIcon agentId={agent.id} />
          <span className="whitespace-nowrap">
            {intl.formatMessage({ id: "externalAgents.trigger" }, { name: agent.title })}
          </span>
        </span>
      </ControlHintTooltip>
    );
  }
  return <DraftExternalAgentMenu {...props} />;
}

function DraftExternalAgentMenu({ workspacePath, workspaceIdentity, disabled }: V4ComposerExternalAgentPickerProps) {
  const { intl } = useOrvletIntl();
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const chosen = useDraftExternalAgentStore((state) => state.byWorkspaceKey[workspaceKey]);
  const choose = useDraftExternalAgentStore((state) => state.choose);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const [open, setOpen] = useState(false);
  const catalog = useExternalAgentCatalog({ workspacePath, workspaceIdentity: workspaceIdentity ?? null, loadOnMount: open });
  const selectedTitle = chosen?.title ?? intl.formatMessage({ id: "externalAgents.orvlet" });

  const onChoose = useCallback(
    (id: string) => {
      if (id === ORVLET_BUILT_IN_AGENT_ID) {
        choose(workspaceKey, null);
        return;
      }
      const agent = catalog.result?.agents.find((candidate) => candidate.id === id);
      if (!agent?.installed) return;
      // An endpoint agent runs where it was started; a worktree is never offered (specs/ag-ui-agents.md).
      const useWorktree = agent.endpoint === undefined ? (chosen?.useWorktree ?? true) : false;
      choose(workspaceKey, { agentId: agent.id, title: agent.title, useWorktree });
    },
    [catalog.result, choose, chosen?.useWorktree, workspaceKey],
  );

  const openSettings = useCallback(() => {
    setPendingSettingsSectionIntent("codingAgents");
    openSettingsTab();
  }, [openSettingsTab]);

  const agents = catalog.result?.agents ?? [];
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <ControlHintTooltip
        title={`${intl.formatMessage({ id: "externalAgents.trigger" }, { name: selectedTitle })}. ${intl.formatMessage({ id: "externalAgents.hint" })}`}
        open={open ? false : undefined}
      >
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            data-testid="v4-composer-external-agent-trigger"
            aria-label={intl.formatMessage({ id: "externalAgents.trigger" }, { name: selectedTitle })}
            data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.externalAgent}
            className={cn(
              "group/agent size-7 gap-1 rounded-lg p-0 text-ui-base data-[composer-compact=true]:w-7 data-[composer-compact=true]:px-0",
              // The built-in agent is the default: its name stays in the tooltip and accessible name.
              chosen ? "@xl/composer:w-auto @xl/composer:px-2" : "text-foreground-subtle",
            )}
          >
            <AgentProviderIcon agentId={chosen?.agentId ?? ORVLET_BUILT_IN_AGENT_ID} />
            {chosen ? (
              <>
                <span className="hidden whitespace-nowrap @xl/composer:inline group-data-[composer-compact=true]/agent:hidden">
                  {intl.formatMessage({ id: "externalAgents.trigger" }, { name: selectedTitle })}
                </span>
                <ChevronDownIcon className="hidden size-3.5 @xl/composer:block group-data-[composer-compact=true]/agent:hidden" />
              </>
            ) : null}
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent
        side="top"
        sideOffset={4}
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-80 overflow-y-auto"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!isCoarseTouchDevice())
            document.querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)?.focus();
        }}
      >
        <DropdownMenuRadioGroup value={chosen?.agentId ?? ORVLET_BUILT_IN_AGENT_ID} onValueChange={onChoose}>
          <DropdownMenuRadioItem value={ORVLET_BUILT_IN_AGENT_ID} data-testid="v4-composer-external-agent-item-orvlet">
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-2">
                <AgentProviderIcon agentId={ORVLET_BUILT_IN_AGENT_ID} />
                <span className="truncate">{intl.formatMessage({ id: "externalAgents.orvlet" })}</span>
              </span>
              <span className="pl-6 text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "externalAgents.orvlet.description" })}
              </span>
            </span>
          </DropdownMenuRadioItem>
          {agents.length > 0 ? <DropdownMenuSeparator /> : null}
          {agents.map((agent) => (
            <DropdownMenuRadioItem
              key={agent.id}
              value={agent.id}
              disabled={!agent.installed}
              data-testid={`v4-composer-external-agent-item-${agent.id}`}
              className="min-h-13 items-start py-2"
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-2">
                  <AgentProviderIcon agentId={agent.id} />
                  <span className="truncate">{agent.title}</span>
                </span>
                <span className="line-clamp-2 break-all pl-6 text-ui-sm text-foreground-subtle select-text">
                  {agent.installed
                    ? agent.commandLine
                    : intl.formatMessage({ id: "externalAgents.notInstalled" }, { hint: agent.installHint })}
                </span>
                {agent.accountConflict ? (
                  <span
                    className="pl-6 text-ui-sm text-foreground"
                    data-testid={`v4-composer-external-agent-conflict-${agent.id}`}
                  >
                    {agent.accountConflict}
                  </span>
                ) : null}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {chosen && catalog.result?.agents.find((agent) => agent.id === chosen.agentId)?.endpoint === undefined ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={chosen.useWorktree}
              onCheckedChange={(checked) => choose(workspaceKey, { ...chosen, useWorktree: checked === true })}
              onSelect={(event) => event.preventDefault()}
              data-testid="v4-composer-external-agent-worktree"
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="flex items-center gap-1">
                  <GitBranchIcon className="size-3.5" aria-hidden />
                  {intl.formatMessage({ id: "externalAgents.worktree" })}
                </span>
                <span className="text-ui-sm text-foreground-subtle">
                  {intl.formatMessage({ id: "externalAgents.worktree.description" })}
                </span>
              </span>
            </DropdownMenuCheckboxItem>
          </>
        ) : null}
        {catalog.loading ? (
          <DropdownMenuLabel className="text-ui-sm font-normal text-foreground-subtle">
            {intl.formatMessage({ id: "externalAgents.loading" })}
          </DropdownMenuLabel>
        ) : null}
        {catalog.unavailable || catalog.error ? (
          <p role="alert" className="px-2 py-1.5 text-ui-sm text-warning">
            {catalog.unavailable ? intl.formatMessage({ id: "externalAgents.unavailable" }) : catalog.error}
          </p>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={openSettings} data-testid="v4-composer-external-agent-settings">
          {intl.formatMessage({ id: "externalAgents.manage" })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const V4ComposerExternalAgentPicker = memo(V4ComposerExternalAgentPickerImpl);

/** Context usage the external agent reported, in place of the model controls of an Orvlet task. */
function V4ComposerExternalAgentUsageImpl({
  usage,
}: {
  usage: { contextWindow?: { usedTokens: number; maxTokens: number | null } | null } | null;
}) {
  const { intl, locale } = useOrvletIntl();
  const contextWindow = usage?.contextWindow;
  const taskUsage =
    contextWindow && contextWindow.maxTokens
      ? { used: contextWindow.usedTokens, size: contextWindow.maxTokens }
      : null;
  return (
    <ChatContextUsage taskUsage={taskUsage} selectedProvider={ORVLET_AGENT_PROVIDER} intl={intl} locale={locale} />
  );
}

export const V4ComposerExternalAgentUsage = memo(V4ComposerExternalAgentUsageImpl);
