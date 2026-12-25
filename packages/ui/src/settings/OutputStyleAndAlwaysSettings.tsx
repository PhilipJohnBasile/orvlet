// Settings → Personalization → Output style and Instructions for every turn (specs/personalization.md).
// The output style list and the every-turn file live on the Local Host; the global default style is
// a local setting. Each part saves on its own.
import { useCallback, useEffect, useState } from "react";
import { ALWAYS_INSTRUCTIONS_MAX_CHARS, type AlwaysInstructionsView } from "@orvlet/shared/always-instructions";
import type { OutputStyleList } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function OutputStyleSettings() {
  const service = useOptionalBaseWorkspaceServices()?.outputStyleService ?? null;
  const { settings, update } = useSettings();
  const [list, setList] = useState<OutputStyleList | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!service) return;
    try {
      setList(await service.listOutputStyles());
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service]);

  useEffect(() => {
    void load();
  }, [load, settings?.outputStyle?.defaultStyleId]);

  if (!service) return null;
  const current = list?.defaultStyleId ?? settings?.outputStyle?.defaultStyleId ?? "default";
  const selected = list?.styles.find((style) => style.id === current);

  return (
    <SettingsSubsection
      title="Output style"
      description="How the agent works and answers. The style's text is added to the system prompt of new tasks and resumed tasks; a task can choose its own style in its menu."
    >
      <SettingsRow
        label="Default style"
        description={selected?.description || "No extra style instructions."}
        control={
          <Select
            value={current}
            onValueChange={(value) => {
              void update({ outputStyle: { defaultStyleId: value } })
                .then(() => toast(`New and resumed tasks use the ${list?.styles.find((style) => style.id === value)?.name ?? value} style.`))
                .catch((saveError: unknown) => logger.warn("[output-style] could not save the default", saveError));
            }}
          >
            <SelectTrigger size="lg" aria-label="Default output style" className="w-56 min-w-0 justify-between" data-testid="settings-output-style">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(list?.styles ?? []).map((style) => (
                <SelectItem key={style.id} value={style.id}>
                  {style.source === "user" ? `${style.name} (yours)` : style.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <div className="px-4 pb-3 text-ui-sm text-foreground-subtle">
        Your own styles are Markdown files in <code>{list?.directory ?? "~/.orvlet/output-styles"}</code> (optional front
        matter with name and description, then the style's text).
        {list && list.invalidFiles.length > 0 ? (
          <ul className="mt-1 text-warning">
            {list.invalidFiles.map((file) => (
              <li key={file.fileName}>
                {file.fileName}: {file.error}
              </li>
            ))}
          </ul>
        ) : null}
        {error ? <p className="mt-1 text-destructive">{error}</p> : null}
      </div>
    </SettingsSubsection>
  );
}

export function AlwaysInstructionsSettings() {
  const service = useOptionalBaseWorkspaceServices()?.projectKnowledgeService ?? null;
  const [view, setView] = useState<AlwaysInstructionsView | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!service) return;
    try {
      const next = await service.getAlwaysInstructions({});
      setView(next);
      setDraft(next.user.text);
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!service) return null;
  const dirty = view !== null && draft !== view.user.text;

  const save = async () => {
    if (!view) return;
    setBusy(true);
    try {
      const next = await service.saveAlwaysInstructions({ scope: "user", text: draft, expectedSha256: view.user.sha256 });
      setView(next);
      setDraft(next.user.text);
      setError(null);
      toast("Saved. The next turn of every task uses it.");
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="Instructions for every turn"
      description="Sent with every turn of every task (not only when a task starts), so they are not lost in long conversations. Keep them short; each turn carries them."
    >
      <div className="space-y-2 px-4 py-3">
        <Textarea
          value={draft}
          rows={5}
          data-testid="settings-always-instructions"
          aria-label="Instructions for every turn"
          placeholder="For example: Use British English. Run the tests before you say something works."
          onChange={(event) => setDraft(event.target.value)}
        />
        <div className="flex items-center justify-between text-ui-xs text-foreground-subtlest">
          <span>{view?.user.path ?? "~/.orvlet/always-instructions.md"}</span>
          <span className={draft.trim().length > ALWAYS_INSTRUCTIONS_MAX_CHARS ? "text-warning" : undefined}>
            {`${draft.trim().length} / ${ALWAYS_INSTRUCTIONS_MAX_CHARS} (longer text is cut)`}
          </span>
        </div>
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={!dirty || busy} onClick={() => view && setDraft(view.user.text)}>
            Revert
          </Button>
          <Button type="button" disabled={!dirty || busy} onClick={() => void save()} data-testid="settings-always-instructions-save">
            Save
          </Button>
        </div>
      </div>
    </SettingsSubsection>
  );
}
