// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Settings → Local models → Orvlet Engine → Import Neural Engine artifact (row 2473,
 * specs/coreml-artifact-import.md). The user names an artifact folder that holds one
 * .mlmodel/.mlpackage/.mlmodelc and its parity.json; the engine compiles it in place, replays the
 * parity reference and checks compute-plan placement before the import is registered.
 */
import { useState } from "react";
import { FolderOpenIcon, Loader2Icon } from "lucide-react";
import type { OrvletEngineCoreMLArtifactImport } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";

export function CoreMLArtifactImportRow({
  disabled,
  onError,
}: {
  disabled?: boolean;
  onError: (message: string) => void;
}) {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<OrvletEngineCoreMLArtifactImport | null>(null);

  const chooseFolder = () => {
    void platform.selectDirectory?.().then((chosen) => {
      if (chosen) setFolder(chosen);
    }, () => undefined);
  };

  const importArtifact = async () => {
    const source = folder.trim();
    if (!source) return;
    setBusy(true);
    setResult(null);
    try {
      const imported = await providerSettingsService.importOrvletEngineCoreMLArtifact(source);
      setResult(imported);
      if (!imported.ok) onError(`Neural Engine artifact: ${imported.reason ?? "the import failed."}`);
    } catch (error) {
      onError(`Neural Engine artifact: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-border py-3" data-testid="coreml-artifact-import">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-ui-lg font-medium text-foreground">Import Neural Engine artifact</h3>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            A folder with one Core ML model and its parity.json. The engine compiles it, checks its
            outputs against the reference and confirms Neural Engine placement before registering it.
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={disabled || busy} data-testid="coreml-artifact-choose" onClick={chooseFolder}>
          <FolderOpenIcon data-icon="inline-start" aria-hidden="true" />
          Choose folder
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Neural Engine artifact folder"
          className="min-w-72 flex-1"
          placeholder="/path/to/artifact-folder"
          value={folder}
          disabled={disabled || busy}
          data-testid="coreml-artifact-folder"
          onChange={(event) => setFolder(event.target.value)}
        />
        <Button type="button" size="sm" disabled={disabled || busy || !folder.trim()} data-testid="coreml-artifact-import-button" onClick={() => void importArtifact()}>
          {busy ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
          Import
        </Button>
      </div>
      {result ? (
        <p
          className={result.ok ? "text-ui-sm text-foreground-subtle" : "text-ui-sm text-destructive"}
          data-testid="coreml-artifact-result"
        >
          {result.ok
            ? `Registered ${result.name}: parity ${result.parity?.status ?? "unknown"} (cosine ${format(result.parity?.minimumCosine)}), ${result.placement?.neuralEngineOperations ?? 0} of ${result.placement?.operations ?? 0} operations placed on the Neural Engine.`
            : `Not registered: ${result.reason ?? "the import failed."} The previous artifact stays registered.`}
        </p>
      ) : null}
    </div>
  );
}

function format(value: number | undefined): string {
  return value === undefined ? "not reported" : value.toFixed(4);
}
