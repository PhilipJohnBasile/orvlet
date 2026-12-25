// Settings → Decision playground (specs/decision-playground.md; ledger row 2470): one typed-decision
// question set run against one to three models side by side, with a stored history that shows how
// each answer moved, an earlier run restored into the editor, and the request exported as curl,
// Python or an MCP client configuration. The models are called through the workspace agent.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ClipboardIcon, HistoryIcon, PlayIcon, PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { formatModelDisplayName } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { logger } from "@/logger.js";
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { evaluationWorkspaceUnavailableReason } from "@/settings/evaluationsModel.js";
import {
  DECISION_PLAYGROUND_MAX_HISTORY,
  DECISION_PLAYGROUND_MAX_OPTIONS,
  DECISION_PLAYGROUND_MAX_QUESTIONS,
  answerMovement,
  decisionMessages,
  exportCurl,
  exportMcpConfig,
  exportPython,
  parseDecisionAnswers,
  restoreRun,
  selectionOf,
  type DecisionAnswer,
  type DecisionHistory,
  type DecisionRun,
  type DecisionRunModel,
} from "@/settings/decision-playground/decisionPlayground.js";
import { DEFAULT_QUESTIONS, optionText, questionFromRow, readHistory, writeHistory } from "@/settings/decision-playground/decisionPlaygroundHistory.js";


export function DecisionPlaygroundSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
}) {
  const reason = evaluationWorkspaceUnavailableReason({ workspacePath, workspaceIdentity, workspacePurpose });
  if (reason || !workspacePath) {
    return (
      <SettingsNoProjectNotice testId="decision-playground-unavailable">
        {reason === "remote"
          ? "The decision playground runs on this Mac only. Open a local project."
          : "The decision playground needs an open local project; its agent calls the models."}
      </SettingsNoProjectNotice>
    );
  }
  return <DecisionPlayground workspacePath={workspacePath} workspaceIdentity={workspaceIdentity ?? undefined} />;
}

function DecisionPlayground({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const services = useOptionalServices();
  const agent = services?.orvletAgentService ?? null;
  const modelRead = useModelSelectionView(workspacePath);
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const [selected, setSelected] = useState<DecisionRunModel[]>([]);
  const [rows, setRows] = useState<Array<{ id: string; question: string; options: string }>>(() =>
    DEFAULT_QUESTIONS.map((question) => ({ id: question.id, question: question.question, options: optionText(question) })),
  );
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [current, setCurrent] = useState<DecisionRun | null>(null);
  const [restored, setRestored] = useState<DecisionRun | null>(null);
  const [history, setHistory] = useState<DecisionHistory>(() => readHistory(workspaceKey));
  const [exportText, setExportText] = useState<string | null>(null);

  useEffect(() => {
    setHistory(readHistory(workspaceKey));
  }, [workspaceKey]);

  const choices = useMemo(() => {
    if (modelRead.state.status !== "ready") return [];
    return modelRead.state.view.providers.flatMap((provider) =>
      provider.models.map((model) => ({
        id: `${provider.providerId}/${model.modelId}`,
        label: `${provider.providerName ?? provider.providerId} · ${formatModelDisplayName(model.modelId)}`,
      })),
    );
  }, [modelRead.state]);

  const questions = useMemo(
    () => rows.flatMap((row, index) => {
      const question = questionFromRow(row.id || `q${index + 1}`, row.question, row.options);
      return question ? [question] : [];
    }),
    [rows],
  );
  const invalidRows = rows.length - questions.length;

  const toggleModel = useCallback((model: DecisionRunModel) => {
    setSelected((currentModels) => {
      if (currentModels.some((item) => item.id === model.id)) return currentModels.filter((item) => item.id !== model.id);
      if (currentModels.length >= 3) {
        toast("Choose at most three models.", { variant: "warning" });
        return currentModels;
      }
      return [...currentModels, model];
    });
    setCurrent(null);
    setRestored(null);
  }, []);

  const run = useCallback(async () => {
    if (!agent || running) return;
    if (selected.length === 0) {
      setStatus("Choose at least one model.");
      return;
    }
    if (questions.length === 0 || invalidRows > 0) {
      setStatus("Every question needs a name and 2 to 12 distinct options.");
      return;
    }
    setRunning(true);
    setStatus(null);
    setRestored(null);
    const startedAt = Date.now();
    const messages = decisionMessages(questions);
    try {
      const results = await Promise.all(
        selected.map(async (model) => {
          try {
            const result = await agent.generateWorkspaceText({
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              selection: selectionOf(model),
              messages,
              querySource: "decision_playground",
              maxOutputTokens: 1024,
              requestTimeoutMs: 120_000,
            });
            return { model, answers: parseDecisionAnswers(result.text, questions) };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              model,
              answers: questions.map<DecisionAnswer>((question) => ({
                questionId: question.id,
                choice: null,
                raw: "",
                status: "error",
                error: message,
              })),
            };
          }
        }),
      );
      const runRecord: DecisionRun = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        at: Date.now(),
        models: selected,
        questions,
        answers: Object.fromEntries(results.map((result) => [result.model.id, result.answers])),
        durationMs: Date.now() - startedAt,
      };
      setCurrent(runRecord);
      setHistory((previous) => {
        const next = [...previous, runRecord].slice(-DECISION_PLAYGROUND_MAX_HISTORY);
        writeHistory(workspaceKey, next);
        return next;
      });
      const failed = results.flatMap((result) => result.answers.filter((answer) => answer.status !== "answered"));
      setStatus(failed.length === 0 ? null : `${failed.length} answer(s) did not match an option; they are shown as invalid, never guessed.`);
    } catch (error) {
      logger.warn("[decision-playground] run failed", error);
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setRunning(false);
    }
  }, [agent, invalidRows, questions, running, selected, workspaceIdentity, workspacePath]);

  const displayed = restored ?? current;
  const previous = displayed ? [...history].reverse().find((run) => run.id !== displayed.id) ?? null : null;
  const movements = displayed ? answerMovement(previous, displayed) : [];

  const exportFor = useCallback(
    (kind: "curl" | "python" | "mcp") => {
      if (!displayed) return;
      const model = displayed.models[0];
      setExportText(
        kind === "mcp" ? exportMcpConfig() : kind === "curl" ? exportCurl(model!, displayed.questions) : exportPython(model!, displayed.questions),
      );
    },
    [displayed],
  );

  return (
    <div className="space-y-6" data-testid="decision-playground">
      <section className="space-y-2">
        <h2 className="text-ui-lg font-medium text-foreground">Typed-decision playground</h2>
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Ask one closed question set and compare the answers of one to three models side by side. Every answer is checked
          against the options; a reply outside them is shown as invalid, never guessed. Runs stay on this Mac.
        </p>
      </section>

      <section className="space-y-2" aria-label="Models">
        <h3 className="text-ui-sm font-medium text-foreground">Models ({selected.length}/3)</h3>
        {modelRead.state.status === "ready" ? (
          <div className="max-h-48 overflow-auto rounded-md border border-border p-2">
            {choices.map((choice) => {
              const checked = selected.some((model) => model.id === choice.id);
              return (
                <label key={choice.id} className="flex cursor-pointer items-center gap-2 py-0.5 text-ui-sm" data-testid="decision-model-choice">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && selected.length >= 3}
                    onChange={() => toggleModel(choice)}
                    data-testid={`decision-model-${choice.id}`}
                  />
                  <span className="min-w-0 truncate">{choice.label}</span>
                  <span className="ml-auto shrink-0 font-mono text-ui-xs text-foreground-subtle">{choice.id}</span>
                </label>
              );
            })}
          </div>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">
            {modelRead.state.status === "error" ? "The model list could not be read." : "Reading the models…"}
          </p>
        )}
      </section>

      <section className="space-y-2" aria-label="Questions">
        <div className="flex items-center gap-2">
          <h3 className="text-ui-sm font-medium text-foreground">Questions ({questions.length})</h3>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={rows.length >= DECISION_PLAYGROUND_MAX_QUESTIONS}
            onClick={() => setRows((currentRows) => [...currentRows, { id: `q${currentRows.length + 1}`, question: "", options: "" }])}
            data-testid="decision-add-question"
          >
            <PlusIcon />
            Add question
          </Button>
        </div>
        <ul className="space-y-2">
          {rows.map((row, index) => (
            <li key={row.id} className="grid gap-2 sm:grid-cols-[auto_1fr_1fr_auto]" data-testid="decision-question-row">
              <span className="self-center font-mono text-ui-sm text-foreground-subtle">{row.id}</span>
              <Input
                value={row.question}
                placeholder="The question"
                aria-label={`Question ${index + 1}`}
                onChange={(event) => setRows((currentRows) => currentRows.map((item) => (item.id === row.id ? { ...item, question: event.target.value } : item)))}
                data-testid="decision-question-text"
              />
              <Input
                value={row.options}
                placeholder="option one, option two"
                aria-label={`Options for question ${index + 1}`}
                onChange={(event) => setRows((currentRows) => currentRows.map((item) => (item.id === row.id ? { ...item, options: event.target.value } : item)))}
                data-testid="decision-question-options"
              />
              <Button
                type="button"
                size="icon-md"
                variant="ghost"
                aria-label={`Remove question ${index + 1}`}
                disabled={rows.length === 1}
                onClick={() => setRows((currentRows) => currentRows.filter((item) => item.id !== row.id))}
              >
                <Trash2Icon className="size-4" />
              </Button>
            </li>
          ))}
        </ul>
        {invalidRows > 0 ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {invalidRows} question(s) need a name and 2 to {DECISION_PLAYGROUND_MAX_OPTIONS} distinct options.
          </p>
        ) : null}
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" disabled={running || selected.length === 0 || invalidRows > 0} onClick={() => void run()} data-testid="decision-run">
          <PlayIcon />
          {running ? "Running…" : "Run decision set"}
        </Button>
        {status ? (
          <p className="min-w-0 flex-1 text-ui-sm text-foreground-subtle" role="status" data-testid="decision-status">
            {status}
          </p>
        ) : null}
      </div>

      {displayed ? (
        <section className="space-y-2" aria-label="Answers" data-testid="decision-answers">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-ui-sm font-medium text-foreground">{restored ? "Restored run" : "This run"}</h3>
            <span className="text-ui-sm text-foreground-subtle">{new Date(displayed.at).toLocaleString()} · {displayed.durationMs} ms</span>
            {restored ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => setRestored(null)}>
                Back to the latest run
              </Button>
            ) : null}
          </div>
          <div className="overflow-auto rounded-md border border-border">
            <table className="w-full text-ui-sm">
              <thead>
                <tr className="border-b border-border text-left">
                  <th className="px-2 py-1 font-medium text-foreground-subtle">Question</th>
                  {displayed.models.map((model) => (
                    <th key={model.id} className="px-2 py-1 font-medium text-foreground-subtle" title={model.id}>
                      {model.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {displayed.questions.map((question) => (
                  <tr key={question.id} className="border-b border-border/60 align-top">
                    <td className="max-w-72 px-2 py-1">
                      <span className="font-mono text-ui-xs text-foreground-subtle">{question.id}</span> {question.question}
                    </td>
                    {displayed.models.map((model) => {
                      const answer = displayed.answers[model.id]?.find((item) => item.questionId === question.id);
                      return (
                        <td key={model.id} className="px-2 py-1" data-testid="decision-answer" data-model={model.id} data-question={question.id} data-choice={answer?.choice ?? ""}>
                          {answer?.status === "answered" ? (
                            <span className="font-medium text-foreground">{answer.choice}</span>
                          ) : (
                            <span className="text-destructive" title={answer?.error ?? "The model did not answer"}>
                              Invalid
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {movements.length > 0 ? (
            <div className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="decision-movement">
              <p className="font-medium text-foreground">Moved since the previous run</p>
              {movements.filter((movement) => movement.moved).map((movement) => {
                const question = displayed.questions.find((item) => item.id === movement.questionId);
                const model = displayed.models.find((item) => item.id === movement.modelId);
                return (
                  <p key={`${movement.questionId}-${movement.modelId}`}>
                    {question?.id} · {model?.label}: {movement.previous ?? "no answer"} → {movement.current ?? "no answer"}
                  </p>
                );
              })}
              {movements.every((movement) => !movement.moved) ? <p>Every answer is unchanged.</p> : null}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => exportFor("curl")} data-testid="decision-export-curl">Export curl</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => exportFor("python")} data-testid="decision-export-python">Export Python</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => exportFor("mcp")} data-testid="decision-export-mcp">Export MCP config</Button>
            {exportText ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  void navigator.clipboard.writeText(exportText).then(
                    () => toast("Copied."),
                    () => toast("Could not copy.", { variant: "warning" }),
                  );
                }}
              >
                <ClipboardIcon />
                Copy
              </Button>
            ) : null}
          </div>
          {exportText ? (
            <pre className="max-h-64 overflow-auto rounded-md border border-border bg-card p-2 font-mono text-ui-xs text-foreground" data-testid="decision-export">
              {exportText}
            </pre>
          ) : null}
        </section>
      ) : null}

      <section className="space-y-2" aria-label="Run history">
        <h3 className="flex items-center gap-1 text-ui-sm font-medium text-foreground">
          <HistoryIcon className="size-3.5" />
          Run history ({history.length})
        </h3>
        {history.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">No runs yet.</p>
        ) : (
          <ul className="space-y-1">
            {[...history].reverse().map((run) => (
              <li key={run.id} className="flex min-w-0 flex-wrap items-center gap-2 text-ui-sm" data-testid="decision-history-run" data-run={run.id}>
                <span className="text-foreground-subtle">{new Date(run.at).toLocaleString()}</span>
                <span className="min-w-0 flex-1 truncate">{run.models.map((model) => model.label).join(" · ")}</span>
                <span className="text-foreground-subtle">{run.questions.length} question(s)</span>
                <Button type="button" size="sm" variant="outline" onClick={() => {
                    const restoredRun = restoreRun(run);
                    setRows(restoredRun.questions.map((question) => ({ id: question.id, question: question.question, options: optionText(question) })));
                    setSelected(restoredRun.models);
                    setRestored(restoredRun);
                  }} data-testid="decision-restore">
                  <RotateCcwIcon />
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
