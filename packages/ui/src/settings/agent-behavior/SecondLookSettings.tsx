// Settings → Agent behavior → Second look (specs/second-look.md): an opt-in, read-only reviewer of
// each finished turn of the active local project, off by default.
import { useEffect, useMemo, useState } from "react";
import type { ModelSelection } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function SecondLookSettings({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const service = useOptionalBaseWorkspaceServices()?.secondLookService ?? null;
  const services = useOptionalServices();
  const modelRead = useModelSelectionServiceView(services?.modelSelectionService ?? null);
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [opinion, setOpinion] = useState<boolean | null>(null);
  const [checkerModel, setCheckerModel] = useState<ModelSelection | null>(null);
  const local = Boolean(workspacePath) && !workspaceIdentity?.trim();
  const target = local && workspacePath ? { workspacePath } : null;

  useEffect(() => {
    if (!service || !local || !workspacePath) return;
    let active = true;
    service.getSetting({ workspacePath }).then(
      (next) => active && setEnabled(next.enabled),
      () => active && setEnabled(false),
    );
    service.getOpinionSetting({ workspacePath }).then(
      (next) => {
        if (!active) return;
        setOpinion(next.enabled);
        setCheckerModel(next.checkerModel ?? null);
      },
      () => active && setOpinion(false),
    );
    return () => {
      active = false;
    };
  }, [service, workspacePath, local]);

  const models = useMemo(
    () =>
      (view?.providers ?? []).flatMap((provider) =>
        provider.models
          .filter((model) => model.config.enabled !== false)
          .map((model) => ({
            value: `${provider.providerId}\u0000${model.modelId}`,
            label: `${provider.providerName ?? provider.providerId} · ${model.modelId}`,
          })),
      ),
    [view],
  );
  const checkerValue = checkerModel ? `${checkerModel.providerId}\u0000${checkerModel.modelId}` : "";
  const chooseChecker = (value: string) => {
    if (!service || !target) return;
    const [providerId, modelId] = value.split("\u0000");
    if (!providerId || !modelId) return;
    const selection = { providerId, modelId };
    const previous = checkerModel;
    setCheckerModel(selection);
    service.setOpinionSetting({ ...target, enabled: opinion === true, checkerModel: selection }).then(
      (saved) => setCheckerModel(saved.checkerModel ?? null),
      (error: unknown) => {
        setCheckerModel(previous);
        toast(`Could not save: ${getErrorMessage(error)}`, { variant: "warning" });
      },
    );
  };

  if (!service) return null;
  return (
    <SettingsSubsection title="Second look">
      <SwitchRow
        label="Second look for this project"
        description={
          target
            ? "After each finished turn, a read-only reviewer on your chosen model looks for a likely oversight (skipped tests, an unanswered question, a failed command) and shows at most one note above the composer. It has no tools and costs tokens on that model."
            : "Open a local project to turn Second look on for it."
        }
        checked={enabled === true}
        disabled={!target || enabled === null}
        testId="settings-second-look-switch"
        onChange={(next) => {
          if (!target) return;
          setEnabled(next);
          service.setSetting({ ...target, enabled: next }).then(
            (saved) => setEnabled(saved.enabled),
            (error: unknown) => {
              setEnabled(!next);
              toast(`Could not save: ${getErrorMessage(error)}`, { variant: "warning" });
            },
          );
        }}
      />
      <SwitchRow
        label="Second opinion for this project"
        description={
          target
            ? "When a task finishes, your chosen model (pick one from a different vendor than the working model) re-checks the result against your request and lists disagreements next to it. Rate each opinion; a checker that is rarely useful is collapsed. It has no tools and costs tokens on that model."
            : "Open a local project to turn Second opinion on for it."
        }
        checked={opinion === true}
        disabled={!target || opinion === null}
        testId="settings-second-opinion-switch"
        onChange={(next) => {
          if (!target) return;
          setOpinion(next);
          service.setOpinionSetting({ ...target, enabled: next }).then(
            (saved) => setOpinion(saved.enabled),
            (error: unknown) => {
              setOpinion(!next);
              toast(`Could not save: ${getErrorMessage(error)}`, { variant: "warning" });
            },
          );
        }}
      />
      {opinion ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3" data-testid="settings-second-opinion-model">
          <div className="min-w-0">
            <p className="text-ui-base text-foreground">Checker model</p>
            <p className="text-ui-caption text-foreground-subtle">
              The model that re-checks finished results. Pick one from a different vendor than the model that does the
              work; without a choice the project&apos;s preferred model is used.
            </p>
          </div>
          <Select value={checkerValue} onValueChange={chooseChecker}>
            <SelectTrigger size="lg" className="w-72 min-w-0 justify-between" aria-label="Checker model" data-testid="settings-second-opinion-model-select">
              <SelectValue placeholder="Project model" />
            </SelectTrigger>
            <SelectContent>
              {models.map((model) => (
                <SelectItem key={model.value} value={model.value}>
                  {model.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
