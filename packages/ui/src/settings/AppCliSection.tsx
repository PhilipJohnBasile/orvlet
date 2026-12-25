// Settings → Tools → App CLI (specs/app-cli-generation.md): mounts the generation form and wires
// preview and generate to the Local Host's IAppCliService. Generate shows the exact files first:
// the first press on a plan the user has not previewed only previews it.
import { useState } from "react";
import type { AppCliPlan } from "@orvlet/shared/app-cli-generation";
import { AppCliPanel, type AppCliPlanDraft } from "@/app-cli/AppCliPanel.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function draftToAppCliPlan(draft: AppCliPlanDraft): AppCliPlan {
  return {
    appName: draft.appName.trim(),
    ...(draft.bundleId.trim() ? { bundleId: draft.bundleId.trim() } : {}),
    actions: draft.actions.map((action) => ({
      name: action.name.trim(),
      description: action.description.trim(),
      command: action.command.trim(),
      needsApproval: action.needsApproval,
    })),
  };
}

export function AppCliSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const service = useOptionalBaseWorkspaceServices()?.appCliService ?? null;
  const [preview, setPreview] = useState<Array<{ path: string; content: string }> | undefined>();
  const [previewedKey, setPreviewedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [written, setWritten] = useState<string[]>([]);
  const local = Boolean(workspacePath) && !workspaceIdentity?.trim();

  if (!service) return null;
  if (!local || !workspacePath) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="app-cli-needs-project">
        Open a local project to generate an app CLI. The wrapper and the skill are written under that project's .orvlet folder.
      </p>
    );
  }

  const runPreview = async (plan: AppCliPlan): Promise<boolean> => {
    const result = await service.preview({ plan });
    if ("reason" in result) {
      setPreview(undefined);
      setPreviewedKey(null);
      setError(result.reason);
      return false;
    }
    setPreview(result.files);
    setPreviewedKey(JSON.stringify(plan));
    return true;
  };

  const run = async (work: () => Promise<void>) => {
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

  return (
    <div className="space-y-3" data-testid="settings-app-cli">
        <AppCliPanel
          busy={busy}
          preview={preview}
          error={error}
          onPreview={(draft) => {
            setWritten([]);
            void run(async () => void (await runPreview(draftToAppCliPlan(draft))));
          }}
          onGenerate={(draft) =>
            void run(async () => {
              const plan = draftToAppCliPlan(draft);
              if (previewedKey !== JSON.stringify(plan)) {
                // The user approves exactly the files they have seen: show them, write nothing yet.
                setWritten([]);
                if (await runPreview(plan)) setError("Review the files below, then press Generate again to write them.");
                return;
              }
              const result = await service.generate({ workspacePath, plan });
              if ("reason" in result) {
                setError(result.reason);
                return;
              }
              setWritten(result.written);
              toast("App CLI written.", { durationMs: 4_000 });
            })
          }
        />
        {written.length > 0 ? (
          <ul className="text-ui-sm text-foreground" data-testid="app-cli-written">
            {written.map((path) => (
              <li key={path} className="font-mono">
                Wrote {path}
              </li>
            ))}
          </ul>
        ) : null}
    </div>
  );
}
