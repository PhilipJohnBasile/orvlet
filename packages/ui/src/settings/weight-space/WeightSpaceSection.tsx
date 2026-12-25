// Settings → Models → Weight space (ledger row 3016). A first-class three-mode workspace over one
// local weight file: READ inspects and traces, FIX repairs a described failure, IMPROVE runs a
// bounded Python kernel. Every applied edit writes a signed local receipt; nothing downloads.
import { useState } from "react";
import { FileSearch, FolderOpenIcon } from "lucide-react";
import type { WeightFileView, WeightSpaceResponse } from "@orvlet/shared/weight-space";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { Input } from "@/components/ui/input.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { WeightSpaceFix } from "./WeightSpaceFix.js";
import { WeightSpaceImprove } from "./WeightSpaceImprove.js";
import { WeightSpaceQuantize } from "./WeightSpaceQuantize.js";
import { WeightSpaceRead } from "./WeightSpaceRead.js";
import type { WeightSpaceCall } from "./weightSpaceUi.js";
import { formatBytes, formatCount } from "./weightSpaceUi.js";

const MODE_COPY = {
  read: "Load local weights, inspect the tensor rows and write what they appear to encode. No run.",
  fix: "Describe a failure, propose tensor/column edits, apply them once and compare base with edited.",
  improve: "Edit weights from a Python kernel with a visible forward-pass budget and an edit receipt.",
  quantize: "Search per-tensor mixed-precision and rebalancing recipes using local forward-pass logits when the engine and model assets are available. The signed receipt identifies the evaluator and records the bounded search.",
} as const;

export function WeightSpaceSection({
  workspacePath,
  workspaceIdentity,
  isRemoteWorkspace = false,
}: {
  workspacePath?: string;
  workspaceIdentity?: string;
  isRemoteWorkspace?: boolean;
}) {
  const remoteProject = Boolean(isRemoteWorkspace || workspaceIdentity?.trim().startsWith("remote:"));
  const effectiveWorkspacePath = remoteProject ? undefined : workspacePath;
  const effectiveWorkspaceIdentity =
    workspaceIdentity ?? (remoteProject && workspacePath ? `remote:${workspacePath}` : undefined);
  const platform = useOptionalPlatform();
  const [path, setPath] = useState("");
  const [inspection, setInspection] = useState<WeightFileView | null>(null);
  const [mode, setMode] = useState<keyof typeof MODE_COPY>("read");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const call: WeightSpaceCall = async (request) => {
    if (!platform?.weightSpace) throw new Error("Weight space runs in the Orvlet desktop app on this Mac.");
    const result: WeightSpaceResponse = await platform.weightSpace(request);
    if (!result.ok) throw new Error(result.error ?? "The weight-space request failed.");
    return result;
  };
  const browseFile = () => {
    void platform?.selectFile?.().then((chosen) => {
      if (chosen) {
        setPath(chosen);
        setInspection(null);
      }
    }, () => undefined);
  };
  const load = async () => {
    setBusy(true);
    setError(null);
    setInspection(null);
    try {
      const result = await call({ op: "inspect", path: path.trim() });
      if (!result.inspection) throw new Error(result.error ?? "The file could not be read.");
      setInspection(result.inspection);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-6 pb-10" data-testid="weight-space-section">
      <header className="-mt-4 max-w-[70ch]">
        <p className="text-ui-sm leading-5 text-foreground-subtle">
          Inspect a local network&apos;s weights, repair a described failure with a targeted edit, or
          improve a model from a bounded forward-pass notebook—no training loop, gradients, or
          downloads required. Based on Weight-Space Programming (Takehi, Teoh, Zhang &amp; Khattab,
          2026).
        </p>
      </header>

      <div className="space-y-2 border-y border-border py-3.5">
        <label htmlFor="weight-space-file" className="block text-ui-base font-medium text-foreground">Local weight file</label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="weight-space-file"
            data-testid="weight-space-file"
            className="h-8 min-w-0 flex-1 font-mono placeholder:text-foreground-subtlest"
            placeholder="/path/to/model.safetensors or policy.npz"
            value={path}
            onChange={(event) => { setPath(event.target.value); setInspection(null); }}
            onKeyDown={(event) => { if (event.key === "Enter") void load(); }}
          />
          {platform?.selectFile ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8"
              disabled={busy}
              data-testid="weight-space-browse"
              onClick={browseFile}
            >
              <FolderOpenIcon className="size-3.5" aria-hidden="true" />
              Browse…
            </Button>
          ) : null}
          <Button
            type="button"
            variant="default"
            size="sm"
            className="h-8"
            disabled={!path.trim() || busy}
            data-testid="weight-space-load"
            onClick={() => void load()}
          >
            {busy ? "Reading…" : "Load weights"}
          </Button>
        </div>
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Reads <code className="whitespace-nowrap font-mono text-ui-sm">.safetensors</code> and <code className="whitespace-nowrap font-mono text-ui-sm">.npz</code> in place; an edit writes a new copy under <code className="whitespace-nowrap font-mono text-ui-sm">.orvlet/weight-space</code>. A 110M-parameter Llama loads in a few seconds.
        </p>
        {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="weight-space-error">{error}</p> : null}
      </div>

      {inspection ? (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border pb-3" data-testid="weight-space-file-summary">
            <span className="font-mono text-ui-sm font-medium text-foreground">{inspection.fileName}</span>
            <span className="text-ui-sm tabular-nums text-foreground-subtle">{inspection.format} · {formatBytes(inspection.bytes)} · {formatCount(inspection.tensorCount)} {inspection.tensorCount === 1 ? "tensor" : "tensors"} · {formatCount(inspection.parameterCount)} {inspection.parameterCount === 1 ? "parameter" : "parameters"}</span>
            <span className="text-ui-sm tabular-nums text-foreground-subtle">{inspection.dtypes.map((row) => `${row.dtype} ${formatCount(row.elements)}`).join(" · ")}</span>
            <span className="text-ui-sm text-foreground-subtle">{inspection.model.architecture ?? "unknown architecture"}{inspection.model.hiddenSize ? ` · ${inspection.model.hiddenSize} wide · ${inspection.model.layers ?? "?"} layers` : ""}</span>
            <span className="ml-auto font-mono text-ui-xs text-foreground-subtlest" title={inspection.sha256}>sha256 {inspection.sha256.slice(0, 16)}…</span>
          </div>
          <Tabs value={mode} onValueChange={(value) => setMode(value as keyof typeof MODE_COPY)} className="gap-3">
            <TabsList
              aria-label="Weight-space mode"
              className="h-8 w-fit max-w-full flex-wrap justify-start gap-0.5 rounded-lg bg-surface p-0.5 [&_[role=tab]]:h-7 [&_[role=tab]]:flex-none [&_[role=tab]]:px-3"
            >
              <TabsTrigger value="read" data-testid="weight-space-mode-read">Read</TabsTrigger>
              <TabsTrigger value="fix" data-testid="weight-space-mode-fix">Fix</TabsTrigger>
              <TabsTrigger value="improve" data-testid="weight-space-mode-improve">Improve</TabsTrigger>
              <TabsTrigger value="quantize" data-testid="weight-space-mode-quantize">Quantize (WSP-KLD)</TabsTrigger>
            </TabsList>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="weight-space-mode-copy">{MODE_COPY[mode]}</p>
            <TabsContent value="read">
              <WeightSpaceRead
                inspection={inspection}
                path={inspection.path}
                workspacePath={effectiveWorkspacePath}
                workspaceIdentity={effectiveWorkspaceIdentity}
                isRemoteWorkspace={remoteProject}
                call={call}
              />
            </TabsContent>
            <TabsContent value="fix">
              <WeightSpaceFix
                inspection={inspection}
                path={inspection.path}
                workspacePath={effectiveWorkspacePath}
                workspaceIdentity={effectiveWorkspaceIdentity}
                isRemoteWorkspace={remoteProject}
                call={call}
              />
            </TabsContent>
            <TabsContent value="improve">
              <WeightSpaceImprove
                inspection={inspection}
                path={inspection.path}
                workspacePath={effectiveWorkspacePath}
                workspaceIdentity={effectiveWorkspaceIdentity}
                isRemoteWorkspace={remoteProject}
                call={call}
              />
            </TabsContent>
            <TabsContent value="quantize">
              <WeightSpaceQuantize
                inspection={inspection}
                path={inspection.path}
                workspacePath={effectiveWorkspacePath}
                workspaceIdentity={effectiveWorkspaceIdentity}
                isRemoteWorkspace={remoteProject}
                call={call}
              />
            </TabsContent>
          </Tabs>
          <p className="max-w-[70ch] border-t border-border pt-3 text-ui-sm leading-5 text-foreground-subtle" data-testid="weight-space-storage-note">
            {remoteProject ? (
              "The active workspace is remote, so local project writes (Save trace, Apply, Quantize) are disabled. Local checkpoint inspection stays available independently."
            ) : (
              <>
                Edits, traces and receipts live in{" "}
                <code className="break-all font-mono text-ui-sm text-foreground">
                  {effectiveWorkspacePath ? `${effectiveWorkspacePath}/.orvlet/weight-space/` : ".orvlet/weight-space/"}
                </code>
                . The receipt carries the source hash, the exact edit ranges, the changed fraction and an Ed25519 signature from a key generated in that project.
              </>
            )}
          </p>
        </>
      ) : (
        <div data-testid="weight-space-empty">
          <Empty
            icon={<FileSearch aria-hidden="true" />}
            title="No weights loaded"
            description={(
              <>
                Choose a local <code className="whitespace-nowrap font-mono text-ui-sm">.safetensors</code> or{" "}
                <code className="whitespace-nowrap font-mono text-ui-sm">.npz</code> file above to inspect tensors, repair failures, or run a bounded improvement notebook.
              </>
            )}
          />
        </div>
      )}
    </div>
  );
}
