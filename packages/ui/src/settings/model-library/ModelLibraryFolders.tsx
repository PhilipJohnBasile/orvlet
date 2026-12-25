import { useId, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, FolderOpenIcon } from "lucide-react";
import {
  MODEL_LIBRARY_FOLDER_LIMIT,
  modelLibraryFolderSchema,
  modelLibraryFoldersSchema,
  type MissingLibraryFolderRegistration,
  type ModelLibraryFolder,
  type ModelLibraryFolderStatus,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

function buildLibraryFolderId(folderPath: string, existingIds: ReadonlySet<string>): string {
  const base = folderPath.replace(/[\\/]+$/u, "").split(/[\\/]/u).pop() ?? "";
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  const suffix = crypto.randomUUID().slice(0, 8);
  const candidate = slug ? `${slug}-${suffix}` : crypto.randomUUID();
  return existingIds.has(candidate) ? crypto.randomUUID() : candidate;
}

export function ModelLibraryFolders({
  folders,
  status,
  missingFolders = [],
  supported,
  scanning,
  onChoose,
  onSave,
  onReveal,
}: {
  folders: readonly ModelLibraryFolder[];
  status: readonly ModelLibraryFolderStatus[];
  missingFolders?: readonly MissingLibraryFolderRegistration[];
  supported: boolean;
  scanning: boolean;
  onChoose: () => Promise<string | undefined | null>;
  onSave: (folders: ModelLibraryFolder[]) => Promise<void>;
  onReveal: (path: string) => Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const restoreFormId = useId();
  const folderIdInputId = useId();
  const busy = saving || scanning;
  const canAdd = supported && !busy && folders.length < MODEL_LIBRARY_FOLDER_LIMIT;
  const save = async (next: ModelLibraryFolder[]) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(modelLibraryFoldersSchema.parse(next));
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setSaving(false);
    }
  };
  const add = async (explicitId?: string, restore = false) => {
    if (!canAdd) return;
    setSaving(true);
    setError(null);
    try {
      if (explicitId !== undefined) {
        if (!modelLibraryFolderSchema.shape.id.safeParse(explicitId).success) {
          throw new Error("Enter the original folder ID using lowercase letters, digits and hyphens.");
        }
        if (folders.some((folder) => folder.id === explicitId)) {
          throw new Error("That folder ID is already registered. Check its path in Library folders.");
        }
      }
      const path = await onChoose();
      if (!path) return;
      const id = explicitId ?? buildLibraryFolderId(path, new Set(folders.map((folder) => folder.id)));
      await onSave(modelLibraryFoldersSchema.parse([...folders, { id, path }]));
      if (restore) setRestoring(false);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setSaving(false);
    }
  };
  const move = (index: number, delta: number) => {
    const next = [...folders];
    [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
    void save(next);
  };
  return (
    <SettingsGroupCard>
      <div className="min-w-0 space-y-3 py-4" data-testid="model-library-folders">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-ui-base font-medium text-foreground">Library folders</h3>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              Additional folders are scanned in this order and remain read-only. Downloads and
              exports use the Models folder below. Removing a folder only removes its registration.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canAdd}
              onClick={() => void add()}
            >
              Add folder…
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!canAdd}
              aria-expanded={restoring}
              aria-controls={restoring ? restoreFormId : undefined}
              onClick={() => {
                setError(null);
                setRestoring(!restoring);
              }}
            >
              Restore folder…
            </Button>
          </div>
        </div>
        {restoring ? (
          <form
            id={restoreFormId}
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const id = new FormData(event.currentTarget).get("folderId");
              if (typeof id === "string") void add(id.trim(), true);
            }}
          >
            <div className="min-w-0 space-y-1">
              <Label htmlFor={folderIdInputId}>Original folder ID</Label>
              <p id={`${folderIdInputId}-hint`} className="text-ui-sm text-foreground-subtle">
                From the saved model ID, copy the part between <code>library/</code> and the next slash.
              </p>
              <Input
                id={folderIdInputId}
                name="folderId"
                aria-describedby={`${folderIdInputId}-hint`}
                autoComplete="off"
                spellCheck={false}
                required
                maxLength={64}
                disabled={!canAdd}
              />
            </div>
            <Button type="submit" size="sm" variant="outline" disabled={!canAdd}>
              Choose folder…
            </Button>
          </form>
        ) : null}
        {!supported ? (
          <p className="text-ui-sm text-foreground-subtle">
            {scanning
              ? "Checking Engine folder support…"
              : "Library folders require a running Engine with folder support. Start or rebuild the Engine and refresh."}
          </p>
        ) : null}
        {missingFolders.length > 0 ? (
          <div
            className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3"
            data-testid="missing-library-folders"
          >
            <p className="text-ui-sm font-medium text-foreground">
              Missing library folder registrations
            </p>
            <ul className="space-y-2">
              {missingFolders.map((missing) => (
                <li
                  key={missing.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-ui-sm"
                >
                  <span className="min-w-0 flex-1 text-foreground-subtle">
                    Saved chat {missing.modelCount === 1 ? "model references" : `models (${missing.modelCount}) reference`}{" "}
                    unregistered folder{" "}
                    <code className="font-mono text-foreground">{missing.id}</code>.
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!canAdd}
                    data-testid={`restore-missing-library-folder-${missing.id}`}
                    onClick={() => void add(missing.id, true)}
                  >
                    Restore {missing.id}…
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        <ol className="space-y-2">
          {folders.map((folder, index) => {
            const scan = status.find((item) => item.id === folder.id && item.path === folder.path);
            return (
              <li
                key={folder.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-card-border bg-card p-3"
                data-testid="model-library-folder-row"
              >
                <div className="min-w-0 flex-1">
                  <p className="break-all font-mono text-ui-sm">{folder.path}</p>
                  <p className="text-ui-sm text-foreground-subtle">
                    {busy
                      ? "Applying and scanning…"
                      : scan
                        ? `${scan.state === "ready" ? "Ready" : scan.state === "unavailable" ? "Unavailable" : "Incomplete scan"} · ${scan.modelCount} models${scan.detail ? ` · ${scan.detail}` : ""}`
                        : "Saved; waiting for an acknowledged scan."}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Move folder ${index + 1} up`}
                    disabled={!supported || busy || index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Move folder ${index + 1} down`}
                    disabled={!supported || busy || index === folders.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Show library folder ${index + 1} in Finder`}
                    onClick={() =>
                      void onReveal(folder.path).catch((failure) => setError(describe(failure)))
                    }
                  >
                    <FolderOpenIcon aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!supported || busy}
                    onClick={() => void save(folders.filter((item) => item.id !== folder.id))}
                  >
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </SettingsGroupCard>
  );
}
