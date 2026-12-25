// Settings → Share my setup → Team onboarding guide (specs/app-ui-refresh-2026-10.md §11): a ramp-up
// guide written from this project's setup and local usage, shown for review (and editing) before it
// is saved as a Markdown file in a folder the user picks. Nothing is written until Save.
import { useState } from "react";
import type { OnboardingGuide } from "@orvlet/services";
import type { ISetupShareService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

function guideFileName(workspacePath: string): string {
  const leaf = workspacePath.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) ?? "project";
  const slug = leaf.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "") || "project";
  return `onboarding-${slug}.md`;
}

export function OnboardingGuidePanel({
  service,
  workspacePath,
}: {
  service: Pick<ISetupShareService, "buildOnboardingGuide" | "writeOnboardingGuide">;
  workspacePath: string;
}) {
  const platform = usePlatform();
  const [guide, setGuide] = useState<OnboardingGuide | null>(null);
  const [markdown, setMarkdown] = useState("");
  const [busy, setBusy] = useState<"build" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (kind: "build" | "save", work: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (reason) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsSubsection
      title="Team onboarding guide"
      description="Writes a ramp-up guide for a teammate from your own setup and usage in this project: frequent commands, skills, workflows and the conventions in your instructions. It is built on this Mac, shown here for you to edit, and saved only when you choose a folder."
    >
      <div className="space-y-3" data-testid="settings-onboarding-guide">
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null}
            data-testid="onboarding-guide-build"
            onClick={() =>
              void act("build", async () => {
                const next = await service.buildOnboardingGuide({ workspacePath });
                setGuide(next);
                setMarkdown(next.markdown);
              })
            }
          >
            {busy === "build" ? "Writing…" : guide ? "Write again" : "Write guide"}
          </Button>
          {guide ? (
            <Button
              size="sm"
              disabled={busy !== null || !markdown.trim()}
              data-testid="onboarding-guide-save"
              onClick={() =>
                void act("save", async () => {
                  const folder = await platform.selectDirectory();
                  if (!folder) return;
                  const separator = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
                  const { path } = await service.writeOnboardingGuide({
                    markdown,
                    destination: `${folder.replace(/[\\/]+$/u, "")}${separator}${guideFileName(workspacePath)}`,
                  });
                  toast(`Saved ${path}`, { actionLabel: "Show in Finder", onAction: () => void platform.openInFileManager(path) });
                })
              }
            >
              Save as Markdown…
            </Button>
          ) : null}
        </div>
        {error ? (
          <p className="text-ui-sm text-destructive" data-testid="onboarding-guide-error">
            {error}
          </p>
        ) : null}
        {guide ? (
          <div className="space-y-2" data-testid="onboarding-guide-review">
            <p className="text-ui-xs text-foreground-subtle">
              {guide.basedOn.length > 0 ? `Written from ${guide.basedOn.join(", ")}.` : "Little setup or history was found, so this is a short outline."}
              {guide.redactions > 0 ? ` ${guide.redactions} secret-like values were removed.` : ""} Edit anything before you save.
            </p>
            <Textarea
              aria-label="Onboarding guide"
              value={markdown}
              rows={16}
              className="font-mono text-ui-sm"
              onChange={(event) => setMarkdown(event.target.value)}
              data-testid="onboarding-guide-text"
            />
          </div>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
