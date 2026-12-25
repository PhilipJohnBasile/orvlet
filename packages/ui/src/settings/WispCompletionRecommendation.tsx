// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useState } from "react";
import {
  WISP2_DOWNLOAD_BYTES,
  evaluateWispGate,
  isOrvletEngineDownloadActive,
  type OrvletEngineDownload,
  type OrvletEngineModel,
  type WispGate,
} from "@orvlet/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { WispModelAction, installedWisp2Model, isWispDownloadPending } from "./model-library/WispModelAction.js";

interface LocalWispState {
  gate: WispGate;
  installed: OrvletEngineModel | undefined;
  download: OrvletEngineDownload | undefined;
}

export function WispCompletionRecommendation() {
  const service = useOptionalBaseWorkspaceServices()?.providerSettingsService;
  const [local, setLocal] = useState<LocalWispState | null>(null);
  const activeId = local?.download && isOrvletEngineDownloadActive(local.download) ? local.download.id : undefined;

  useEffect(() => {
    if (!service) return;
    let disposed = false;
    const readLocal = async () => {
      try {
        const [hardware, engine] = await Promise.all([service.getLocalMachineMemory(), service.getOrvletEngineState()]);
        if (disposed || hardware.platform !== "darwin" || hardware.architecture !== "arm64" || engine.process === "unavailable") return;
        const [models, downloads] = await Promise.all([service.listOrvletEngineModels(), service.listOrvletEngineDownloads()]);
        if (!disposed) setLocal({
          gate: evaluateWispGate({ ...hardware, memoryTotalBytes: hardware.totalBytes }),
          installed: installedWisp2Model(models),
          download: downloads.find(isWispDownloadPending),
        });
      } catch {
        // This optional recommendation needs local engine facts to offer an action.
      }
    };
    void readLocal();
    return () => { disposed = true; };
  }, [service]);

  // Only watch an in-flight local download while its row is mounted.
  useEffect(() => {
    if (!service || !activeId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const download = (await service.listOrvletEngineDownloads()).find((entry) => entry.id === activeId);
        const installed = download?.phase === "completed"
          ? installedWisp2Model(await service.listOrvletEngineModels(true))
          : undefined;
        if (disposed) return;
        setLocal((previous) => previous && ({ ...previous, download, installed: installed ?? previous.installed }));
        if (download && isOrvletEngineDownloadActive(download)) timer = setTimeout(() => void refresh(), 1_000);
      } catch {
        // Downloads remains the source for status and controls if the local read fails.
      }
    };
    timer = setTimeout(() => void refresh(), 1_000);
    return () => { disposed = true; clearTimeout(timer); };
  }, [service, activeId]);

  if (!service || !local) return null;
  const { gate, installed, download } = local;
  const size = Math.round(WISP2_DOWNLOAD_BYTES / 1024 ** 2);
  const detail = download?.phase === "failed"
    ? download.error
    : gate.state === "available" ? null : gate.reason;

  return (
    <SettingsRow
      label="Wisp-2 0.8B (local autocomplete)"
      description={`Apache-2.0 · About ${size} MiB. ${detail || "Adds fill-in-the-middle ghost text on this Mac."}`}
      control={
        <WispModelAction
          service={service}
          installed={installed}
          gate={gate}
          downloading={Boolean(download && isWispDownloadPending(download))}
          useLabel="Use for completions"
          onDownloadStarted={(started) => setLocal((previous) => previous && ({ ...previous, download: started }))}
        />
      }
    />
  );
}
