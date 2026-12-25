import { useEffect, useState } from "react";
import { FileUp, Loader2, Trash2 } from "lucide-react";
import {
  formatMcpPresetOrigin,
  type McpPreset,
  type McpPresetCandidate,
  type McpPresetDeclaredSource,
  type McpPresetFileInspection,
  type McpPresetServer,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useMcpPresets, type McpPresetService } from "@/hooks/useMcpPresets.js";

function serverSummary(server: McpPresetServer): string {
  if (server.type === "stdio") return `stdio · ${[server.command, ...(server.args ?? [])].join(" ")}`;
  return `${server.type} · ${server.url ?? ""}`;
}

function DeclaredSource({ source }: { source?: McpPresetDeclaredSource }) {
  if (!source) return null;
  return (
    <div className="text-ui-sm text-foreground-subtle" data-testid="mcp-preset-declared-source">
      Declared by the file, not verified: {[source.name, source.url].filter(Boolean).join(" · ")}
    </div>
  );
}

function SecretInputs({ inputs }: { inputs: string[] }) {
  if (inputs.length === 0) return null;
  return (
    <div className="text-ui-sm text-foreground">
      Left out because they look secret (enter them when you use the preset): {inputs.join(", ")}
    </div>
  );
}

function CandidateRow({
  candidate,
  checked,
  onCheckedChange,
}: {
  candidate: McpPresetCandidate;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = `mcp-preset-candidate-${candidate.key}`;
  return (
    <div className="flex gap-3 rounded-lg px-2 py-2 hover:bg-hover" data-testid="mcp-preset-candidate" data-preset-key={candidate.key}>
      <Checkbox id={id} checked={checked} onCheckedChange={(value) => onCheckedChange(value === true)} className="mt-0.5" />
      <label htmlFor={id} className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-ui-base font-medium text-foreground">{candidate.title ?? candidate.name}</span>
          {candidate.title ? <span className="text-ui-sm text-foreground-subtle">{candidate.name}</span> : null}
        </div>
        <div className="truncate text-ui-sm text-foreground-subtle">{serverSummary(candidate.server)}</div>
        {candidate.description ? <div className="text-ui-sm text-foreground-subtle">{candidate.description}</div> : null}
        {candidate.savedPresetId ? (
          <div className="text-ui-sm text-foreground-subtle">Already saved from this file; saving replaces it.</div>
        ) : null}
        <SecretInputs inputs={candidate.secretInputs} />
        {candidate.warnings.map((warning) => (
          <div key={warning} className="text-ui-sm text-foreground-subtle">
            {warning}
          </div>
        ))}
      </label>
    </div>
  );
}

function PresetReview({
  inspection,
  selected,
  onSelectedChange,
}: {
  inspection: McpPresetFileInspection;
  selected: Set<string>;
  onSelectedChange: (next: Set<string>) => void;
}) {
  return (
    <div className="space-y-3" data-testid="mcp-preset-review">
      <div className="space-y-0.5">
        <div className="text-ui-base text-foreground">
          {inspection.fileName} · SHA-256 {inspection.sha256.slice(0, 12)} ·{" "}
          {inspection.format === "orvlet" ? "Orvlet preset file" : "mcpServers file"}
        </div>
        <DeclaredSource source={inspection.declaredSource} />
        <p className="text-ui-sm text-foreground-subtle">
          Select the entries to save. Saved presets keep this file name and fingerprint as their origin. Nothing is
          added to your MCP servers or connected.
        </p>
      </div>
      {inspection.candidates.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle">This file has no entries that can be saved.</p>
      ) : null}
      <div className="space-y-1">
        {inspection.candidates.map((candidate) => (
          <CandidateRow
            key={candidate.key}
            candidate={candidate}
            checked={selected.has(candidate.key)}
            onCheckedChange={(checked) => {
              const next = new Set(selected);
              if (checked) next.add(candidate.key);
              else next.delete(candidate.key);
              onSelectedChange(next);
            }}
          />
        ))}
      </div>
      {inspection.rejected.length > 0 ? (
        <div className="space-y-1" data-testid="mcp-preset-rejected">
          <div className="text-ui-sm font-medium text-foreground">Not importable</div>
          {inspection.rejected.map((entry) => (
            <div key={entry.key} className="text-ui-sm text-foreground-subtle">
              {entry.key}: {entry.reason}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SavedPresetRow({
  preset,
  disabled,
  onUse,
  onDelete,
}: {
  preset: McpPreset;
  disabled: boolean;
  onUse: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex items-start gap-3 rounded-lg px-2 py-2 hover:bg-hover" data-testid="mcp-preset-row" data-preset-id={preset.id}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-ui-base font-medium text-foreground">{preset.title ?? preset.name}</span>
          {preset.title ? <span className="text-ui-sm text-foreground-subtle">{preset.name}</span> : null}
        </div>
        <div className="truncate text-ui-sm text-foreground-subtle">{serverSummary(preset.server)}</div>
        {preset.description ? <div className="text-ui-sm text-foreground-subtle">{preset.description}</div> : null}
        <div className="text-ui-sm text-foreground-subtle" data-testid="mcp-preset-origin">
          {formatMcpPresetOrigin(preset.origin)}
        </div>
        <DeclaredSource source={preset.origin.declaredSource} />
        <SecretInputs inputs={preset.secretInputs} />
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button type="button" size="sm" variant="outline" disabled={disabled} data-testid="mcp-preset-use" onClick={onUse}>
          Use
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled}
          aria-label={`Delete preset ${preset.title ?? preset.name}`}
          data-testid="mcp-preset-delete"
          onClick={onDelete}
        >
          <Trash2 className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

/**
 * Saved MCP connection presets of this Mac (specs/mcp-presets.md): import a file the user chooses,
 * review and save selected entries with their origin, and start a new server form from one.
 */
export function McpPresetsDialog({
  open,
  onOpenChange,
  service,
  onUse,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  service: McpPresetService | undefined;
  onUse: (preset: McpPreset) => void;
}) {
  const presets = useMcpPresets(service, open);
  const confirm = useConfirmDialog();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const { inspection, busy } = presets;

  useEffect(() => {
    setSelected(new Set());
  }, [inspection]);

  const remove = async (preset: McpPreset) => {
    const confirmed = await confirm({
      title: `Delete the preset ${preset.title ?? preset.name}?`,
      description: "Only the saved preset is removed. MCP servers you created from it are not affected.",
      confirmLabel: "Delete preset",
      cancelLabel: "Cancel",
    });
    if (confirmed && (await presets.removePreset(preset.id))) toast(`Deleted the preset ${preset.title ?? preset.name}.`);
  };

  const save = async () => {
    const count = await presets.saveSelected([...selected]);
    if (count > 0) toast(count === 1 ? "Saved 1 preset." : `Saved ${count} presets.`);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(680px,calc(100vw-2rem))] max-w-none" data-testid="mcp-presets-dialog">
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {inspection ? "Review preset file" : "MCP presets"}
        </DialogTitle>
        <div className="max-h-[65vh] space-y-4 overflow-y-auto pr-1">
          {inspection ? (
            <PresetReview inspection={inspection} selected={selected} onSelectedChange={setSelected} />
          ) : (
            <>
              <p className="text-ui-sm text-foreground-subtle">
                Presets are connection templates you import from a file. They are saved only on this Mac, Orvlet ships
                none, and nothing here uses the network. Saving a preset does not add or connect a server: Use opens
                the new server form for review. If a server from a preset asks for an OAuth sign-in, Orvlet asks you
                before it registers a client or starts the sign-in.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="lg"
                  variant="outline"
                  data-testid="mcp-preset-import"
                  disabled={!presets.canImport || busy !== null}
                  onClick={() => void presets.chooseAndInspectFile()}
                >
                  <FileUp data-icon="inline-start" aria-hidden="true" />
                  Import preset file…
                </Button>
                {!presets.available ? (
                  <span className="text-ui-sm text-foreground-subtle">Presets are not available in this window.</span>
                ) : null}
              </div>
              {presets.presets.length === 0 && !presets.loading ? (
                <p className="text-ui-base text-foreground-subtle" data-testid="mcp-presets-empty">
                  No saved presets.
                </p>
              ) : null}
              <div className="space-y-1">
                {presets.presets.map((preset) => (
                  <SavedPresetRow
                    key={preset.id}
                    preset={preset}
                    disabled={busy !== null}
                    onUse={() => onUse(preset)}
                    onDelete={() => void remove(preset)}
                  />
                ))}
              </div>
            </>
          )}
          {busy ? (
            <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              {busy}
            </p>
          ) : null}
          {presets.error ? (
            <p role="alert" className="whitespace-pre-wrap text-ui-sm text-destructive" data-testid="mcp-presets-error">
              {presets.error}
            </p>
          ) : null}
        </div>
        {inspection ? (
          <div className="flex justify-end gap-2">
            <Button type="button" size="lg" variant="outline" disabled={busy !== null} onClick={presets.discardInspection}>
              Cancel
            </Button>
            <Button
              type="button"
              size="lg"
              data-testid="mcp-preset-save-selected"
              disabled={selected.size === 0 || busy !== null}
              onClick={() => void save()}
            >
              Save selected ({selected.size})
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
