/**
 * Row 2666 (specs/model-revision-store.md): the disk previous revisions keep, the rollback that uses it, and the
 * first-run background check that upgrades an older downloaded model with the old revision kept as a backup.
 */
import { useCallback, useEffect, useState } from "react";
import type {
  OrvletEngineModel,
  OrvletEngineModelBackups,
  OrvletEngineModelUpgrades,
  OrvletEngineUpgradeReview,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { isEngineMissingFromBuild, plainEngineText } from "@/settings/OptionalEngineNotice.js";
import { ModelUpgradeReviewDialog } from "./ModelUpgradeReviewDialog.js";
import { formatBytes } from "./modelLibraryShared.js";

export function ModelUpdatesCard({
  models,
  onModelsChange,
  onRefresh,
}: {
  models: readonly OrvletEngineModel[];
  onModelsChange: (models: readonly OrvletEngineModel[]) => void;
  onRefresh: () => void;
}) {
  const { providerSettingsService } = useServices();
  const [backups, setBackups] = useState<OrvletEngineModelBackups | null>(null);
  const [upgrades, setUpgrades] = useState<OrvletEngineModelUpgrades | null>(null);
  const [review, setReview] = useState<OrvletEngineUpgradeReview | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // An engine that is not part of this build has no backups or updates to show; the page's one warning row explains it.
  const [engineMissing, setEngineMissing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [nextBackups, nextUpgrades] = await Promise.all([
        providerSettingsService.listOrvletEngineModelBackups(),
        providerSettingsService.getOrvletEngineModelUpgrades(),
      ]);
      setBackups(nextBackups);
      setUpgrades(nextUpgrades);
      setError(null);
      setEngineMissing(false);
    } catch (loadError) {
      logger.warn("[ModelLibrary] reading model backups failed", loadError);
      const message = describe(loadError);
      if (isEngineMissingFromBuild(message)) {
        setEngineMissing(true);
        setError(null);
      } else {
        setError(plainEngineText(message));
      }
    }
  }, [providerSettingsService]);

  useEffect(() => {
    void load();
    // The first-run check runs in Main; refresh so its result appears without reopening the page.
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [load]);

  const run = async (label: string, operation: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await operation();
    } catch (actionError) {
      if (label === "upgrade") setReview(null);
      logger.warn(`[ModelLibrary] model update ${label} failed`, actionError);
      setError(describe(actionError));
    } finally {
      setBusy(null);
    }
  };

  const checkNow = () =>
    void run("check", async () => {
      setUpgrades(await providerSettingsService.checkOrvletEngineModelUpgrades());
      await load();
    });

  const clearBackups = () =>
    void run("clear", async () => {
      setBackups(await providerSettingsService.clearOrvletEngineModelBackups());
      onRefresh();
    });

  const rollback = (folder: string) =>
    void run(`rollback:${folder}`, async () => {
      onModelsChange(await providerSettingsService.rollbackOrvletEngineModel(folder));
      await load();
    });

  const reviewModel = (model: OrvletEngineModel) => void run("review", async () => {
    setNotice(null);
    setReview(await providerSettingsService.reviewOrvletEngineModelUpgrade(model.id));
  });

  const upgradeModel = (acceptCompanionLicense?: string) => {
    if (!review) return;
    const { installed, details } = review;
    void run("upgrade", async () => {
      const download = await providerSettingsService.upgradeOrvletEngineModel({
        folder: installed.folder, repository: installed.repository, source: installed.source, format: installed.format,
        reviewedModelId: installed.modelId, installedRevision: installed.revision,
        // ModelScope's current revision is verified by expectedRevision before files are selected.
        ...(installed.source === "huggingface" ? { revision: details.revision } : {}),
        expectedRevision: details.revision,
        ...(acceptCompanionLicense ? { acceptCompanionLicense } : {}),
      });
      setReview(null);
      setNotice(`Revision ${download.revision.slice(0, 12)} is in Downloads.`);
      onRefresh();
    });
  };

  const managed = models.filter((model) => model.source === "orvlet" && model.format !== "diffusers"
    && (model.repository || (model.format === "gguf" && model.id.split("/").length > 2)));
  const backendModels = managed.length;
  const upgraded = upgrades?.upgraded.filter((entry) => !entry.error) ?? [];
  const failed = upgrades?.upgraded.filter((entry) => entry.error) ?? [];

  if (engineMissing) return null;

  return (
    <div data-testid="model-updates-card" className="divide-y divide-border">
      <div className="flex flex-wrap items-start justify-between gap-2 pb-3 pt-1">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-ui-base font-medium text-foreground">Model updates</h3>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            {upgrades?.checkedAt
              ? `Checked ${new Date(upgrades.checkedAt).toLocaleString()} · ${backendModels} downloaded model${backendModels === 1 ? "" : "s"} · ${upgraded.length} upgraded`
              : "The first check runs in the background after the app starts for a new version."}
          </p>
          {upgraded.length > 0 ? (
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="model-updates-upgraded">
              {upgraded
                .map((entry) => `${entry.folder} ${entry.fromRevision.slice(0, 8)} → ${entry.toRevision.slice(0, 8)}`)
                .join(", ")}{" "}
              (previous revisions kept)
            </p>
          ) : null}
          {failed.length > 0 ? (
            <p className="max-w-[70ch] text-ui-sm text-destructive" data-testid="model-updates-failed">
              {failed.map((entry) => `${entry.folder}: ${entry.error}`).join(" · ")}
            </p>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null || upgrades?.running === true}
          data-testid="model-updates-check"
          onClick={checkNow}
        >
          {upgrades?.running || busy === "check" ? "Checking…" : "Check now"}
        </Button>
      </div>

      {managed.length ? (
        <ul className="space-y-1 py-2">
          {managed.map((model) => (
            <li key={model.id} className="flex flex-wrap items-center justify-between gap-2 py-1 text-ui-sm">
              <span className="break-words">{model.name}</span>
              <Button type="button" variant="outline" size="sm" disabled={busy !== null || upgrades?.running === true}
                aria-label={`Review revision for ${model.name}`} onClick={() => reviewModel(model)}>Review revision</Button>
            </li>
          ))}
        </ul>
      ) : null}
      {review ? <ModelUpgradeReviewDialog key={review.details.revision} review={review} busy={busy !== null}
        onClose={() => setReview(null)} onUpgrade={upgradeModel} /> : null}
      {notice ? <p role="status" className="py-2 text-ui-sm text-foreground-subtle">{notice}</p> : null}

      <div className="flex flex-wrap items-center justify-between gap-2 py-3">
        <div className="min-w-0">
          <h3 className="flex items-baseline gap-2 text-ui-base font-medium text-foreground" data-testid="model-updates-backup-size">
            <span>Backups</span>
            <span className="text-ui-sm font-normal tabular-nums text-foreground-subtle">
              {backups ? formatBytes(backups.totalBytes) : "Checking…"}
            </span>
          </h3>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Older revisions you can roll back to. Clearing them frees disk space.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy !== null || !backups || backups.items.length === 0 || backups.totalBytes === 0}
          data-testid="model-updates-clear-backups"
          onClick={clearBackups}
        >
          Clear backups
        </Button>
      </div>

      {backups && backups.items.length > 0 ? (
        <ul className="py-2">
          {backups.items.map((item) => (
            <li
              key={item.revision}
              className="flex flex-wrap items-center gap-2 py-1 text-ui-sm"
              data-testid="model-updates-backup-row"
            >
              <span className="font-mono text-ui-xs text-foreground-subtle">{item.revision.slice(0, 12)}</span>
              <span className="text-ui-xs text-foreground-subtle">{formatBytes(item.bytes)}</span>
              {item.folders.map((folder) => (
                <Button
                  key={folder}
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  data-testid="model-updates-rollback"
                  onClick={() => rollback(folder)}
                >
                  Roll back {folder}
                </Button>
              ))}
            </li>
          ))}
        </ul>
      ) : null}

      {error ? <p className="pb-3 text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
