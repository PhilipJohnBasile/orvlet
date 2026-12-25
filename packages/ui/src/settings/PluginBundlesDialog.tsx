/**
 * Plugin bundles… (specs/plugin-bundles.md): export user plugins to a signed `.orvletplugin` file the
 * user saves, and import such a file after its signature is verified and its contents reviewed.
 */
import { useCallback, useEffect, useState } from "react";
import type { IPlatformService, PluginSyncCandidate } from "@orvlet/shared";
import type { IPluginBundleService, IPluginSyncService, PluginBundleInspection } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePluginContentReview } from "./usePluginContentReview.js";

const COMPONENT_LABELS: Record<string, string> = { skills: "skills", commands: "commands", hooks: "hooks", mcp: "MCP servers" };

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function PluginBundlesDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bundles: IPluginBundleService;
  pluginSync: Pick<IPluginSyncService, "listLocalUserPluginCandidates">;
  platform: Pick<IPlatformService, "selectFile"> & Partial<Pick<IPlatformService, "saveFile" | "writeClipboardText">>;
  /** Called after an install so the plugin list refreshes. */
  onInstalled?: () => void;
}) {
  const { open, onOpenChange, bundles, pluginSync, platform } = props;
  const confirm = useConfirmDialog();
  const contentReview = usePluginContentReview("plugin-bundle-import", {
    title: "Review signed plugin bundle content",
    actionLabel: "Accept content review",
  });
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<PluginSyncCandidate[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<PluginBundleInspection | null>(null);
  const [acceptedReviewId, setAcceptedReviewId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const discardPending = async (inspection: PluginBundleInspection | null) => {
    if (!inspection) return;
    await bundles.discardBundleReview({ inspectionId: inspection.inspectionId });
  };

  const closeDialog = () => {
    if (busy) return;
    const current = pending;
    contentReview.cancel();
    setPending(null);
    setAcceptedReviewId(null);
    void discardPending(current);
    onOpenChange(false);
  };

  const refresh = useCallback(async () => {
    const [key, list] = await Promise.all([bundles.getSigningKey(), pluginSync.listLocalUserPluginCandidates()]);
    setFingerprint(key?.fingerprint ?? null);
    setCandidates(list.candidates);
  }, [bundles, pluginSync]);

  useEffect(() => {
    if (!open) return;
    setPending(null);
    setAcceptedReviewId(null);
    setSelected(new Set());
    void refresh().catch((reason: unknown) => toast(errorText(reason), { variant: "warning" }));
  }, [open, refresh]);

  const exportSelected = async () => {
    if (!platform.saveFile || selected.size === 0) return;
    setBusy(true);
    try {
      const result = await bundles.exportBundle({ pluginIds: [...selected] });
      setFingerprint(result.fingerprint);
      const name = result.pluginNames.length === 1 ? result.pluginNames[0]! : "plugins";
      const saved = await platform.saveFile({
        data: result.bundle.slice().buffer as ArrayBuffer,
        suggestedName: `${name}.orvletplugin`,
      });
      if (saved.success && saved.path) toast(`Saved ${saved.path}`);
      else if (saved.error) toast(saved.error, { variant: "warning" });
    } catch (reason) {
      toast(errorText(reason), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const chooseBundle = async () => {
    const filePath = await platform.selectFile();
    if (!filePath) return;
    try {
      const inspection = await bundles.inspectBundle({ filePath });
      await discardPending(pending);
      setPending(inspection);
      setAcceptedReviewId(null);
      const accepted = await contentReview.review(inspection.contentReview);
      if (accepted) {
        setAcceptedReviewId(inspection.inspectionId);
      } else {
        await bundles.discardBundleReview({ inspectionId: inspection.inspectionId });
        setPending((current) => current?.inspectionId === inspection.inspectionId ? null : current);
      }
    } catch (reason) {
      toast(errorText(reason), { variant: "warning" });
    }
  };

  const install = async () => {
    if (!pending || acceptedReviewId !== pending.inspectionId) return;
    setBusy(true);
    try {
      // The Host installs the exact bytes that were reviewed, not whatever the file holds now.
      const result = await bundles.importBundle({
        inspectionId: pending.inspectionId,
        contentReviewDigest: pending.contentReviewDigest,
      });
      const synced = result.results.filter((item) => item.status === "synced").length;
      const skipped = result.results.length - synced;
      toast(`Installed ${synced} ${synced === 1 ? "plugin" : "plugins"}${skipped ? `, ${skipped} already installed` : ""}`);
      setPending(null);
      setAcceptedReviewId(null);
      props.onInstalled?.();
      await refresh();
    } catch (reason) {
      toast(errorText(reason), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const newKey = async () => {
    const approved = await confirm({
      title: "Create a new signing key?",
      description: "Bundles you export from now on show the new fingerprint. Bundles you exported before keep verifying with their own key.",
      confirmLabel: "Create key",
    });
    if (!approved) return;
    try {
      setFingerprint((await bundles.createSigningKey()).fingerprint);
    } catch (reason) {
      toast(errorText(reason), { variant: "warning" });
    }
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : closeDialog())}>
      <DialogContent data-testid="plugin-bundles-dialog" className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Plugin bundles</DialogTitle>
          <DialogDescription>
            Share your plugins as a signed file. Nothing is uploaded; you pass the file on yourself.
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-4 overflow-auto">
          <section aria-label="Signing key" className="flex flex-wrap items-center gap-2 text-ui-sm">
            <span className="text-foreground-subtle">Your signing key:</span>
            <code className="font-mono text-ui-xs" data-testid="plugin-bundle-fingerprint">
              {fingerprint ?? "created on first export"}
            </code>
            {fingerprint && platform.writeClipboardText ? (
              <Button size="xs" variant="ghost" onClick={() => void platform.writeClipboardText?.(fingerprint)}>
                Copy fingerprint
              </Button>
            ) : null}
            {fingerprint ? (
              <Button size="xs" variant="ghost" onClick={() => void newKey()}>
                Create new key…
              </Button>
            ) : null}
          </section>
          <section aria-label="Export" className="flex flex-col gap-1">
            <h3 className="text-ui-sm font-medium">Export</h3>
            {candidates.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">No user plugins to export. Built-in plugins are not exportable.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {candidates.map((candidate) => (
                  <li key={candidate.id}>
                    <label className="flex items-center gap-2 text-ui-sm">
                      <Checkbox
                        checked={selected.has(candidate.id)}
                        onCheckedChange={(value) =>
                          setSelected((current) => {
                            const next = new Set(current);
                            if (value === true) next.add(candidate.id);
                            else next.delete(candidate.id);
                            return next;
                          })
                        }
                      />
                      {candidate.name}
                      {candidate.version ? <span className="text-foreground-subtlest">{candidate.version}</span> : null}
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <div>
              <Button
                size="xs"
                variant="outline"
                data-testid="plugin-bundle-export"
                disabled={busy || selected.size === 0 || !platform.saveFile}
                onClick={() => void exportSelected()}
              >
                Export bundle…
              </Button>
            </div>
          </section>
          <section aria-label="Import" className="flex flex-col gap-2">
            <h3 className="text-ui-sm font-medium">Import</h3>
            <div>
              <Button size="xs" variant="outline" data-testid="plugin-bundle-choose" disabled={busy} onClick={() => void chooseBundle()}>
                Choose bundle…
              </Button>
            </div>
            {pending ? (
              <div className="flex flex-col gap-1 rounded-md border border-border p-2 text-ui-sm" data-testid="plugin-bundle-inspection">
                <p>
                  Signed by <code className="font-mono text-ui-xs">{pending.fingerprint}</code>{" "}
                  {pending.known ? "(a key you accepted before)" : "(a key you have not accepted before)"} on{" "}
                  {new Date(pending.signedAt).toLocaleString()}.
                </p>
                <ul className="list-disc pl-5">
                  {pending.plugins.map((plugin) => (
                    <li key={plugin.pluginId}>
                      {plugin.name}
                      {plugin.version ? ` ${plugin.version}` : ""}
                      {plugin.componentTypes.length
                        ? `: ${plugin.componentTypes.map((type) => COMPONENT_LABELS[type] ?? type).join(", ")}`
                        : ""}
                    </li>
                  ))}
                </ul>
                <p className="text-ui-xs text-foreground-subtle">
                  A valid signature means the file is unchanged since the holder of that key exported it. The local
                  pattern scan is a review aid, not a safety verdict. Hooks and MCP servers keep their approval rules.
                </p>
              </div>
            ) : null}
          </section>
        </div>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={closeDialog}>
            Close
          </Button>
          {pending ? (
            <Button data-testid="plugin-bundle-install" disabled={busy || acceptedReviewId !== pending.inspectionId || !pending.contentReview.complete} onClick={() => void install()}>
              Install
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {contentReview.dialog}
    </>
  );
}
