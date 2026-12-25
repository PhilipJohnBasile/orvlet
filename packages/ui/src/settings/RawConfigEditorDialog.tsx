import { useEffect, useState } from "react";
import { CodeXml, FileCheck, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import type { AppSettings } from "@orvlet/shared";
import { buildRawConfigPatch } from "@/settings/rawConfigPatch.js";

export function RawConfigEditorDialog({
  triggerButton,
}: {
  triggerButton?: React.ReactNode;
}) {
  const { settingService } = useServices();
  const { settings, update, refresh } = useSettings();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [managedKeys, setManagedKeys] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  // The settings the draft was seeded from: the save compares with these, not with live settings.
  const [base, setBase] = useState<AppSettings | null>(null);

  // The draft is seeded once per opening; a settings refresh while the dialog is open must not
  // replace what the user is typing.
  useEffect(() => {
    if (!open) return;
    setError(null);
    setLoaded(false);
    let cancelled = false;
    // Reload from the settings file on every opening, so the draft starts from what is stored now.
    void Promise.all([
      refresh(),
      settingService.getManagedSettings().then(
        (managed) => Object.keys(managed ?? {}),
        () => [] as string[],
      ),
    ]).then(([, keys]) => {
      if (cancelled) return;
      setManagedKeys(keys);
      setLoaded(true);
    }, () => {
      if (!cancelled) setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [open, settingService, refresh]);

  useEffect(() => {
    if (open && loaded && settings && base === null) {
      setBase(settings);
      setDraft(JSON.stringify(settings, null, 2));
    }
  }, [open, loaded, settings, base]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setLoaded(false);
      setDraft("");
      setBase(null);
    }
    setOpen(next);
  };

  const handleFormat = () => {
    try {
      const parsed = JSON.parse(draft);
      setDraft(JSON.stringify(parsed, null, 2));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSave = async () => {
    if (!base || !loaded) return;
    // Compared with what is stored now, not with this window's copy, which may lag behind.
    let live: AppSettings;
    try {
      live = await settingService.get();
    } catch (err) {
      setError(`Couldn't read the current settings: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const result = buildRawConfigPatch(base, draft, managedKeys, live);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    if (result.changedKeys.length === 0) {
      handleOpenChange(false);
      return;
    }
    setSaving(true);
    try {
      await update(result.patch);
      toast("Settings saved.");
      handleOpenChange(false);
    } catch (err) {
      setError(`Couldn't save: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {triggerButton ?? (
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="gap-2"
            data-testid="settings-raw-config-edit-button"
          >
            <CodeXml className="size-4" />
            <span>Edit configuration JSON</span>
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-w-3xl sm:max-w-3xl" data-testid="settings-raw-config-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-ui-lg">
            <CodeXml className="size-5" />
            <span>Edit settings as JSON</span>
          </DialogTitle>
          <DialogDescription className="text-ui-base text-foreground-subtle">
            The values of every Settings page, stored in ~/.orvlet/v2/setting.json. Only changed values are saved, after they are checked.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 py-2">
          {error ? (
            <div
              className="rounded-md border border-border bg-card px-3 py-2 font-mono text-ui-sm text-foreground"
              role="alert"
              data-testid="settings-raw-config-error"
            >
                            {error}
            </div>
          ) : null}

          <div className="relative">
            <textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (error) setError(null);
              }}
              aria-label="Raw configuration JSON"
              data-testid="settings-raw-config-textarea"
              spellCheck={false}
              rows={18}
              className="w-full resize-y rounded-lg border border-border bg-input p-3 font-mono text-ui-sm text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </div>
        </div>

        <DialogFooter className="flex items-center justify-between gap-2 border-t border-border pt-3 sm:justify-between">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleFormat}
              className="gap-1.5"
              aria-label="Format JSON"
            >
              <RefreshCw className="size-3.5" />
              <span>Format JSON</span>
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => handleOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void handleSave()}
              className="gap-1.5"
              data-testid="settings-raw-config-save-button"
            >
              <FileCheck className="size-3.5" />
              <span>{saving ? "Saving…" : "Save changes"}</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
