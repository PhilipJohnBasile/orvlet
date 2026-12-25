// Adaptive first-run step (row 3023): the user allows local sources, the app proposes a setup, every inferred fact is
// shown with its source and can be edited or cleared before saving. Nothing is uploaded; a declined source is not read.
import { useCallback, useEffect, useMemo, useState } from "react";
import { recommendFirstModel } from "@orvlet/shared/first-model-recommendation";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useServices } from "@/hooks/useServices.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import {
  ONBOARDING_SOURCES,
  proposeOnboardingSetup,
  type OnboardingFacts,
  type OnboardingSourceId,
} from "@/onboarding/onboardingInference.js";
import { localLauncherEndpoints } from "@/settings/agentLauncherEndpoints.js";

const EMPTY: OnboardingFacts = { rootEntries: null, packageDependencies: [], pythonDependencies: [], hardware: null, otherAgents: null };
const MAX_MANIFEST_CHARS = 64_000;

function dependencyNamesFromPackageJson(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return [...Object.keys(parsed.dependencies ?? {}), ...Object.keys(parsed.devDependencies ?? {})];
  } catch {
    return [];
  }
}

function dependencyNamesFromPython(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*"?([A-Za-z0-9_.-]+)\s*(?:[<>=~![;"',].*)?$/u.exec(line);
    if (match?.[1] && !/^(name|version|description|requires-python|dependencies|readme|license)$/iu.test(match[1])) names.push(match[1]);
  }
  return names;
}

export function AdaptiveSetupStep(props: {
  workspacePath?: string | undefined;
  workspaceIdentity?: string | undefined;
  onBack: () => void;
  onSaved: () => void;
}) {
  const { providerSettingsService } = useServices();
  const { fileService } = useWorkspaceServices(props.workspacePath ?? null, null, props.workspaceIdentity ?? null);
  const { update } = useSettings();
  const providerRead = useProviderSettingsServiceView(providerSettingsService);
  const [allowed, setAllowed] = useState<ReadonlySet<OnboardingSourceId>>(() => new Set());
  const [facts, setFacts] = useState<OnboardingFacts | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [cleared, setCleared] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (id: OnboardingSourceId) =>
    setAllowed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const analyze = useCallback(async () => {
    setBusy(true);
    setError(null);
    const next: OnboardingFacts = { ...EMPTY };
    try {
      if (allowed.has("project") && props.workspacePath) {
        const entries = await fileService.readdir({ path: props.workspacePath, includeHidden: false }).catch(() => []);
        const names = entries.map((entry) => entry.name);
        next.rootEntries = names;
        const read = async (name: string) =>
          names.includes(name)
            ? (await fileService.readTextFile({ path: `${props.workspacePath}/${name}`, length: MAX_MANIFEST_CHARS }).catch(() => null))?.content ?? ""
            : "";
        next.packageDependencies = dependencyNamesFromPackageJson(await read("package.json"));
        next.pythonDependencies = [...dependencyNamesFromPython(await read("pyproject.toml")), ...dependencyNamesFromPython(await read("requirements.txt"))];
      }
      if (allowed.has("hardware")) {
        const memory = await providerSettingsService.getLocalMachineMemory().catch(() => null);
        const recommendation = recommendFirstModel({
          ...(memory?.totalBytes !== undefined ? { totalMemoryBytes: memory.totalBytes } : {}),
          ...(memory?.chipName ? { machineName: memory.chipName } : {}),
        });
        const installed =
          providerRead.state.status === "ready"
            ? localLauncherEndpoints(providerRead.state.view.providers).filter((entry) => entry.source === "orvlet-engine").flatMap((entry) => entry.models)
            : [];
        next.hardware = {
          machine: memory?.chipName ?? null,
          memoryGb: memory?.totalBytes !== undefined ? Math.round((memory.totalBytes / 1000 ** 3) * 10) / 10 : null,
          recommendedModel: recommendation.kind === "local" ? (recommendation.entry?.repositoryId ?? null) : null,
          installedModels: installed,
        };
      }
      if (allowed.has("agents")) {
        const found: string[] = [];
        for (const [label, folder] of [["Claude Code", "~/.claude"], ["Codex", "~/.codex"], ["Cursor", "~/.cursor"], ["VS Code", "~/.vscode"]] as const) {
          const resolved = await fileService.resolvePath({ path: folder }).catch(() => null);
          if (!resolved) continue;
          const exists = await fileService.checkFilesExist({ paths: [resolved] }).catch(() => []);
          if (exists[0]?.exists) found.push(label);
        }
        next.otherAgents = found;
      }
      setFacts(next);
      setEdits({});
      setCleared(new Set());
    } catch (reason) {
      logger.warn("[onboarding] adaptive analysis failed", { error: String(reason) });
      setError("The local sources could not be read. You can continue without them.");
    } finally {
      setBusy(false);
    }
  }, [allowed, fileService, props.workspacePath, providerRead.state, providerSettingsService]);

  const proposal = useMemo(() => (facts ? proposeOnboardingSetup(facts, answers) : null), [facts, answers]);
  // Follow-up answers are kept in step with the proposal; a changed source choice clears the analysis.
  useEffect(() => {
    setFacts(null);
  }, [allowed]);

  const visible = (proposal?.facts ?? []).filter((fact) => !cleared.has(fact.id));
  const save = async () => {
    if (!proposal) return;
    try {
      await update({
        onboardingProfile: {
          version: 1,
          savedAt: Date.now(),
          declinedSources: ONBOARDING_SOURCES.filter((source) => !allowed.has(source.id)).map((source) => source.id),
          facts: visible.map((fact) => ({
            id: fact.id,
            label: fact.label,
            value: (edits[fact.id] ?? fact.value).slice(0, 400),
            source: fact.source,
            ...(edits[fact.id] !== undefined && edits[fact.id] !== fact.value ? { edited: true } : {}),
          })),
        },
      });
      props.onSaved();
    } catch (reason) {
      logger.warn("[onboarding] saving the adaptive setup failed", { error: String(reason) });
      setError("The setup could not be saved. Nothing was changed.");
    }
  };

  return (
    <div className="flex max-h-[80vh] flex-col gap-4 overflow-y-auto px-8 py-8" data-testid="adaptive-setup">
      <h2 className="text-ui-xl font-semibold text-foreground">Tailor Orvlet to you</h2>
      <p className="text-ui-base text-foreground-subtle">
        Choose what Orvlet may look at on this Mac. Only the sources you tick are read, and nothing leaves this Mac.
      </p>
      <fieldset className="space-y-2" data-testid="adaptive-sources">
        {ONBOARDING_SOURCES.map((source) => (
          <label key={source.id} className="flex cursor-pointer items-start gap-2 rounded-md border border-border px-3 py-2 text-ui-sm">
            <input type="checkbox" className="mt-0.5" checked={allowed.has(source.id)} onChange={() => toggle(source.id)} data-testid={`adaptive-source-${source.id}`} />
            <span>
              <span className="block font-medium text-foreground">{source.label}</span>
              <span className="block text-foreground-subtle">{source.detail}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="flex gap-2">
        <Button type="button" onClick={() => void analyze()} disabled={busy} data-testid="adaptive-analyze">
          {allowed.size === 0 ? "Continue without sources" : "Look and propose"}
        </Button>
        <Button type="button" variant="ghost" onClick={props.onBack} data-testid="adaptive-back">
          Back
        </Button>
      </div>
      {error ? <p className="text-ui-sm text-foreground" role="alert">{error}</p> : null}
      {proposal ? (
        <div className="space-y-3" data-testid="adaptive-proposal">
          {proposal.questions.map((question) => (
            <div key={question.id} className="space-y-1" data-testid={`adaptive-question-${question.id}`}>
              <p className="text-ui-sm font-medium text-foreground">{question.question}</p>
              <div className="flex flex-wrap gap-2">
                {question.options.map((option) => (
                  <Button key={option} type="button" size="sm" variant={answers[question.id] === option ? "default" : "secondary"} onClick={() => setAnswers((current) => ({ ...current, [question.id]: option }))} data-testid={`adaptive-answer-${question.id}-${option}`}>
                    {option}
                  </Button>
                ))}
              </div>
            </div>
          ))}
          <ul className="space-y-2" data-testid="adaptive-facts">
            {visible.map((fact) => (
              <li key={fact.id} className="space-y-1 rounded-md border border-border px-3 py-2" data-testid={`adaptive-fact-${fact.id}`} data-source={fact.source}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-ui-sm font-medium text-foreground">{fact.label}</span>
                  <button type="button" className="text-ui-sm text-foreground-subtle underline-offset-2 hover:underline" onClick={() => setCleared((current) => new Set(current).add(fact.id))} data-testid={`adaptive-clear-${fact.id}`}>
                    Clear
                  </button>
                </div>
                <Input value={edits[fact.id] ?? fact.value} onChange={(event) => setEdits((current) => ({ ...current, [fact.id]: event.target.value }))} data-testid={`adaptive-edit-${fact.id}`} aria-label={fact.label} />
                <p className="text-ui-sm text-foreground-subtle" data-testid={`adaptive-evidence-${fact.id}`}>
                  Source: {fact.source === "answer" ? "your answer" : ONBOARDING_SOURCES.find((entry) => entry.id === fact.source)?.label}. {fact.evidence}
                </p>
              </li>
            ))}
          </ul>
          <Button type="button" onClick={() => void save()} data-testid="adaptive-save">
            Save this setup
          </Button>
        </div>
      ) : null}
    </div>
  );
}
