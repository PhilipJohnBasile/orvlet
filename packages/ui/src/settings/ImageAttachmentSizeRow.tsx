// Settings → General → Image attachment size (specs/image-attachment-guard.md). 1568 px by default; largest file 10 MB.
import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { resolveLayeredSetting, summarizeTargets } from "@orvlet/shared/settings-scope";
import { SettingLayersIcon } from "@/settings/SettingLayersIcon.js";
import { useSettingsScopeStore } from "@/settings/settingsScopeStore.js";
import { useSettingsProjects } from "@/settings/SettingsScopeBar.js";
import { clearImageAttachmentOverrides } from "@/settings/imageAttachmentOverrides.js";

const LABEL = "Keep original image quality";
const MAX_LABEL = "Largest image attachment (MB)";

export function ImageAttachmentSizeRow() {
  const { settings, update } = useSettings();
  const { environmentService } = useServices();
  const target = useSettingsScopeStore((state) => state.target);
  const projects = useSettingsProjects();
  const overrides = settings?.projectSettingOverrides ?? {};
  const device = settings?.imageAttachmentMaxMb;
  const [repositoryByProject, setRepositoryByProject] = useState<Record<string, number | undefined>>({});
  useEffect(() => {
    const needed =
      target.kind === "project"
        ? projects.filter((project) => project.key === target.key)
        : target.kind === "all"
          ? projects
          : [];
    if (needed.length === 0 || !environmentService) return;
    let cancelled = false;
    void Promise.all(
      needed.map(async (project) => {
        try {
          const state = await environmentService.getProjectEnvironment({
            workspacePath: project.workspacePath,
            ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
          });
          return [
            project.key,
            state.file.status === "ok" ? state.file.definition.settings?.imageAttachmentMaxMb : undefined,
          ] as const;
        } catch {
          return [project.key, undefined] as const;
        }
      }),
    ).then((entries) => {
      if (!cancelled) setRepositoryByProject(Object.fromEntries(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [environmentService, projects, target]);
  const resolveFor = (projectKey: string | null) =>
    resolveLayeredSetting<number>({
      default: 10,
      environment: device,
      repository: projectKey ? repositoryByProject[projectKey] : undefined,
      project: projectKey ? overrides[projectKey]?.imageAttachmentMaxMb : undefined,
    });
  const resolved = target.kind === "project" ? resolveFor(target.key) : target.kind === "device" ? resolveFor(null) : null;
  const summary = target.kind === "all" ? summarizeTargets(projects.map((project) => resolveFor(project.key))) : null;
  const stored = resolved?.value ?? summary?.value ?? 10;
  const [draft, setDraft] = useState<string | null>(null);
  const shown = target.kind === "all" && summary?.mixed ? "" : (draft ?? String(stored));
  const invalid = draft !== null && !/^\d+$/u.test(draft.trim()) ? true : draft !== null && (Number(draft) < 1 || Number(draft) > 100);
  const writeProject = (key: string, value: number | undefined) => {
    const next = { ...overrides };
    const entry = { ...next[key] };
    if (value === undefined) delete entry.imageAttachmentMaxMb;
    else entry.imageAttachmentMaxMb = value;
    if (Object.keys(entry).length === 0) delete next[key];
    else next[key] = entry;
    return update({ projectSettingOverrides: next });
  };
  const commit = () => {
    if (draft === null || invalid) return;
    const next = Number(draft.trim());
    setDraft(null);
    const save =
      target.kind === "project"
        ? writeProject(target.key, next)
        : target.kind === "all"
          ? update({ projectSettingOverrides: Object.fromEntries(projects.map((project) => [project.key, { ...overrides[project.key], imageAttachmentMaxMb: next }])) })
          : update({ imageAttachmentMaxMb: next });
    void save.catch((error: unknown) => logger.warn("[settings] could not save the image limit", error));
  };
  const resetToInherit = () => {
    if (target.kind === "project") void writeProject(target.key, undefined).catch((error: unknown) => logger.warn("[settings] could not reset the image limit", error));
    else if (target.kind === "all") void update({ projectSettingOverrides: clearImageAttachmentOverrides(overrides) }).catch((error: unknown) => logger.warn("[settings] could not reset the image limits", error));
  };
  const canReset = target.kind === "project" ? overrides[target.key]?.imageAttachmentMaxMb !== undefined : target.kind === "all" && projects.some((project) => overrides[project.key]?.imageAttachmentMaxMb !== undefined);
  return (
    <>
      <SettingsRow
        label={LABEL}
        description="Attached images are scaled down so their longest side is at most 1568 px before a model sees them. Turn this on to allow up to 2000 px (larger files and more tokens). Images are never scaled up. Applies to agents started from now on."
        control={
          <Switch
            aria-label={LABEL}
            checked={settings?.imageAttachmentMaxEdge === "original"}
            data-testid="settings-image-original-switch"
            onCheckedChange={(checked) => {
              void update({ imageAttachmentMaxEdge: checked ? "original" : "default" }).catch((error: unknown) =>
                logger.warn("[settings] could not save the image size setting", error),
              );
            }}
          />
        }
      />
      <SettingsRow
        label={MAX_LABEL}
        description={invalid ? "Enter a whole number from 1 to 100." : "The largest image you can attach, separate from other attachments. 10 MB unless you change it (1 to 100). A larger image is refused with a message naming this limit."}
        control={
          <div className="flex items-center gap-2">
          <SettingLayersIcon
            resolved={resolved}
            mixed={Boolean(summary?.mixed)}
            format={(value) => `${value} MB`}
            onReset={canReset ? resetToInherit : undefined}
            overridingProjects={target.kind === "device" ? projects.filter((project) => overrides[project.key]?.imageAttachmentMaxMb !== undefined).map((project) => project.label) : undefined}
            onResetAll={target.kind === "device" ? () => void update({ projectSettingOverrides: clearImageAttachmentOverrides(overrides) }).catch((error: unknown) => logger.warn("[settings] could not reset the image limits", error)) : undefined}
          />
          <Input
            aria-label={MAX_LABEL}
            data-testid="settings-image-max-mb"
            className="w-20"
            inputMode="numeric"
            value={shown}
            aria-invalid={invalid}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
            }}
          />
          </div>
        }
      />
    </>
  );
}
