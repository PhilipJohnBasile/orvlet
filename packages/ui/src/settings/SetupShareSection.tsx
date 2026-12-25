// Settings → Share my setup (specs/share-my-setup.md, "Host and Settings"): choose parts of your own
// configuration, preview every file the export will contain (secrets already replaced by
// placeholders on the Host), export into a folder you pick, and review a teammate's shared rules.
import { useEffect, useState } from "react";
import type { SetupShareItem, SetupSharePlan } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { OnboardingGuidePanel } from "@/settings/OnboardingGuidePanel.js";
import { SetupShareRulesReview } from "@/settings/SetupShareRulesReview.js";

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/u;

function PlanPreview({ plan }: { plan: SetupSharePlan }) {
  return (
    <div className="space-y-2" data-testid="setup-share-preview">
      <p className="text-ui-sm text-foreground-subtle">
        {plan.files.length} files.{" "}
        {plan.removedSecrets.length > 0 ? `Secrets removed from ${plan.removedSecrets.join(", ")}.` : "No secrets were found."}
        {plan.placeholders.length > 0 ? ` Your teammate sets ${plan.placeholders.join(", ")}.` : ""}
      </p>
      {plan.excluded.length > 0 ? (
        <ul className="text-ui-xs text-foreground-subtle" aria-label="Left out">
          {plan.excluded.map((entry, index) => (
            <li key={index}>
              Left out {entry.item}: {entry.reason}
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="space-y-1">
        {plan.files.map((file) => (
          <li key={file.path}>
            <details className="rounded-md border border-border p-2" data-testid="setup-share-file">
              <summary className="cursor-pointer font-mono text-ui-sm text-foreground">
                {file.path}
                {file.redactions > 0 ? ` · ${file.redactions} removed` : ""}
              </summary>
              <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-ui-xs text-foreground">{file.content}</pre>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function SetupShareSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const service = useOptionalBaseWorkspaceServices()?.setupShareService ?? null;
  const platform = usePlatform();
  const [items, setItems] = useState<SetupShareItem[] | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const [name, setName] = useState("my-setup");
  const [plan, setPlan] = useState<SetupSharePlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const local = Boolean(workspacePath) && !workspaceIdentity?.trim();

  useEffect(() => {
    if (!service || !local || !workspacePath) return;
    let active = true;
    service.listItems({ workspacePath }).then(
      (next) => active && setItems(next),
      (reason: unknown) => active && setError(getErrorMessage(reason)),
    );
    return () => {
      active = false;
    };
  }, [local, service, workspacePath]);

  if (!service) return null;
  if (!local || !workspacePath) {
    return <p className="text-ui-sm text-foreground-subtle">Open a local project to share its setup.</p>;
  }
  const request = { workspacePath, itemIds: [...chosen], name };
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (reason) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  const valid = chosen.size > 0 && NAME.test(name);

  return (
    <div className="space-y-8">
      <div className="space-y-3">
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Export chosen instructions, skills, MCP servers, hooks and permission rules as a plugin
          folder a teammate installs through Orvlet's content review. Secrets become placeholders;
          transcripts, history and memory are never included.
        </p>
        <div className="space-y-3" data-testid="settings-setup-share">
          {items === null ? (
            <p className="text-ui-sm text-foreground-subtle">Looking for shareable items…</p>
          ) : items.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">Nothing to share yet in this project.</p>
          ) : (
            <ul className="space-y-1" aria-label="Items to share">
              {items.map((item) => (
                <li key={item.id} className="flex items-center gap-2" data-testid="setup-share-item">
                  <Checkbox
                    aria-label={item.label}
                    checked={chosen.has(item.id)}
                    onCheckedChange={(value) => {
                      setPlan(null);
                      setChosen((current) => {
                        const next = new Set(current);
                        if (value === true) next.add(item.id);
                        else next.delete(item.id);
                        return next;
                      });
                    }}
                  />
                  <span className="text-ui-sm text-foreground">{item.label}</span>
                  {item.detail ? <span className="text-ui-xs text-foreground-subtlest">{item.detail}</span> : null}
                </li>
              ))}
            </ul>
          )}
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Setup name
            <Input aria-label="Setup name" value={name} onChange={(event) => setName(event.target.value.toLowerCase())} />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={!valid || busy} data-testid="setup-share-preview-button" onClick={() => void act(async () => setPlan(await service.plan(request)))}>
              Preview
            </Button>
            <Button
              size="sm"
              disabled={!valid || busy}
              data-testid="setup-share-export"
              onClick={() =>
                void act(async () => {
                  const destination = await platform.selectDirectory();
                  if (!destination) return;
                  const { folder } = await service.write({ ...request, destination });
                  toast(`Exported to ${folder}`, { actionLabel: "Show in Finder", onAction: () => void platform.openInFileManager(folder) });
                })
              }
            >
              Export…
            </Button>
          </div>
          {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
          {plan ? <PlanPreview plan={plan} /> : null}
        </div>
      </div>
      <OnboardingGuidePanel service={service} workspacePath={workspacePath} />
      <SettingsSubsection
        title="A teammate's setup"
        description="Install a shared setup folder from Plugins → Add source (enter the folder path), then install the plugin it lists. Its proposed permission rules are reviewed here and added only when you choose them."
      >
        <SetupShareRulesReview service={service} workspacePath={workspacePath} />
      </SettingsSubsection>
    </div>
  );
}
