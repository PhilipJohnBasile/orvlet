import { Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
  EXTENSION_ALLOWLIST_MAX_ENTRIES,
  extensionAllowlistEntrySchema,
  type ExtensionAllowlistEntry,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import type { ExtensionAllowlistState } from "@/hooks/useExtensionAllowlist.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

interface DraftEntry {
  key: number;
  id: string;
  command: string;
}

let nextDraftKey = 1;

function toDraft(entries: readonly ExtensionAllowlistEntry[]): DraftEntry[] {
  return entries.map((entry) => ({ key: nextDraftKey++, id: entry.id ?? "", command: entry.command ?? "" }));
}

function draftProblems(drafts: readonly DraftEntry[]): string | null {
  for (const [index, draft] of drafts.entries()) {
    const candidate = {
      ...(draft.id.trim() ? { id: draft.id.trim() } : {}),
      ...(draft.command.trim() ? { command: draft.command.trim() } : {}),
    };
    const parsed = extensionAllowlistEntrySchema.safeParse(candidate);
    if (!parsed.success) return `Entry ${index + 1}: ${parsed.error.issues[0]?.message ?? "invalid"}`;
  }
  return null;
}

/**
 * Settings → MCP → Extension allowlist (specs/extension-allowlist.md): when on, only extensions and
 * MCP servers matching an entry may be installed or started on this Mac. The Host writes the file.
 */
export function ExtensionAllowlistCard({ allowlist }: { allowlist: ExtensionAllowlistState }) {
  const { view, unavailable, error, save } = allowlist;
  const [enabled, setEnabled] = useState(false);
  const [drafts, setDrafts] = useState<DraftEntry[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!view) return;
    setEnabled(view.allowlist.enabled);
    setDrafts(toDraft(view.allowlist.entries));
  }, [view]);

  if (unavailable || !view) return null;
  const problem = draftProblems(drafts);

  const persist = async (nextEnabled: boolean) => {
    if (problem) return;
    setBusy(true);
    try {
      await save({
        enabled: nextEnabled,
        entries: drafts.map((draft) => ({
          ...(draft.id.trim() ? { id: draft.id.trim() } : {}),
          ...(draft.command.trim() ? { command: draft.command.trim() } : {}),
        })),
      });
      toast("Extension allowlist saved.");
    } catch (cause) {
      logger.warn("[extension-allowlist] save failed", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
      toast("The extension allowlist could not be saved.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-w-0 space-y-3" data-testid="settings-extension-allowlist">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">Extension allowlist</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          When this is on, only extensions and MCP servers that match an entry can be installed or
          started on this Mac. It applies to links, bundles, servers you add here, plugin servers and
          extension files. Patterns match the whole value; * matches anything and ? one character.
          Examples: id <span className="font-mono">mcp:github</span>, id{" "}
          <span className="font-mono">extension:user:*</span>, command{" "}
          <span className="font-mono">npx -y @modelcontextprotocol/*</span>.
        </p>
      </div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          {view.error ? (
            <p className="text-ui-sm text-destructive" data-testid="settings-extension-allowlist-error">
              {view.error} Every extension and MCP server is blocked until you save a valid allowlist.
            </p>
          ) : null}
          {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
          <label className="flex items-center justify-between gap-3">
            <span className="text-ui-base text-foreground">Only allow listed extensions and MCP servers</span>
            <Switch
              aria-label="Only allow listed extensions and MCP servers"
              checked={enabled}
              disabled={busy || Boolean(problem)}
              data-testid="settings-extension-allowlist-enabled"
              onCheckedChange={(next) => {
                setEnabled(next);
                void persist(next);
              }}
            />
          </label>
          <div className="space-y-2">
            {drafts.map((draft, index) => (
              <div key={draft.key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] items-center gap-2">
                <Input
                  aria-label={`Entry ${index + 1} id pattern`}
                  placeholder="id, such as mcp:github"
                  value={draft.id}
                  disabled={busy}
                  className="font-mono"
                  onChange={(event) =>
                    setDrafts((current) =>
                      current.map((item) => (item.key === draft.key ? { ...item, id: event.target.value } : item)),
                    )
                  }
                />
                <Input
                  aria-label={`Entry ${index + 1} command pattern`}
                  placeholder="command or URL, such as npx *"
                  value={draft.command}
                  disabled={busy}
                  className="font-mono"
                  onChange={(event) =>
                    setDrafts((current) =>
                      current.map((item) => (item.key === draft.key ? { ...item, command: event.target.value } : item)),
                    )
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove entry ${index + 1}`}
                  disabled={busy}
                  onClick={() => setDrafts((current) => current.filter((item) => item.key !== draft.key))}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              </div>
            ))}
          </div>
          {problem ? <p className="text-ui-sm text-destructive">{problem}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || drafts.length >= EXTENSION_ALLOWLIST_MAX_ENTRIES}
              onClick={() => setDrafts((current) => [...current, { key: nextDraftKey++, id: "", command: "" }])}
            >
              <Plus className="size-4" aria-hidden="true" />
              Add entry
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || Boolean(problem)}
              data-testid="settings-extension-allowlist-save"
              onClick={() => void persist(enabled)}
            >
              Save allowlist
            </Button>
          </div>
          <p className="text-ui-sm text-foreground-subtle">
            Stored in <span className="font-mono">{view.filePath}</span>. Changes apply to tasks started afterwards.
          </p>
        </div>
      </SettingsGroupCard>
    </div>
  );
}
