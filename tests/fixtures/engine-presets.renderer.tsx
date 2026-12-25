import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IFileService, IServiceAccessor } from "@orvlet/services";
import type { AppSettings, IPlatformService, OrvletEngineModel } from "@orvlet/shared";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { OrvletEnginePresets } from "../../packages/ui/src/settings/local-models/OrvletEnginePresets.js";
declare global {
  interface Window {
    presetsFixture: {
      get(): Promise<AppSettings>;
      update(patch: Partial<AppSettings>): Promise<void>;
      sync(): void;
      catalog(): Promise<{ models: OrvletEngineModel[]; errors: string[] }>;
      selectFile(): Promise<string | null>;
      fileStat(path: string): Promise<{ path: string; size?: number; type: "file" | "directory" }>;
      fileRange(request: { path: string; offset: number; length: number }): Promise<Uint8Array>;
      saveFile(request: {
        data: ArrayBuffer;
        suggestedName: string;
      }): Promise<{ success: boolean; error?: string; path?: string }>;
    };
  }
}
const services = {
  settingService: { get: window.presetsFixture.get, update: window.presetsFixture.update },
  fileService: {
    stat: ({ path }: { path: string }) => window.presetsFixture.fileStat(path),
    readFileRange: window.presetsFixture.fileRange,
  } as Pick<IFileService, "stat" | "readFileRange">,
} as unknown as IServiceAccessor;
const platform = {
  syncAppSettings: window.presetsFixture.sync,
  selectFile: window.presetsFixture.selectFile,
  saveFile: window.presetsFixture.saveFile,
} as unknown as IPlatformService;
function Fixture() {
  const [catalog, setCatalog] = useState<{ models: OrvletEngineModel[]; errors: string[] }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await window.presetsFixture.catalog();
        if (!disposed) setCatalog(result);
      } catch (cause) {
        if (!disposed) setError(String(cause));
      }
      if (!disposed) timer = setTimeout(() => void poll(), 500);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, []);
  return (
    <PlatformProvider platform={platform}>
      <ServiceProvider services={services}>
        <main>
          <h1>Orvlet Presets · isolated native acceptance</h1>
          <p>Actual settings component, durable settings service and local Engine.</p>
          {error ? <p role="alert">{error}</p> : null}
          {catalog ? (
            <OrvletEnginePresets models={catalog.models} presetErrors={catalog.errors} />
          ) : (
            <p>Loading Engine…</p>
          )}
        </main>
      </ServiceProvider>
    </PlatformProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
