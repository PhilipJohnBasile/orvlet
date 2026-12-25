// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useRef, useState } from "react";
import { DownloadIcon, Loader2Icon } from "lucide-react";
import {
  WISP2_REPOSITORY,
  ORVLET_ENGINE_TEMPLATE_ID,
  wispDownloadRequest,
  type OrvletEngineDownload,
  type OrvletEngineModel,
  type WispGate,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { IProviderSettingsService } from "@orvlet/services";
import { useFileEditorSettings } from "@/lib/fileEditorSettings.js";
import { resolveInstalledWisp } from "@/lib/wispCompletionModel.js";
export { installedWisp2Model, installedWispModel } from "@/lib/wispCompletionModel.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

export function isWispDownloadPending(download: OrvletEngineDownload): boolean {
  return (download.source ?? "huggingface") === "huggingface" &&
    download.repository === WISP2_REPOSITORY &&
    download.format === "mlx" &&
    download.phase !== "completed" && download.phase !== "cancelled";
}

export function WispModelAction({
  service,
  installed,
  gate,
  downloading,
  useLabel,
  onDownloadStarted,
}: {
  service: IProviderSettingsService;
  installed: OrvletEngineModel | undefined;
  gate: WispGate;
  downloading: boolean;
  useLabel: string;
  onDownloadStarted(download: OrvletEngineDownload): void;
}) {
  const selection = useFileEditorSettings((state) => state.settings.completionModel);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<string>();
  useEffect(() => {
    if (!installed || selection?.modelId !== installed.id) {
      setSelectedProvider(undefined);
      return;
    }
    let active = true;
    void service.getView().then(({ providers }) => {
      if (active) setSelectedProvider(providers.find((provider) =>
        provider.providerId === selection.providerId && provider.templateId === ORVLET_ENGINE_TEMPLATE_ID && provider.enabled
      )?.providerId);
    }).catch(() => { if (active) setSelectedProvider(undefined); });
    return () => { active = false; };
  }, [installed?.id, selection, service]);
  const selected = Boolean(installed && selection && selection.modelId === installed.id && selection.providerId === selectedProvider);
  const disabled = busy || selected || (!installed && (downloading || gate.state !== "available"));

  const apply = async () => {
    if (disabled || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (installed) {
        const { providerId, modelId } = await resolveInstalledWisp(service, installed);
        const settings = useFileEditorSettings.getState();
        if (settings.settings.completionModel === selection) {
          settings.update({ completionModel: { providerId, modelId } });
        }
      } else {
        const download = await service.startOrvletEngineDownload(wispDownloadRequest());
        onDownloadStarted(download);
      }
    } catch (cause) {
      setError(describe(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1">
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void apply()}>
        {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : installed ? null : <DownloadIcon aria-hidden="true" />}
        {selected ? "Selected for completions" : installed ? useLabel : downloading ? "In Downloads" : "Download"}
      </Button>
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
