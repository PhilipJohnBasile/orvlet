/* eslint-disable max-lines -- the wizard keeps readiness, discovery, import/cancel and result state together; splitting would duplicate the close/cancel lifecycle. */
/**
 * Welcome wizard (specs/onboarding.md, "Welcome wizard", row 3197): first-run agent readiness
 * with a terminal prefilled with the install/sign-in command, then project discovery from the
 * Claude Code, Codex and Pi histories and a bounded import. Close skips and imports nothing.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createUuid } from "@orvlet/shared";
import type { TerminalAgentListItem } from "@orvlet/shared/agent-launcher-extras";
import {
  WELCOME_WIZARD_MAX_PROJECTS,
  WELCOME_WIZARD_MAX_TOTAL_SESSIONS,
  type WelcomeImportResult,
  type WelcomeProjectDiscovery,
} from "@orvlet/shared/welcome-wizard";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { WelcomeAgentReadinessList } from "@/onboarding/WelcomeAgentReadinessList.js";
import { logger } from "@/logger.js";
import { requestWelcomeTerminal } from "@/onboarding/welcomeTerminalRequests.js";
import {
  buildWelcomeAgentStates,
  defaultWelcomeProjectSelection,
  sortWelcomeProjects,
  toggleWelcomeProjectSelection,
  welcomeProjectSourcesLabel,
} from "@/onboarding/welcomeWizardState.js";

export interface WelcomeWizardPort {
  agentItems: readonly TerminalAgentListItem[] | null;
  agentLoading: boolean;
  agentError: string | null;
  onRefreshAgents: () => Promise<void>;
  /** Null when this Host does not offer welcome project discovery. */
  discoverProjects: (() => Promise<WelcomeProjectDiscovery>) | null;
  /** Null when this Host does not offer welcome project import. */
  importProjects:
    | ((workspacePaths: string[], importId: string) => Promise<WelcomeImportResult>)
    | null;
  /** Aborts the in-flight import of this id between sessions; null when the Host cannot cancel. */
  cancelImport: ((importId: string) => Promise<void>) | null;
}

type WelcomeWizardStep = "agents" | "projects";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function formatDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function WelcomeWizard({
  port,
  workspacePath,
  unavailableReason = null,
  onClose,
}: {
  port: WelcomeWizardPort;
  /** The open local project the terminal starts in; null disables the terminal action. */
  workspacePath: string | null;
  /**
   * Set when this workspace's Host cannot be used safely (for example a remote workspace whose
   * connection is not ready). The wizard explains it and starts nothing on a different Host.
   */
  unavailableReason?: string | null;
  /** Close the dialog. The onboarding close path records the once-only flag. */
  onClose: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [step, setStep] = useState<WelcomeWizardStep>("agents");
  const [discovery, setDiscovery] = useState<WelcomeProjectDiscovery | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<WelcomeImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminalMessage, setTerminalMessage] = useState<string | null>(null);
  const discoveryStartedRef = useRef(false);
  const importIdRef = useRef<string | null>(null);
  const portRef = useRef(port);
  portRef.current = port;

  const agents = useMemo(() => buildWelcomeAgentStates(port.agentItems), [port.agentItems]);

  const cancelActiveImport = () => {
    const importId = importIdRef.current;
    if (!importId) return;
    importIdRef.current = null;
    void Promise.resolve(portRef.current.cancelImport?.(importId)).catch((failure: unknown) => {
      logger.warn("[welcome-wizard] cancelling the import failed", { error: errorText(failure) });
    });
  };

  // A dialog closed by its X or Escape unmounts this component without the Skip handler: the
  // in-flight import must not keep running unobserved.
  useEffect(
    () => () => {
      const importId = importIdRef.current;
      if (!importId) return;
      importIdRef.current = null;
      void Promise.resolve(portRef.current.cancelImport?.(importId)).catch(() => undefined);
    },
    [],
  );

  const discover = async () => {
    if (!port.discoverProjects) return;
    setBusy(true);
    setError(null);
    try {
      const found = await port.discoverProjects();
      setDiscovery(found);
      setSelected(defaultWelcomeProjectSelection(found));
      setResult(null);
    } catch (failure) {
      logger.warn("[welcome-wizard] project discovery failed", { error: errorText(failure) });
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (step !== "projects" || discoveryStartedRef.current || !port.discoverProjects) return;
    discoveryStartedRef.current = true;
    void discover();
    // The discovery function is owned by the port; the step transition is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, port.discoverProjects]);

  const importSelected = async () => {
    if (!port.importProjects || selected.length === 0 || importing) return;
    const importId = createUuid();
    importIdRef.current = importId;
    setBusy(true);
    setImporting(true);
    setError(null);
    setResult(null);
    try {
      const next = await port.importProjects(selected, importId);
      if (importIdRef.current === importId) setResult(next);
    } catch (failure) {
      logger.warn("[welcome-wizard] project import failed", { error: errorText(failure) });
      if (importIdRef.current === importId) setError(errorText(failure));
    } finally {
      if (importIdRef.current === importId) importIdRef.current = null;
      setImporting(false);
      setBusy(false);
    }
  };

  const closeWizard = () => {
    cancelActiveImport();
    onClose();
  };

  const openTerminal = (command: string, title: string) => {
    if (unavailableReason) {
      setTerminalMessage(unavailableReason);
      return;
    }
    if (!workspacePath) {
      setTerminalMessage(
        intl.formatMessage({ id: "onboarding.welcomeWizard.terminalUnavailable" }),
      );
      return;
    }
    const handled = requestWelcomeTerminal({
      cwd: workspacePath,
      title,
      command,
      initialInput: command,
    });
    setTerminalMessage(
      handled
        ? intl.formatMessage({ id: "onboarding.welcomeWizard.terminalOpened" }, { command })
        : intl.formatMessage({ id: "onboarding.welcomeWizard.terminalUnavailable" }),
    );
  };

  const projects = sortWelcomeProjects(discovery?.projects ?? []);
  const selectedCount = selected.length;
  const tooManySelected = selectedCount > WELCOME_WIZARD_MAX_PROJECTS;
  const selectedSessionCount = projects
    .filter((project) => selected.includes(project.workspacePath))
    .reduce((total, project) => total + project.sessionCount, 0);
  const overSessionLimit = selectedSessionCount > WELCOME_WIZARD_MAX_TOTAL_SESSIONS;

  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-col gap-5 overflow-hidden p-6"
      data-testid="welcome-wizard"
    >
      <div className="space-y-2">
        <div className="text-ui-xl font-medium text-foreground">
          {step === "agents"
            ? intl.formatMessage({ id: "onboarding.welcomeWizard.agents.title" })
            : intl.formatMessage({ id: "onboarding.welcomeWizard.projects.title" })}
        </div>
        <div className="max-w-3xl text-ui-base leading-6 text-foreground-subtle">
          {step === "agents"
            ? intl.formatMessage({ id: "onboarding.welcomeWizard.agents.description" })
            : intl.formatMessage({ id: "onboarding.welcomeWizard.projects.description" })}
        </div>
        {unavailableReason ? (
          <p
            className="max-w-3xl rounded-lg border border-border bg-card p-3 text-ui-sm text-foreground-subtle"
            data-testid="welcome-wizard-unavailable"
          >
            {unavailableReason}
          </p>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {step === "agents" ? (
          <WelcomeAgentReadinessList
            agents={agents}
            agentLoading={port.agentLoading}
            agentError={port.agentError}
            terminalMessage={terminalMessage}
            onOpenTerminal={openTerminal}
          />
        ) : (
          <div className="space-y-3" data-testid="welcome-wizard-projects">
            {port.discoverProjects ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void discover()}
                  data-testid="welcome-projects-discover"
                >
                  {intl.formatMessage({ id: "onboarding.welcomeWizard.projects.find" })}
                </Button>
                {discovery ? (
                  <span
                    className="text-ui-sm text-foreground-subtle"
                    data-testid="welcome-projects-scanned"
                  >
                    {intl.formatMessage(
                      { id: "onboarding.welcomeWizard.projects.scanned" },
                      {
                        scanned: discovery.scannedSessions,
                        unexamined: discovery.unexaminedSessions,
                        unassigned: discovery.unassignedSessions,
                      },
                    )}
                  </span>
                ) : null}
              </div>
            ) : unavailableReason ? null : (
              <p
                className="text-ui-sm text-foreground-subtle"
                data-testid="welcome-projects-unavailable"
              >
                {intl.formatMessage({ id: "onboarding.welcomeWizard.projects.unavailable" })}
              </p>
            )}
            {importing ? (
              <p
                className="text-ui-sm text-foreground-subtle"
                data-testid="welcome-import-in-progress"
              >
                {intl.formatMessage(
                  { id: "onboarding.welcomeWizard.projects.importing" },
                  { max: WELCOME_WIZARD_MAX_TOTAL_SESSIONS },
                )}
              </p>
            ) : null}
            {!importing && overSessionLimit ? (
              <p
                className="text-ui-sm text-foreground-subtle"
                data-testid="welcome-import-session-limit"
              >
                {intl.formatMessage(
                  { id: "onboarding.welcomeWizard.projects.sessionLimit" },
                  { selected: selectedSessionCount, max: WELCOME_WIZARD_MAX_TOTAL_SESSIONS },
                )}
              </p>
            ) : null}
            {discovery && projects.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "onboarding.welcomeWizard.projects.empty" })}
              </p>
            ) : null}
            <ul className="space-y-2">
              {projects.map((project) => {
                const checked = selected.includes(project.workspacePath);
                return (
                  <li key={project.workspacePath}>
                    <label
                      className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-card p-4"
                      data-testid={`welcome-project-${project.workspacePath}`}
                    >
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={checked}
                        onChange={() =>
                          setSelected((previous) =>
                            toggleWelcomeProjectSelection(previous, project.workspacePath),
                          )
                        }
                        data-testid={`welcome-project-select-${project.workspacePath}`}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="text-ui-base font-medium text-foreground">
                            {project.name}
                          </span>
                          {project.isGitRepository ? (
                            <Badge variant="secondary">
                              {intl.formatMessage({ id: "onboarding.welcomeWizard.projects.git" })}
                            </Badge>
                          ) : null}
                        </span>
                        <span className="mt-1 block break-all font-mono text-ui-sm text-foreground-subtle select-text">
                          {project.workspacePath}
                        </span>
                        <span className="mt-1 block text-ui-sm text-foreground-subtle">
                          {welcomeProjectSourcesLabel(project)} ·{" "}
                          {intl.formatMessage(
                            { id: "onboarding.welcomeWizard.projects.lastActive" },
                            { when: formatDay(project.lastActivityMs) },
                          )}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
            {result ? (
              <div
                className="space-y-2 rounded-xl border border-border bg-card p-4"
                data-testid="welcome-import-result"
              >
                <p className="text-ui-base font-medium text-foreground">
                  {intl.formatMessage(
                    { id: "onboarding.welcomeWizard.projects.importSummary" },
                    {
                      imported: result.importedCount,
                      skipped: result.skippedCount,
                      refused: result.refusedCount,
                    },
                  )}
                </p>
                <p className="text-ui-sm text-foreground-subtle">
                  {intl.formatMessage(
                    { id: "onboarding.welcomeWizard.projects.importMessages" },
                    { messages: result.messageCount },
                  )}
                </p>
                {result.canceled ? (
                  <p
                    className="text-ui-sm text-foreground-subtle"
                    data-testid="welcome-import-canceled"
                  >
                    {intl.formatMessage({ id: "onboarding.welcomeWizard.projects.importCanceled" })}
                  </p>
                ) : null}
                {result.projects.some((project) => project.truncatedSessions > 0) ? (
                  <p className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage(
                      { id: "onboarding.welcomeWizard.projects.truncatedSessions" },
                      {
                        count: result.projects.reduce(
                          (total, project) => total + project.truncatedSessions,
                          0,
                        ),
                      },
                    )}
                  </p>
                ) : null}
                {result.projects.some((project) =>
                  project.imported.some((row) => row.truncated),
                ) ? (
                  <p
                    className="text-ui-sm text-foreground-subtle"
                    data-testid="welcome-import-truncated"
                  >
                    {intl.formatMessage({ id: "onboarding.welcomeWizard.projects.messageCap" })}
                  </p>
                ) : null}
                {result.unavailableProjects.length > 0 ? (
                  <p className="text-ui-sm text-foreground-subtle">
                    {intl.formatMessage(
                      { id: "onboarding.welcomeWizard.projects.unavailableProjects" },
                      { count: result.unavailableProjects.length },
                    )}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
        {error ? (
          <p className="mt-3 text-ui-sm text-destructive" data-testid="welcome-wizard-error">
            {error}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="min-w-0 flex-1 text-ui-sm text-foreground-subtle">
          {step === "agents"
            ? intl.formatMessage({ id: "onboarding.welcomeWizard.agents.footer" })
            : tooManySelected
              ? intl.formatMessage(
                  { id: "onboarding.welcomeWizard.projects.tooMany" },
                  { max: WELCOME_WIZARD_MAX_PROJECTS },
                )
              : intl.formatMessage(
                  { id: "onboarding.welcomeWizard.projects.footer" },
                  { count: selectedCount },
                )}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="lg"
            variant="secondary"
            disabled={busy && !importing}
            onClick={closeWizard}
            data-testid="welcome-wizard-skip"
          >
            {intl.formatMessage({
              id: importing
                ? "onboarding.welcomeWizard.cancelImport"
                : "onboarding.welcomeWizard.skip",
            })}
          </Button>
          {step === "projects" ? (
            <Button
              type="button"
              size="lg"
              variant="secondary"
              disabled={busy}
              onClick={() => setStep("agents")}
            >
              {intl.formatMessage({ id: "common.back" })}
            </Button>
          ) : (
            <Button
              type="button"
              size="lg"
              variant="secondary"
              disabled={port.agentLoading}
              onClick={() => void port.onRefreshAgents()}
              data-testid="welcome-agents-refresh"
            >
              {intl.formatMessage({ id: "onboarding.welcomeWizard.agents.refresh" })}
            </Button>
          )}
          {step === "agents" ? (
            <Button
              type="button"
              size="lg"
              onClick={() => setStep("projects")}
              data-testid="welcome-agents-continue"
            >
              {intl.formatMessage({ id: "onboarding.action.continue" })}
            </Button>
          ) : (
            <Button
              type="button"
              size="lg"
              disabled={busy || !port.importProjects || selectedCount === 0 || tooManySelected}
              onClick={() => void importSelected()}
              data-testid="welcome-projects-import"
            >
              {intl.formatMessage({ id: "onboarding.welcomeWizard.projects.import" })}
            </Button>
          )}
          {result ? (
            <Button type="button" size="lg" onClick={closeWizard} data-testid="welcome-wizard-done">
              {intl.formatMessage({ id: "onboarding.welcomeWizard.done" })}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
