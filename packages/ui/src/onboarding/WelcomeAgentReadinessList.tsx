/**
 * Welcome wizard's agent readiness rows (specs/onboarding.md, "Welcome wizard", row 3197).
 * Readiness is the installed command only; sign-in stays with each agent, and the terminal
 * action receives a command to prefill without running it.
 */
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { WelcomeAgentState } from "@/onboarding/welcomeWizardState.js";

export function WelcomeAgentReadinessList({
  agents,
  agentLoading,
  agentError,
  terminalMessage,
  onOpenTerminal,
}: {
  agents: readonly WelcomeAgentState[];
  agentLoading: boolean;
  agentError: string | null;
  terminalMessage: string | null;
  onOpenTerminal: (command: string, title: string) => void;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div className="space-y-3" data-testid="welcome-wizard-agents">
      {agentError ? <p className="text-ui-sm text-destructive">{agentError}</p> : null}
      {agentLoading ? (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "onboarding.welcomeWizard.agents.checking" })}
        </p>
      ) : null}
      <ul className="space-y-2">
        {agents.map((agent) => (
          <li
            key={agent.id}
            className="rounded-xl border border-border bg-card p-4"
            data-testid={`welcome-agent-${agent.id}`}
            data-state={agent.readiness}
          >
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <AgentProviderIcon agentId={agent.id} className="text-foreground-subtle" />
                  <span className="text-ui-base font-medium text-foreground">{agent.title}</span>
                  <Badge variant={agent.installed ? "secondary" : "outline"}>
                    {intl.formatMessage({
                      id:
                        agent.readiness === "installed"
                          ? "onboarding.welcomeWizard.agents.installed"
                          : agent.readiness === "missing"
                            ? "onboarding.welcomeWizard.agents.missing"
                            : "onboarding.welcomeWizard.agents.unknown",
                    })}
                  </Badge>
                </div>
                <p className="text-ui-sm text-foreground-subtle">
                  {agent.readiness === "installed"
                    ? intl.formatMessage(
                        { id: "onboarding.welcomeWizard.agents.signInHelp" },
                        { hint: agent.loginHint ?? agent.signInCommand },
                      )
                    : agent.readiness === "missing"
                      ? intl.formatMessage(
                          { id: "onboarding.welcomeWizard.agents.installHelp" },
                          { hint: agent.installHint },
                        )
                      : intl.formatMessage({
                          id: "onboarding.welcomeWizard.agents.unknownHint",
                        })}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={agent.readiness === "unknown"}
                onClick={() => onOpenTerminal(agent.command, agent.title)}
                data-testid={`welcome-agent-terminal-${agent.id}`}
              >
                {intl.formatMessage({ id: "onboarding.welcomeWizard.agents.openTerminal" })}
              </Button>
            </div>
            <p className="mt-2 break-all rounded-lg bg-surface px-3 py-2 font-mono text-ui-sm text-foreground select-text">
              {agent.command}
            </p>
          </li>
        ))}
      </ul>
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "onboarding.welcomeWizard.agents.commandHint" })}
      </p>
      {terminalMessage ? (
        <p
          className="text-ui-sm text-foreground-subtle"
          data-testid="welcome-agent-terminal-message"
        >
          {terminalMessage}
        </p>
      ) : null}
    </div>
  );
}
