// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse: document-parsing models (row 2634, specs/document-parser-library.md). Each catalog parser is listed
 * with its size, licence and whether the library holds it; **Install** starts the engine's normal Hub download of its
 * repository. An installed parser is offered by the Host as a route of Settings → Media → Create → Document to Markdown.
 */
import { useCallback, useEffect, useState } from "react";
import { DownloadIcon, Loader2Icon } from "lucide-react";
import { DOCUMENT_PARSER_CATALOG, GATED_JOB_ERROR_PREFIX, SPEECH_MODEL_CATALOG, listDocumentParsers, listSpeechModels, type DocumentParserCatalogEntry } from "@orvlet/shared/document-parser-models";
import { addonInstalledBytes, addonPackages, type TrainingStateView } from "@orvlet/shared/train-and-export";
import { orvletEngineLicenseAcceptanceKey } from "@orvlet/shared";
import type { OrvletEngineDownload, OrvletEngineModel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { ModelFitBadge } from "@/settings/local-models/ModelFitBadge.js";
import { formatBytes } from "./modelLibraryShared.js";
import type { TrainCall } from "./trainCall.js";

export function DocumentParsersCard({ models, downloads, memoryTotalBytes, onDownloadStarted, variant = "document" }: {
  /** `speech`: the speech recognition and voice models (row 2923); the default lists the document parsers (row 2634). */
  variant?: "document" | "speech";
  models: readonly OrvletEngineModel[];
  downloads: readonly OrvletEngineDownload[];
  memoryTotalBytes: number | undefined;
  onDownloadStarted: () => void;
}) {
  const speech = variant === "speech";
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const [train, setTrain] = useState<TrainingStateView | undefined>(undefined);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  /** Gated entries: the user's own Hugging Face token (kept only in this field and sent once; never stored) and the last refusal. */
  const [tokens, setTokens] = useState<Readonly<Record<string, string>>>({});
  const [gatedBusy, setGatedBusy] = useState<string | null>(null);
  const [gatedMessage, setGatedMessage] = useState<Readonly<Record<string, string>>>({});
  const call = useCallback<TrainCall>(
    async (request) => {
      if (!platform.trainAndExport) throw new Error("The Python add-on runs only in the Orvlet desktop app on a Mac.");
      const result = await platform.trainAndExport(request);
      if (result.state) setTrain(result.state);
      if (!result.ok) throw new Error(result.error ?? "The request failed.");
      return result;
    },
    [platform],
  );
  const installing = train?.jobs.some((job) => job.kind === "environment" && (job.state === "running" || job.state === "queued")) ?? false;
  useEffect(() => {
    void call({ op: "state" }).catch((stateError: unknown) => logger.warn("[ModelLibrary] Reading the Python add-on failed", stateError));
  }, [call]);
  useEffect(() => {
    if (!installing) return;
    const timer = setInterval(() => void call({ op: "state" }).catch(() => undefined), 2_000);
    return () => clearInterval(timer);
  }, [installing, call]);
  const assessment = train?.addon.assessment;
  const capability = speech ? assessment?.speechModels : assessment?.documentParsing;
  const gatedJob = (entry: DocumentParserCatalogEntry) => train?.jobs.find((job) => job.kind === "download" && job.name === `Download ${entry.repository}`);
  const downloadGated = async (entry: DocumentParserCatalogEntry) => {
    setGatedBusy(entry.id);
    setGatedMessage((previous) => ({ ...previous, [entry.id]: "" }));
    try {
      await call({ op: "downloadGatedModel", repository: entry.repository, ...(tokens[entry.id]?.trim() ? { token: tokens[entry.id]!.trim() } : {}) });
      setTokens((previous) => ({ ...previous, [entry.id]: "" }));
    } catch (gatedError) {
      setGatedMessage((previous) => ({ ...previous, [entry.id]: describe(gatedError) }));
    } finally {
      setGatedBusy(null);
    }
  };
  useEffect(() => {
    // A finished gated download adds a model folder: ask the library to list again.
    if (train?.jobs.some((job) => job.kind === "download" && job.state === "completed")) onDownloadStarted();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [train?.jobs.filter((job) => job.kind === "download" && job.state === "completed").length]);
  const installIntoAddon = async () => {
    setRuntimeBusy(true);
    setRuntimeError(null);
    try {
      const found = await call({ op: "findPythons" });
      // The pinned set was measured on Python 3.12, so the oldest base that meets the minimum (3.12) is the one to use.
      const minor = (version: string | undefined) => Number.parseInt((version ?? "0.0").split(".")[1] ?? "0", 10);
      const base = [...(found.candidates ?? [])]
        .filter((candidate) => !candidate.problem && minor(candidate.version) >= 12)
        .sort((a, b) => minor(a.version) - minor(b.version))[0];
      if (!base) throw new Error("Orvlet's environment needs a Python 3.12 or later as its base. Install one (for example with Homebrew) and try again.");
      const packages = addonPackages(false, false, true, speech);
      const accepted = await confirm({
        title: speech ? "Install the speech model packages into Orvlet's Python environment?" : "Install the document parser packages into Orvlet's Python environment?",
        description: `Orvlet creates ${train?.addon.managedPath ?? "its environment"} with ${base.path} and installs ${packages.length} pinned packages (about ${formatBytes(addonInstalledBytes(packages))} installed), including mlx-vlm, from the Python Package Index. This replaces the Python add-on's saved choice with that environment. Nothing is installed without this approval.`,
        confirmLabel: "Create and install",
        cancelLabel: "Cancel",
      });
      if (accepted) await call({ op: "createEnvironment", basePython: base.path, includeGgufConversion: false, includeDocumentParsers: true, ...(speech ? { includeSpeechModels: true } : {}) });
    } catch (installError) {
      setRuntimeError(describe(installError));
    } finally {
      setRuntimeBusy(false);
    }
  };
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The engine refused a download until the user accepts the model's licence; the id is the engine's own. */
  const [licensePrompt, setLicensePrompt] = useState<{ entryId: string; license: string; key: string } | null>(null);
  const prefix = speech ? "speech-model" : "document-parser";
  const catalog = speech ? SPEECH_MODEL_CATALOG : DOCUMENT_PARSER_CATALOG;
  const rows = speech ? listSpeechModels(models) : listDocumentParsers(models);
  const downloading = (entry: DocumentParserCatalogEntry) =>
    downloads.some((download) => download.repository === entry.repository && download.phase !== "completed" && download.phase !== "cancelled");

  const install = async (entry: DocumentParserCatalogEntry, accepted?: { key: string }) => {
    setBusy(entry.id);
    setError(null);
    setLicensePrompt(null);
    try {
      // The engine's acceptance key is the licence id of the repository's details, not the name it prints in its refusal.
      const details = await providerSettingsService.getOrvletEngineModelDetails(entry.repository, "mlx", "huggingface");
      const license = details.license;
      if (license?.requiresAcceptance && !accepted) {
        setLicensePrompt({ entryId: entry.id, license: license.name ?? license.id ?? "none stated", key: orvletEngineLicenseAcceptanceKey(license) });
        return;
      }
      await providerSettingsService.startOrvletEngineDownload({
        source: "huggingface",
        repository: entry.repository,
        format: "mlx",
        ...(license?.requiresAcceptance && accepted ? { acceptLicense: accepted.key } : {}),
      });
      onDownloadStarted();
    } catch (installError) {
      logger.warn("[ModelLibrary] Installing a document parser failed", installError);
      setError(describe(installError));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid={`${prefix}s-card`}>
        <div className="text-ui-base font-medium text-foreground">{speech ? "Speech models" : "Document parsers"}</div>
        <p className="text-ui-sm text-foreground-subtle">
          {speech
            ? "Local speech recognition (audio to Markdown with word timestamps) and voice models. An installed model appears in Settings → Media → Create. Only open, ungated models are listed; gated ones need you to accept their licence on Hugging Face. Installing downloads the model from Hugging Face; check its licence first."
            : "Local models that turn a page image into Markdown with tables. An installed parser appears in Settings → Media → Create as Document to Markdown. Installing downloads the model from Hugging Face; check its licence first."}
        </p>
        <ul className="space-y-1.5">
          {rows.map((row) => (
            <li key={row.entry.id} className="flex flex-wrap items-center gap-1.5 text-ui-sm" data-testid={`${prefix}-${row.entry.id}`} data-state={row.state}>
              <span className="font-medium text-foreground">{row.entry.name}</span>
              <span className="text-foreground-subtle">{row.entry.note}</span>
              <Badge variant="outline">{row.entry.license}</Badge>
              <Badge variant="outline">{formatBytes(row.model ? (row.model as OrvletEngineModel).sizeBytes ?? row.entry.approxBytes : row.entry.approxBytes)}</Badge>
              <ModelFitBadge fit={{ weightsBytes: row.entry.approxBytes, overheadBytes: 1_000_000_000, ...(memoryTotalBytes !== undefined ? { totalMemoryBytes: memoryTotalBytes } : {}) }} />
              {row.state !== "installed" ? (
                <span className="w-full text-ui-xs text-foreground-subtle" data-testid={`${prefix}-license-disclosure-${row.entry.id}`}>
                  Pre-download license disclosure: {row.entry.repository} (~{formatBytes(row.entry.approxBytes)}) is licensed under {row.entry.license}. Review the license terms before downloading weights.
                </span>
              ) : null}
              {row.entry.gated && row.state !== "installed" ? (
                <GatedRow
                  entry={row.entry}
                  prefix={prefix}
                  job={gatedJob(row.entry)}
                  token={tokens[row.entry.id] ?? ""}
                  onToken={(value) => setTokens((previous) => ({ ...previous, [row.entry.id]: value }))}
                  busy={gatedBusy === row.entry.id}
                  message={gatedMessage[row.entry.id]}
                  onDownload={() => void downloadGated(row.entry)}
                  onOpenLicense={() => void platform.openExternal?.(row.entry.gated!.licenseUrl)}
                  disabled={!platform.trainAndExport}
                />
              ) : (
                <>
                  <Badge variant={row.state === "installed" ? "default" : "secondary"} data-testid={`${prefix}-state-${row.entry.id}`}>
                    {row.state === "installed" ? "Installed" : downloading(row.entry) ? "Downloading" : "Not installed"}
                  </Badge>
                  <Button type="button" size="sm" variant="outline" className="ml-auto" data-testid={`${prefix}-install-${row.entry.id}`}
                    disabled={row.state === "installed" || busy !== null || downloading(row.entry)} onClick={() => void install(row.entry)}>
                    {busy === row.entry.id ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
                    Install
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
        <div className="space-y-1 rounded-md border border-border px-3 py-2" data-testid={`${prefix}-runtime`} data-ready={capability?.ok ? "true" : "false"}>
          <div className="text-ui-sm font-medium text-foreground">Python runtime</div>
          {train?.addon.python ? (
            <p className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid={`${prefix}-runtime-python`}>
              {train.addon.python}
              {assessment ? ` · Python ${assessment.python}` : ""}
              {assessment?.packages["mlx-vlm"] ? ` · mlx-vlm ${assessment.packages["mlx-vlm"]}` : ""}
              {train.addon.managed ? " · Orvlet's environment" : ""}
            </p>
          ) : (
            <p className="text-ui-xs text-foreground-subtle" data-testid={`${prefix}-runtime-python`}>No Python add-on is set up yet (Models → Train → Python add-on).</p>
          )}
          {capability?.ok ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid={`${prefix}-runtime-ready`}>{speech ? "Ready: this Python can run the speech models." : "Ready: this Python can run the document parsers."}</p>
          ) : (
            <p className="text-ui-sm text-foreground" data-testid={`${prefix}-runtime-missing`}>
              {capability?.reason ?? "The Python add-on needs mlx, mlx-vlm and transformers to run the document parsers."}
            </p>
          )}
          {!capability?.ok ? (
            <Button type="button" size="sm" variant="outline" data-testid={`${prefix}-runtime-install`} disabled={runtimeBusy || installing || !platform.trainAndExport} onClick={() => void installIntoAddon()}>
              {runtimeBusy || installing ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
              {installing ? "Installing…" : "Install into the Python add-on"}
            </Button>
          ) : null}
          {runtimeError ? <p role="alert" className="text-ui-sm text-destructive" data-testid={`${prefix}-runtime-error`}>{runtimeError}</p> : null}
        </div>
        {licensePrompt ? (
          <div className="space-y-1 rounded-md border border-border px-3 py-2" role="alert" data-testid={`${prefix}-license-prompt`}>
            <p className="text-ui-sm text-foreground">
              {catalog.find((entry) => entry.id === licensePrompt.entryId)?.name} needs you to accept its licence ({licensePrompt.license}) before it is downloaded. Read it on the model page first.
            </p>
            <Button type="button" size="sm" data-testid={`${prefix}-accept-license`} onClick={() => {
              const entry = catalog.find((candidate) => candidate.id === licensePrompt.entryId);
              if (entry) void install(entry, { key: licensePrompt.key });
            }}>
              I accept the licence, install
            </Button>
          </div>
        ) : null}
        <p className="text-ui-xs text-foreground-subtle">{catalog.length} {speech ? "models" : "parsers"} listed. Runs in the Python add-on (mlx-vlm); ORVLET_DOCUMENT_PARSER_PYTHON and _TOOL override it.</p>
        {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid={`${prefix}s-error`}>{error}</p> : null}
      </div>
    </SettingsGroupCard>
  );
}

/** A licence-gated model: shows "Needs licence on Hugging Face" with the licence page; downloads from the original repository with the user's own token. */
function GatedRow({ entry, prefix, job, token, onToken, busy, message, onDownload, onOpenLicense, disabled }: {
  entry: DocumentParserCatalogEntry;
  prefix: string;
  job: { state: string; error?: string | undefined } | undefined;
  token: string;
  onToken: (value: string) => void;
  busy: boolean;
  message: string | undefined;
  onDownload: () => void;
  onOpenLicense: () => void;
  disabled: boolean;
}) {
  const running = busy || job?.state === "running" || job?.state === "queued";
  const refused = job?.state === "failed" && job.error?.startsWith(GATED_JOB_ERROR_PREFIX) ? job.error.slice(GATED_JOB_ERROR_PREFIX.length).trim() : null;
  return (
    <div className="flex w-full flex-wrap items-center gap-1.5" data-testid={`${prefix}-gated-${entry.id}`} data-state={running ? "downloading" : "needs-license"}>
      <Badge variant="secondary" data-testid={`${prefix}-state-${entry.id}`}>{running ? "Downloading" : "Needs licence on Hugging Face"}</Badge>
      <Button type="button" size="sm" variant="outline" data-testid={`${prefix}-license-link-${entry.id}`} onClick={onOpenLicense}>
        Open licence page
      </Button>
      <Input
        type="password"
        aria-label={`Hugging Face token for ${entry.name}`}
        data-testid={`${prefix}-token-${entry.id}`}
        className="w-56"
        placeholder="Your Hugging Face token"
        autoComplete="off"
        value={token}
        onChange={(event) => onToken(event.target.value)}
      />
      <Button type="button" size="sm" data-testid={`${prefix}-gated-download-${entry.id}`} disabled={disabled || running || !token.trim()} onClick={onDownload}>
        {running ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
        Download with my token
      </Button>
      <p className="w-full text-ui-xs text-foreground-subtle">
        Accept the licence at {entry.gated?.licenseUrl}, then paste your own token. Orvlet downloads from {entry.repository} only, never from a copy, and does not keep the token.
      </p>
      {refused ? <p role="alert" className="w-full text-ui-sm text-destructive" data-testid={`${prefix}-gated-refused-${entry.id}`}>{refused}</p> : null}
      {message ? <p role="alert" className="w-full text-ui-sm text-destructive">{message}</p> : null}
    </div>
  );
}
