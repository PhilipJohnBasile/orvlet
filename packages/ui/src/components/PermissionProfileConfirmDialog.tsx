/**
 * The confirmation for a permission profile that allows more than the current settings
 * (specs/permission-profiles.md). Same shape as the Full access confirmation: it names what the
 * profile allows, the safe choice has focus, and only the explicit button applies the profile.
 */
import { getOrvletAgentAvailableModes } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";

export interface PermissionProfileConfirmation {
  profileName: string;
  fullAccess: boolean;
  widening: readonly string[];
  /** "this task" (composer) or "this project" (Settings). */
  target: "task" | "project";
}

export function PermissionProfileConfirmDialog({
  pending,
  onKeep,
  onConfirm,
}: {
  pending: PermissionProfileConfirmation | null;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  const fullAccessDescription =
    getOrvletAgentAvailableModes().find((mode) => mode.id === "yolo")?.description ?? "";
  const scope = pending?.target === "project" ? "this project" : "this task";
  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) onKeep();
      }}
    >
      <DialogContent className="max-w-md" data-testid="permission-profile-confirmation">
        <DialogHeader>
          <DialogTitle>
            {pending?.fullAccess ? `Use Full access for ${scope}?` : `Use ${pending?.profileName ?? ""} for ${scope}?`}
          </DialogTitle>
          <DialogDescription>
            The permission profile {pending?.profileName} allows more than {scope} allows now.
            {pending?.fullAccess ? ` ${fullAccessDescription}` : ""} It applies to {scope} only.
          </DialogDescription>
        </DialogHeader>
        {pending && pending.widening.length > 0 ? (
          <ul className="list-disc space-y-1 pl-5 text-ui-base" data-testid="permission-profile-widening">
            {pending.widening.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" autoFocus data-testid="permission-profile-keep" onClick={onKeep}>
            Keep current permissions
          </Button>
          <Button type="button" data-testid="permission-profile-confirm" onClick={onConfirm}>
            Use {pending?.profileName ?? "profile"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
