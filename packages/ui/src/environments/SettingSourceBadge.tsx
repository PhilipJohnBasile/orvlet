// Where a project setting's effective value comes from (specs/project-environments.md, "Where a setting comes from"):
// the project's own choice, the repository file, or the default. The badge says so and, for the project's own
// choice, offers Reset so the next layer applies again.
import { Layers } from "lucide-react";
import { Button } from "@/components/ui/button.js";

export type SettingSource = "project" | "repository" | "default";

export const SETTING_SOURCE_TEXT: Record<SettingSource, string> = {
  project: "Your choice for this project",
  repository: "Set by the repository file",
  default: "Default",
};

/** `user` is the Host's name for the project's own choice. */
export function settingSourceOf(source: "default" | "user" | "file" | undefined): SettingSource {
  return source === "user" ? "project" : source === "file" ? "repository" : "default";
}

export function SettingSourceBadge({ source, onReset, busy = false }: { source: SettingSource; onReset?: () => void; busy?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2 text-ui-sm text-foreground-subtle" data-testid={`setting-source-${source}`}>
      <Layers className="size-3.5" aria-hidden />
      <span>{SETTING_SOURCE_TEXT[source]}</span>
      {source === "project" && onReset ? (
        <Button size="sm" variant="link" className="h-auto p-0" disabled={busy} data-testid="setting-source-reset" onClick={onReset}>
          Reset
        </Button>
      ) : null}
    </span>
  );
}
