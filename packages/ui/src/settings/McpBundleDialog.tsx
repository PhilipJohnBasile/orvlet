import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, PackageOpen } from "lucide-react";
import type { McpBundleInspection, McpBundleInstalledSummary } from "@orvlet/shared";
import type { IMcpBundleService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import {
  buildMcpBundleInstallPayload,
  describeMcpBundleSignature,
  initialMcpBundleFormState,
  type McpBundleFormState,
} from "@/lib/mcpBundlePresentation.js";
import { logger } from "@/logger.js";
import { McpBundleReview } from "@/settings/McpBundleReview.js";

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // RPC errors can carry a transport prefix; the Host's English message follows it.
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}

/**
 * Install, update and uninstall MCP bundles (.mcpb/.dxt, specs/mcp-bundles.md). Choosing, dropping
 * or pasting a bundle only reviews it; nothing is installed until the user presses Install.
 */
export function McpBundleDialog({
  open,
  onOpenChange,
  service,
  initialFilePath,
  onChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  service: IMcpBundleService;
  initialFilePath?: string | null;
  onChanged?: () => void;
}) {
  const platform = useOptionalPlatform();
  const confirm = useConfirmDialog();
  const [installed, setInstalled] = useState<McpBundleInstalledSummary[] | null>(null);
  const [inspection, setInspection] = useState<McpBundleInspection | null>(null);
  const [form, setForm] = useState<McpBundleFormState>({ values: {}, secrets: {} });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const requestRef = useRef(0);

  const refreshInstalled = useCallback(async () => {
    try {
      setInstalled((await service.listMcpBundles()).bundles);
    } catch (listError) {
      logger.warn("[mcp-bundles] list failed", listError);
      setInstalled([]);
    }
  }, [service]);

  const inspect = useCallback(
    async (request: { filePath?: string; url?: string }) => {
      const requestId = ++requestRef.current;
      setBusy(request.url ? "Downloading and reading the bundle…" : "Reading the bundle…");
      setError(null);
      try {
        const result = await service.inspectMcpBundle(request);
        if (requestId !== requestRef.current) return;
        setInspection(result);
        setForm(initialMcpBundleFormState(result));
        setErrors({});
      } catch (inspectError) {
        if (requestId !== requestRef.current) return;
        setError(errorMessage(inspectError));
      } finally {
        if (requestId === requestRef.current) setBusy(null);
      }
    },
    [service],
  );

  useEffect(() => {
    if (!open) return;
    setInspection(null);
    setError(null);
    setUrl("");
    void refreshInstalled();
    if (initialFilePath) void inspect({ filePath: initialFilePath });
  }, [open, initialFilePath, inspect, refreshInstalled]);

  const chooseFile = async () => {
    const path = await platform?.selectFile();
    if (path) await inspect({ filePath: path });
  };

  const install = async () => {
    if (!inspection) return;
    const payload = buildMcpBundleInstallPayload(inspection, form);
    setErrors(payload.errors);
    if (Object.keys(payload.errors).length > 0) return;
    setBusy(inspection.existing ? "Updating…" : "Installing…");
    setError(null);
    try {
      const result = await service.installMcpBundle({
        inspectionId: inspection.inspectionId,
        values: payload.values,
        secrets: payload.secrets,
      });
      toast(
        result.updatedFrom
          ? `Updated ${result.bundle.name} to ${result.bundle.version}.`
          : `Installed ${result.bundle.name}. Its tools are available in new and reopened conversations.`,
      );
      onChanged?.();
      setInspection(null);
      await refreshInstalled();
    } catch (installError) {
      setError(errorMessage(installError));
    } finally {
      setBusy(null);
    }
  };

  const uninstall = async (bundle: McpBundleInstalledSummary) => {
    const confirmed = await confirm({
      title: `Uninstall ${bundle.displayName ?? bundle.name}?`,
      description:
        "This removes the MCP server, its stored secrets and its files from this computer. Other servers and your data are not affected.",
      confirmLabel: "Uninstall",
      cancelLabel: "Cancel",
    });
    if (!confirmed) return;
    setBusy("Uninstalling…");
    try {
      await service.uninstallMcpBundle({ bundleId: bundle.bundleId });
      toast(`Uninstalled ${bundle.name}.`);
      onChanged?.();
      await refreshInstalled();
    } catch (uninstallError) {
      setError(errorMessage(uninstallError));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(680px,calc(100vw-2rem))] max-w-none" data-testid="mcp-bundle-dialog">
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {inspection ? "Review MCP bundle" : "MCP bundles"}
        </DialogTitle>
        <div className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
          {inspection ? (
            <McpBundleReview inspection={inspection} form={form} errors={errors} onChange={setForm} />
          ) : (
            <>
              <p className="text-ui-sm text-foreground-subtle">
                An MCP bundle (.mcpb or .dxt) packages a local MCP server. You review what it contains and its
                settings before anything is installed. Orvlet does not review third-party bundles.
              </p>
              <div
                className={`flex flex-col items-center gap-3 rounded-lg border border-dashed p-6 text-center ${
                  dragging ? "border-brand bg-accent" : "border-border"
                }`}
                data-testid="mcp-bundle-drop-zone"
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  const file = event.dataTransfer.files[0];
                  const path = file ? platform?.getPathForFile?.(file) : null;
                  if (path) void inspect({ filePath: path });
                  else setError("Drop a .mcpb or .dxt file from this computer.");
                }}
              >
                <PackageOpen className="size-6 text-foreground-subtle" aria-hidden="true" />
                <p className="text-ui-base text-foreground">Drop a .mcpb or .dxt file here</p>
                <Button type="button" size="lg" variant="outline" data-testid="mcp-bundle-choose-file" onClick={() => void chooseFile()}>
                  Choose file…
                </Button>
              </div>
              <form
                className="flex gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (url.trim()) void inspect({ url: url.trim() });
                }}
              >
                <Input
                  value={url}
                  placeholder="https://example.com/server.mcpb"
                  aria-label="Bundle URL"
                  data-testid="mcp-bundle-url"
                  onChange={(event) => setUrl(event.target.value)}
                />
                <Button type="submit" size="lg" variant="outline" disabled={!url.trim() || busy !== null}>
                  Review
                </Button>
              </form>
              <InstalledBundles bundles={installed} busy={busy !== null} onUpdate={() => void chooseFile()} onUninstall={uninstall} />
            </>
          )}
          {busy ? (
            <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {busy}
            </p>
          ) : null}
          {error ? (
            <p className="whitespace-pre-wrap text-ui-sm text-destructive" data-testid="mcp-bundle-error">
              {error}
            </p>
          ) : null}
        </div>
        <div className="flex justify-end gap-2">
          {inspection ? (
            <>
              <Button type="button" size="lg" variant="outline" onClick={() => setInspection(null)} disabled={busy !== null}>
                Back
              </Button>
              <Button
                type="button"
                size="lg"
                data-testid="mcp-bundle-install"
                disabled={!inspection.installable || busy !== null}
                onClick={() => void install()}
              >
                {inspection.existing ? "Update" : "Install"}
              </Button>
            </>
          ) : (
            <Button type="button" size="lg" variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function InstalledBundles({
  bundles,
  busy,
  onUpdate,
  onUninstall,
}: {
  bundles: McpBundleInstalledSummary[] | null;
  busy: boolean;
  onUpdate: () => void;
  onUninstall: (bundle: McpBundleInstalledSummary) => void;
}) {
  if (!bundles || bundles.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="mcp-bundle-installed">
      <p className="text-ui-base font-medium text-foreground">Installed bundles</p>
      {bundles.map((bundle) => (
        <div key={bundle.bundleId} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-ui-base text-foreground">
              {bundle.displayName ?? bundle.name} <span className="text-foreground-subtle">{bundle.version}</span>
            </p>
            <p className="truncate text-ui-xs text-foreground-subtle">
              Server “{bundle.serverName}” · {describeMcpBundleSignature(bundle.signature).label}
              {bundle.registered ? "" : " · The MCP server entry was removed"}
            </p>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onUpdate}>
            Update…
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            data-testid={`mcp-bundle-uninstall-${bundle.bundleId}`}
            onClick={() => onUninstall(bundle)}
          >
            Uninstall
          </Button>
        </div>
      ))}
    </div>
  );
}
