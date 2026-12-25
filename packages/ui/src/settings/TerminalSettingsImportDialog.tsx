/**
 * Import terminal settings from another terminal emulator (specs/terminal-settings-import.md, row
 * 2387). The Local Host reads the files; this dialog lists every source with what mapped and what
 * did not, then applies the merged result to Orvlet's terminal settings.
 */
import { useEffect, useState } from "react";
import type { TerminalSettingsImportReport } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";

const KEY_ACTION_LABEL: Record<string, string> = {
  newTab: "New tab",
  closeTab: "Close tab",
  nextTab: "Next tab",
  previousTab: "Previous tab",
};

export function TerminalSettingsImportDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const services = useBaseWorkspaceServices();
  const { update } = useSettings();
  const [report, setReport] = useState<TerminalSettingsImportReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setReport(null);
    services.terminalService
      .importSettings()
      .then((result) => {
        if (!cancelled) setReport(result);
      })
      .catch((failure: unknown) => {
        logger.warn("[terminal-import] could not read terminal settings", failure);
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, services.terminalService]);

  const mappedCount = report
    ? (report.settings.terminalFontFamily ? 1 : 0) +
      (report.settings.terminalFontSize ? 1 : 0) +
      (report.settings.terminalTheme ? Object.keys(report.settings.terminalTheme).length : 0) +
      Object.keys(report.settings.terminalKeybindings ?? {}).length
    : 0;

  const apply = async () => {
    if (!report || mappedCount === 0) return;
    setApplying(true);
    try {
      await update(report.settings);
      toast("Terminal settings imported. New terminals use them; reopen a terminal to see the change.");
      onOpenChange(false);
    } catch (failure) {
      toast(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setApplying(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] max-w-2xl overflow-y-auto" data-testid="terminal-settings-import">
        <DialogHeader>
          <DialogTitle>Import terminal settings</DialogTitle>
          <DialogDescription>
            Reads iTerm2, Terminal, Alacritty, Kitty, WezTerm and Warp configurations on this Mac and maps fonts,
            colours and tab keybindings into Orvlet's terminal. Nothing is overwritten until you choose Import.
          </DialogDescription>
        </DialogHeader>
        {loading ? <p className="text-ui-sm text-foreground-subtle">Reading terminal configurations…</p> : null}
        {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
        {report ? (
          <div className="flex flex-col gap-2" data-testid="terminal-import-sources">
            {report.sources.map((source) => (
              <div
                key={source.id}
                className="rounded-md border border-border px-2 py-1.5 text-ui-sm"
                data-testid="terminal-import-source"
                data-source={source.id}
                data-found={source.found ? "true" : "false"}
              >
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground">{source.label}</span>
                  <span className="text-ui-xs text-foreground-subtle">
                    {source.found ? (source.path ?? "read") : "not installed or no configuration"}
                  </span>
                </div>
                {source.error ? <p className="text-destructive">{source.error}</p> : null}
                {source.found ? (
                  <ul className="mt-0.5 list-inside list-disc text-ui-xs text-foreground-subtle">
                    <li>
                      Font: {source.fontFamily ?? "not found"}
                      {source.fontSize ? ` · ${source.fontSize} pt` : ""}
                    </li>
                    <li>
                      Colours: {source.colorsMapped.length} mapped
                      {source.colorsUnmapped.length > 0 ? `, ${source.colorsUnmapped.length} not used` : ""}
                    </li>
                    <li>
                      Keybindings: {source.keybindings.mapped.length} of {source.keybindings.total} mapped
                    </li>
                    {source.keybindings.mapped.map((mapping) => (
                      <li key={`${mapping.action}-${mapping.binding}`} data-testid="terminal-import-keybinding">
                        {KEY_ACTION_LABEL[mapping.action] ?? mapping.action}: <kbd>{mapping.binding}</kbd> (from{" "}
                        {mapping.sourceAction})
                      </li>
                    ))}
                    {source.keybindings.unmapped.slice(0, 6).map((mapping) => (
                      <li key={`${mapping.binding}-${mapping.sourceAction}`} data-testid="terminal-import-unmapped">
                        Not mapped: <kbd>{mapping.binding}</kbd> → {mapping.sourceAction} — {mapping.reason}
                      </li>
                    ))}
                    {source.keybindings.unmapped.length > 6 ? (
                      <li>…and {source.keybindings.unmapped.length - 6} more not mapped.</li>
                    ) : null}
                    {source.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ))}
            <p className="text-ui-sm text-foreground-subtle" data-testid="terminal-import-summary">
              {report.settings.terminalFontFamily
                ? `Font: ${report.settings.terminalFontFamily}. `
                : ""}
              {report.settings.terminalFontSize ? `Size: ${report.settings.terminalFontSize} pt. ` : ""}
              {report.settings.terminalTheme
                ? `Colours: ${Object.keys(report.settings.terminalTheme).length} fields. `
                : ""}
              {report.settings.terminalKeybindings
                ? `Bindings: ${Object.keys(report.settings.terminalKeybindings).length}.`
                : ""}
              {mappedCount === 0 ? " Nothing can be imported." : ""}
            </p>
            {report.notes.map((note) => (
              <p key={note} className="text-ui-xs text-foreground-subtle">
                {note}
              </p>
            ))}
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            data-testid="terminal-import-apply"
            disabled={!report || mappedCount === 0 || applying}
            onClick={() => void apply()}
          >
            {applying ? "Importing…" : "Import settings"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
