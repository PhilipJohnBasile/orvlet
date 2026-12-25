// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reusable saved named filter views menu and dialog (specs/saved-filter-views.md).
import { useId, useState } from "react";
import {
  BookmarkIcon,
  CheckIcon,
  ChevronDownIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react";
import { SAVED_VIEW_NAME_MAX_LENGTH, SAVED_VIEWS_MAX_COUNT } from "@orvlet/shared/saved-views";
import { Button } from "@/components/ui/button.js";
import { DeferredDropdownMenuItem } from "@/components/ui/deferAfterMenuClose.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { toast } from "@/components/ui/toast.js";
import {
  useSavedViews,
  type SavedViewsHookConfig,
  type SavedViewsStorageLike,
} from "./useSavedViews.js";

export interface SavedViewsMenuConfig<TFilters> extends SavedViewsHookConfig<TFilters> {
  readonly listKind: "pullRequest" | "issue";
  readonly placeholder: string;
  readonly suggestedName: (filters: TFilters) => string;
}

export interface SavedViewsMenuProps<TFilters> {
  config: SavedViewsMenuConfig<TFilters>;
  filters: TFilters;
  onApply: (filters: TFilters) => void;
  size?: "sm" | "default";
  align?: "start" | "end";
  storage?: SavedViewsStorageLike | null;
  onDeletePersist?: () => void;
}

interface ViewEditorState {
  readonly mode: "create" | "rename";
  readonly editingId?: string;
  readonly name: string;
  readonly submitError?: string;
}

export function SavedViewsMenu<TFilters>({
  config,
  filters,
  onApply,
  size = "default",
  align = "end",
  storage,
  onDeletePersist,
}: SavedViewsMenuProps<TFilters>) {
  const {
    views,
    selectedView,
    isDirty,
    isDefault,
    canCreateMore,
    applyView,
    createView,
    updateSelectedView,
    renameSelectedView,
    deleteSelectedView,
    resetToDefault,
    validateName,
  } = useSavedViews({
    config,
    filters,
    onApply,
    ...(storage !== undefined ? { storage } : {}),
    ...(onDeletePersist ? { onDeletePersist } : {}),
  });

  const [editor, setEditor] = useState<ViewEditorState | null>(null);
  const inputId = useId();
  const errorId = useId();

  const isPullRequest = config.listKind === "pullRequest";
  const menuAriaLabel = isPullRequest ? "Saved pull request views" : "Saved issue views";
  const validationError = editor ? validateName(editor.name, editor.editingId) : null;
  const visibleError = editor?.submitError ?? (editor?.name ? validationError : null);

  const handleSaveSubmit = () => {
    if (!editor) return;
    if (validationError) {
      setEditor({ ...editor, submitError: validationError });
      return;
    }
    const outcome =
      editor.mode === "rename" ? renameSelectedView(editor.name) : createView(editor.name);
    if (!outcome.ok) {
      setEditor({ ...editor, submitError: outcome.error });
      toast(outcome.error, { variant: "warning" });
      return;
    }
    setEditor(null);
  };

  const handleUpdateSelected = () => {
    const outcome = updateSelectedView();
    if (!outcome.ok) toast(outcome.error, { variant: "warning" });
  };

  const handleDeleteSelected = () => {
    const outcome = deleteSelectedView();
    if (!outcome.ok) toast(outcome.error, { variant: "warning" });
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size={size}
            variant="outline"
            aria-label={menuAriaLabel}
            title={selectedView ? selectedView.name : menuAriaLabel}
            data-testid="saved-views-trigger"
          >
            <BookmarkIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="max-w-36 truncate">{selectedView?.name ?? "Views"}</span>
            {isDirty ? (
              <span
                aria-label="Modified view"
                data-testid="saved-views-dirty"
                className="text-foreground-subtle"
              >
                *
              </span>
            ) : null}
            <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align={align}>
          {views.map((view) => {
            const active = selectedView?.id === view.id && !isDirty;
            return (
              <DropdownMenuItem
                key={view.id}
                data-testid="saved-view-option"
                data-view-id={view.id}
                data-view-name={view.name}
                onSelect={() => applyView(view.id)}
              >
                {active ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 text-brand" />
                ) : (
                  <BookmarkIcon aria-hidden="true" className="size-3.5" />
                )}
                <span className="max-w-48 truncate">{view.name}</span>
              </DropdownMenuItem>
            );
          })}
          {views.length > 0 ? <DropdownMenuSeparator /> : null}
          <DeferredDropdownMenuItem
            disabled={!canCreateMore}
            data-testid="saved-views-save-action"
            title={
              canCreateMore
                ? "Save current filters as a named view"
                : `Limit of ${SAVED_VIEWS_MAX_COUNT} saved views reached`
            }
            onSelect={() =>
              setEditor({
                mode: "create",
                name: config.suggestedName(filters),
              })
            }
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
            <span>Save current view…</span>
          </DeferredDropdownMenuItem>
          {selectedView ? (
            <>
              {isDirty ? (
                <DropdownMenuItem
                  data-testid="saved-views-update-action"
                  onSelect={handleUpdateSelected}
                >
                  <SaveIcon aria-hidden="true" className="size-3.5" />
                  <span>Update saved view</span>
                </DropdownMenuItem>
              ) : null}
              <DeferredDropdownMenuItem
                data-testid="saved-views-rename-action"
                onSelect={() =>
                  setEditor({
                    mode: "rename",
                    editingId: selectedView.id,
                    name: selectedView.name,
                  })
                }
              >
                <PencilIcon aria-hidden="true" className="size-3.5" />
                <span>Rename view…</span>
              </DeferredDropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                data-testid="saved-views-delete-action"
                onSelect={handleDeleteSelected}
              >
                <Trash2Icon aria-hidden="true" className="size-3.5" />
                <span>Delete view</span>
              </DropdownMenuItem>
            </>
          ) : null}
          {selectedView !== null || !isDefault ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid="saved-views-reset-action"
                onSelect={resetToDefault}
              >
                <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                <span>Reset to default</span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <DialogContent className="max-w-md">
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              handleSaveSubmit();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {editor?.mode === "rename"
                  ? isPullRequest
                    ? "Rename pull request view"
                    : "Rename issue view"
                  : isPullRequest
                    ? "Save pull request view"
                    : "Save issue view"}
              </DialogTitle>
              <DialogDescription>
                Save your search, filters, and sort order locally on this device.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-2">
              <Label htmlFor={inputId}>View name</Label>
              <Input
                id={inputId}
                autoFocus
                value={editor?.name ?? ""}
                maxLength={SAVED_VIEW_NAME_MAX_LENGTH}
                placeholder={config.placeholder}
                data-testid="saved-views-name-input"
                aria-invalid={Boolean(visibleError)}
                aria-describedby={visibleError ? errorId : undefined}
                onChange={(event) => {
                  const value = event.target.value;
                  setEditor((current) =>
                    current ? { mode: current.mode, ...(current.editingId ? { editingId: current.editingId } : {}), name: value } : null,
                  );
                }}
              />
              {visibleError ? (
                <p
                  id={errorId}
                  role="alert"
                  data-testid="saved-views-name-error"
                  className="text-ui-sm text-destructive"
                >
                  {visibleError}
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                data-testid="saved-views-dialog-cancel"
                onClick={() => setEditor(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={validationError !== null}
                data-testid="saved-views-dialog-submit"
              >
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
