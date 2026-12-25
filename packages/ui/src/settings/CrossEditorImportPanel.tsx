/** Import from another editor (specs/cross-editor-compatibility.md): pick a local snippet/
 * keybinding file or extension manifest, review one result per item, then save clips or apply
 * bindings through their owners. Nothing is fetched or executed; manifests are report-only. */
import { useCallback, useMemo, useState } from "react";
import { FileInput } from "lucide-react";
import { CROSS_EDITOR_FILE_MAX_BYTES } from "@orvlet/shared/cross-editor-addons";
import { runCrossEditorImport, type CrossEditorImportItem, type CrossEditorImportKind, type CrossEditorImportResult } from "@orvlet/shared/cross-editor-import";
import { reviewOpenVsxAddonPackage, type OpenVsxReviewOptions } from "@orvlet/shared/cross-editor-open-vsx-review";
import type { OpenVsxAddonPackage } from "@orvlet/shared/open-vsx";
import type { ContextualClipInput } from "@orvlet/shared";
import type { TranslatedKeybinding } from "@orvlet/shared/cross-editor-keybindings";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";
import { logger } from "@/logger.js";
import { buildShortcutOverridesAfterAppend, buildShortcutOverridesAfterSteal } from "@/shortcuts/conflicts.js";
import { resolveEffectiveShortcutBindings } from "@/shortcuts/bindings.js";
import { useTerminalWorkbenchService } from "@/terminal/useTerminalWorkbench.js";
import { KIND_OPTIONS } from "./crossEditorImportOptions.js";
import { OpenVsxAddonSearch, type OpenVsxAddonService } from "./OpenVsxAddonSearch.js";
import { CrossEditorImportItemList, type CrossEditorApplyOutcome } from "./CrossEditorImportItemList.js";
import { useOpenVsxImportActions } from "./useOpenVsxImportActions.js";
import {
  CrossEditorSkeletonSection,
  useSkeletonFileActions,
  type SkeletonSaveOutcome,
} from "./CrossEditorSkeletonSection.js";

export type { CrossEditorApplyOutcome } from "./CrossEditorImportItemList.js";

export interface CrossEditorImportContext {
  existingClipTitles: string[];
  effectiveBindings: Record<string, readonly string[]>;
}

export function CrossEditorImportPanelView({
  onPickFile,
  loadImportContext,
  onSaveClips,
  onApplyKeybindings,
  onSaveSkeleton,
  onCopySkeleton,
  openVsx,
  onInstallAddons,
}: {
  onPickFile: () => Promise<{ text: string; fileLabel: string } | null>;
  loadImportContext: (kind: CrossEditorImportKind) => Promise<CrossEditorImportContext>;
  onSaveClips: (clips: ContextualClipInput[]) => Promise<Record<string, CrossEditorApplyOutcome>>;
  onApplyKeybindings: (
    items: CrossEditorImportItem[],
  ) => Promise<Record<string, CrossEditorApplyOutcome>>;
  /** Saves a generated Orvlet extension skeleton through the user's own Save dialog. */
  onSaveSkeleton?: (fileName: string, source: string) => Promise<SkeletonSaveOutcome>;
  onCopySkeleton?: (source: string) => Promise<void>;
  /** Open VSX search for declarative add-ons; absent where the Host offers no network operations. */
  openVsx?: { service: OpenVsxAddonService | null; loadReviewContext: () => Promise<OpenVsxReviewOptions> };
  /** Installs checked grammar and file icon theme items through the editor add-on store. */
  onInstallAddons?: (items: CrossEditorImportItem[]) => Promise<Record<string, CrossEditorApplyOutcome>>;
}) {
  const [kind, setKind] = useState<CrossEditorImportKind>("vscode-snippets");
  const [result, setResult] = useState<CrossEditorImportResult | null>(null);
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [outcomes, setOutcomes] = useState<Record<string, CrossEditorApplyOutcome> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const applicableChecked = useMemo(
    () => (result?.items ?? []).filter((item) => item.applicable && checked[item.id]),
    [checked, result],
  );

  const pick = async () => {
    setError(null);
    setOutcomes(null);
    try {
      const picked = await onPickFile();
      if (!picked) return;
      const context = await loadImportContext(kind);
      const next = runCrossEditorImport(kind, picked.text, {
        fileLabel: picked.fileLabel,
        existingClipTitles: context.existingClipTitles,
        effectiveBindings: context.effectiveBindings,
      });
      setResult(next);
      setChecked(Object.fromEntries(next.items.map((item) => [item.id, item.selectedByDefault])));
      if (next.error) setError(next.error);
    } catch (pickError) {
      setError(pickError instanceof Error ? pickError.message : String(pickError));
    }
  };

  const reviewPackage = async (pkg: OpenVsxAddonPackage) => {
    setError(null);
    setOutcomes(null);
    const context = (await openVsx?.loadReviewContext()) ?? {};
    const next = reviewOpenVsxAddonPackage(pkg, context);
    setResult(next);
    setChecked(Object.fromEntries(next.items.map((item) => [item.id, item.selectedByDefault])));
  };

  const saveClipItems = async (items: CrossEditorImportItem[]) => {
    const byTitle = await onSaveClips(items.flatMap((item) => (item.clip ? [item.clip] : [])));
    return Object.fromEntries(
      items.map((item) => [item.id, byTitle[item.clip?.title ?? item.label] ?? { ok: false, message: "Not saved." }]),
    ) as Record<string, CrossEditorApplyOutcome>;
  };

  const apply = async () => {
    if (!result || applicableChecked.length === 0) return;
    setBusy(true);
    try {
      if (result.kind === "open-vsx-package") {
        const clips = applicableChecked.filter((item) => item.clip);
        const keys = applicableChecked.filter((item) => item.keybinding);
        const addons = applicableChecked.filter((item) => item.addon);
        const unavailable = Object.fromEntries(
          addons.map((item) => [item.id, { ok: false, message: "Installing needs this computer's local Host." }]),
        );
        setOutcomes({
          ...(clips.length > 0 ? await saveClipItems(clips) : {}),
          ...(keys.length > 0 ? await onApplyKeybindings(keys) : {}),
          ...(addons.length > 0 ? (onInstallAddons ? await onInstallAddons(addons) : unavailable) : {}),
        });
      } else if (result.kind === "vscode-snippets") {
        const byTitle = await onSaveClips(
          applicableChecked.flatMap((item) => (item.clip ? [item.clip] : [])),
        );
        setOutcomes(
          Object.fromEntries(
            applicableChecked.map((item) => [
              item.id,
              byTitle[item.clip?.title ?? item.label] ?? { ok: false, message: "Not saved." },
            ]),
          ),
        );
      } else if (result.kind === "vscode-keybindings" || result.kind === "jetbrains-keymap") {
        setOutcomes(await onApplyKeybindings(applicableChecked));
      }
    } catch (applyError) {
      setError(applyError instanceof Error ? applyError.message : String(applyError));
    } finally {
      setBusy(false);
    }
  };

  const identity = result?.extensionIdentity;
  const identityLine = identity
    ? [
        identity.displayName ?? identity.name ?? identity.id,
        identity.version ? `v${identity.version}` : undefined,
        identity.publisher ?? identity.vendor ?? identity.organization,
        identity.license ? `License: ${identity.license}` : "License not stated in the source",
      ]
        .filter(Boolean)
        .join(" · ")
    : null;

  return (
    <section
      className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3"
      data-testid="cross-editor-import-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-ui-lg font-semibold text-foreground">Import from another editor</h2>
        <div className="flex items-center gap-2">
          <Select
            value={kind}
            onValueChange={(value) => {
              setKind(value as CrossEditorImportKind);
              setResult(null);
              setOutcomes(null);
              setError(null);
            }}
          >
            <SelectTrigger
              aria-label="What to import"
              className="h-8 w-56 text-ui-sm"
              data-testid="cross-editor-import-kind"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KIND_OPTIONS.map((option) => (
                <SelectItem key={option.kind} value={option.kind}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void pick()}
            data-testid="cross-editor-import-pick"
          >
            <FileInput className="size-4" />
            Choose file…
          </Button>
        </div>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        {KIND_OPTIONS.find((option) => option.kind === kind)?.hint} The file is read from this
        computer only after you choose it; nothing is downloaded and no foreign code runs. Color
        themes import from Settings → Appearance → Color theme.
      </p>
      {openVsx ? <OpenVsxAddonSearch service={openVsx.service} onPackage={reviewPackage} /> : null}
      {error ? (
        <p className="text-ui-sm text-destructive" data-testid="cross-editor-import-error">
          {error}
        </p>
      ) : null}
      {result && !result.error ? (
        <div className="flex flex-col gap-2" data-testid="cross-editor-import-report">
          <p className="text-ui-sm text-foreground-subtle">
            {result.provenance.fileLabel ? `From ${result.provenance.fileLabel}. ` : ""}
            {result.provenance.license
              ? `License: ${result.provenance.license}.`
              : result.kind === "open-vsx-package"
                ? "License not stated by Open VSX."
                : (identityLine ?? "License not stated in the source.")}
          </p>
          {result.notes.map((note) => (
            <p key={note} className="text-ui-sm text-foreground-subtle">
              {note}
            </p>
          ))}
          <CrossEditorImportItemList
            items={result.items}
            checked={checked}
            outcomes={outcomes}
            onCheckedChange={(id, value) => setChecked((current) => ({ ...current, [id]: value }))}
          />
          {result.items.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">Nothing was found in this file.</p>
          ) : null}
          {result.executablePlan && result.skeleton ? (
            <CrossEditorSkeletonSection
              plan={result.executablePlan}
              skeleton={result.skeleton}
              {...(onSaveSkeleton ? { onSave: onSaveSkeleton } : {})}
              {...(onCopySkeleton ? { onCopy: onCopySkeleton } : {})}
            />
          ) : null}
          {!outcomes && applicableChecked.length > 0 ? (
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => void apply()}
                data-testid="cross-editor-import-apply"
              >
                {result.kind === "open-vsx-package"
                  ? `Apply ${applicableChecked.length} item(s)`
                  : result.kind === "vscode-keybindings" || result.kind === "jetbrains-keymap"
                    ? `Apply ${applicableChecked.length} shortcut(s)`
                    : `Save ${applicableChecked.length} clip(s)`}
              </Button>
            </div>
          ) : null}
          {!outcomes &&
          result.items.some((item) => item.applicable) &&
          applicableChecked.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              Nothing is checked, so nothing will be saved. Conflicting items start unchecked.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Wires the panel to the Local Host file service, the clips owner and shortcut settings. */
export function CrossEditorImportPanel() {
  const platform = usePlatform();
  const files = useOptionalBaseWorkspaceServices()?.fileService ?? null;
  const clipsService = useTerminalWorkbenchService();
  const { settings, update } = useSettings();

  const onPickFile = useCallback(async () => {
    if (!files) throw new Error("Importing a file needs the local Host's file access.");
    const path = await platform.selectFile();
    if (!path) return null;
    const text = await readLocalFileText(files, path, CROSS_EDITOR_FILE_MAX_BYTES);
    return { text, fileLabel: path.split(/[\\/]/).pop() ?? path };
  }, [files, platform]);

  const loadImportContext = useCallback(
    async (kind: CrossEditorImportKind): Promise<CrossEditorImportContext> => {
      const existingClipTitles =
        kind === "vscode-snippets" && clipsService
          ? (await clipsService.listClips()).clips.map((clip) => clip.title)
          : [];
      return {
        existingClipTitles,
        effectiveBindings: resolveEffectiveShortcutBindings(settings?.shortcutBindings),
      };
    },
    [clipsService, settings?.shortcutBindings],
  );

  const onSaveClips = useCallback(
    async (clips: ContextualClipInput[]) => {
      const outcomes: Record<string, CrossEditorApplyOutcome> = {};
      if (!clipsService) {
        for (const clip of clips)
          outcomes[clip.title] = { ok: false, message: "Clips are not available in this window." };
        return outcomes;
      }
      for (const clip of clips) {
        try {
          // The save input carries no execute flag; clip insertion never runs a clip.
          await clipsService.saveClip({
            clip: {
              title: clip.title,
              content: clip.content,
              scope: clip.scope ?? "editor",
              ...(clip.language ? { language: clip.language } : {}),
              ...(clip.trigger ? { trigger: clip.trigger } : {}),
            },
          });
          outcomes[clip.title] = { ok: true };
        } catch (saveError) {
          logger.warn("[cross-editor-import] could not save an imported clip", saveError);
          outcomes[clip.title] = {
            ok: false,
            message: saveError instanceof Error ? saveError.message : String(saveError),
          };
        }
      }
      return outcomes;
    },
    [clipsService],
  );

  const onApplyKeybindings = useCallback(
    async (items: CrossEditorImportItem[]) => {
      const outcomes: Record<string, CrossEditorApplyOutcome> = {};
      let overrides: Record<string, string[]> | undefined = settings?.shortcutBindings
        ? Object.fromEntries(
            Object.entries(settings.shortcutBindings).map(([key, value]) => [key, [...value]]),
          )
        : undefined;
      const applied: CrossEditorImportItem[] = [];
      for (const item of items) {
        const keybinding: TranslatedKeybinding | undefined = item.keybinding;
        if (!keybinding) {
          outcomes[item.id] = { ok: false, message: "No binding to apply." };
          continue;
        }
        const effective = resolveEffectiveShortcutBindings(overrides);
        const owner = Object.entries(effective).find(([, bindings]) =>
          bindings?.includes(keybinding.binding),
        )?.[0];
        if (owner === keybinding.commandId) {
          outcomes[item.id] = { ok: true, message: "Already bound." };
          continue;
        }
        overrides =
          owner !== undefined
            ? buildShortcutOverridesAfterSteal(
                overrides,
                keybinding.commandId,
                keybinding.binding,
                {
                  mode: "add",
                },
              )
            : buildShortcutOverridesAfterAppend(
                overrides,
                keybinding.commandId,
                keybinding.binding,
              );
        applied.push(item);
      }
      if (applied.length > 0 && overrides) {
        try {
          await update({ shortcutBindings: overrides });
          for (const item of applied) outcomes[item.id] = { ok: true };
        } catch (saveError) {
          logger.warn("[cross-editor-import] could not save imported shortcuts", saveError);
          for (const item of applied)
            outcomes[item.id] = {
              ok: false,
              message: saveError instanceof Error ? saveError.message : String(saveError),
            };
        }
      }
      return outcomes;
    },
    [settings?.shortcutBindings, update],
  );

  const { onSaveSkeleton, onCopySkeleton } = useSkeletonFileActions(platform);
  const pluginManagement = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const listClipTitles = useCallback(
    async () => (clipsService ? (await clipsService.listClips()).clips.map((clip) => clip.title) : []),
    [clipsService],
  );
  const { loadReviewContext, onInstallAddons } = useOpenVsxImportActions({
    addonService: pluginManagement,
    listClipTitles,
    shortcutBindings: settings?.shortcutBindings,
  });

  return (
    <CrossEditorImportPanelView
      onPickFile={onPickFile}
      loadImportContext={loadImportContext}
      onSaveClips={onSaveClips}
      onApplyKeybindings={onApplyKeybindings}
      onSaveSkeleton={onSaveSkeleton}
      onCopySkeleton={onCopySkeleton}
      openVsx={{ service: pluginManagement, loadReviewContext }}
      onInstallAddons={onInstallAddons}
    />
  );
}
