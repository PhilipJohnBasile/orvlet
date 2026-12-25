/**
 * Settings → Local models → Model acceleration components
 * (specs/acceleration-component-provenance-row3250.md).
 *
 * All UI controls follow DESIGN.md (SettingsRow, Button, Select, Switch, Badge, text-ui-*, zero raw colors).
 */
import { useState } from "react";
import type {
  AccelerationComponentChannel,
  AccelerationComponentHealthState,
  AccelerationComponentStatus,
  AccelerationCompatibilityState,
} from "@orvlet/shared/acceleration-components";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import {
  InstallComponentDialog,
  RemoveComponentDialog,
} from "./AccelerationComponentDialogs.js";
import {
  plainAccelerationError,
  type AccelerationComponentsController,
} from "./useAccelerationComponents.js";

function healthDotTone(state: AccelerationComponentHealthState): "green" | "amber" | "red" | "muted" {
  if (state === "healthy") return "green";
  if (state === "removal-pending") return "amber";
  if (state === "corrupted" || state === "missing-files") return "red";
  return "muted";
}

function compatibilityVariant(state: AccelerationCompatibilityState): "secondary" | "outline" | "destructive" {
  if (state === "compatible-declared" || state === "builtin-ready") return "secondary";
  if (state === "incompatible-platform") return "destructive";
  return "outline";
}

function ComponentRow({
  controller,
  component,
  onPreview,
  onRemove,
}: {
  controller: AccelerationComponentsController;
  component: AccelerationComponentStatus;
  onPreview: () => void;
  onRemove: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const downloadable = component.storage === "standalone" || component.storage === "companion";
  const hasPackageRecipe = downloadable && component.releases.length > 0;
  const canSelect =
    !component.removalPending &&
    !component.recordDamaged &&
    component.compatibility.state !== "incompatible-platform" &&
    (!downloadable || component.current !== undefined);

  const act = async (command: Parameters<AccelerationComponentsController["run"]>[0]) => {
    setBusy(true);
    setError(null);
    try {
      await controller.run(command);
    } catch (reason) {
      setError(plainAccelerationError(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid={`acceleration-component-${component.id}`}>
      <SettingsRow
        label={
          <span className="flex flex-wrap items-center gap-2">
            <StatusDot tone={healthDotTone(component.health.state)} />
            <span>{component.name}</span>
            <Badge variant="outline">{component.familyLabel}</Badge>
            <Badge
              variant={compatibilityVariant(component.compatibility.state)}
              data-testid={`acceleration-compat-${component.id}`}
            >
              {component.compatibility.badgeLabel}
            </Badge>
            {component.companionTerms?.requiresConsent ? (
              <Badge
                variant={component.consentAccepted ? "secondary" : "outline"}
                data-testid={`acceleration-consent-badge-${component.id}`}
              >
                {component.consentAccepted ? "Terms accepted" : "Consent required"}
              </Badge>
            ) : null}
          </span>
        }
        description={
          <div className="space-y-1">
            <p>{component.description}</p>
            <p className="text-ui-xs text-foreground-subtle" data-testid={`acceleration-status-${component.id}`}>
              {component.removalPending
                ? "Removal incomplete · retry Remove"
                : component.current
                  ? `Installed ${component.current.version} (${component.current.channel}) · ${component.health.detail}`
                  : component.health.detail}
              {component.previous && !component.removalPending
                ? ` · previous ${component.previous.version} kept`
                : ""}
            </p>
            <p className="text-ui-xs text-foreground-subtle">
              {component.compatibility.reason} Route: <span className="font-mono">{component.selectionField}</span>.
            </p>
          </div>
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            {hasPackageRecipe ? (
              <Select
                value={component.channel}
                disabled={busy}
                onValueChange={(value) =>
                  void act((api) =>
                    api.setChannel({
                      componentId: component.id,
                      channel: value as AccelerationComponentChannel,
                    }),
                  )
                }
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`${component.name} channel`}
                  data-testid={`acceleration-channel-${component.id}`}
                  className="w-32 justify-between"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="stable">Stable</SelectItem>
                  <SelectItem value="preview">Preview</SelectItem>
                  <SelectItem value="nightly">Nightly</SelectItem>
                </SelectContent>
              </Select>
            ) : null}
            {component.selectionAvailable ? <label className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
              <Switch
                checked={component.selected}
                disabled={busy || !canSelect}
                aria-label={`Select ${component.name}`}
                data-testid={`acceleration-select-${component.id}`}
                onCheckedChange={(checked) =>
                  void act((api) => api.select({ componentId: component.id, selected: checked }))
                }
              />
              <span>{component.selected ? "Active" : "Off"}</span>
            </label> : null}
            {hasPackageRecipe && !component.current ? (
              <Button
                type="button"
                size="sm"
                disabled={busy || component.removalPending}
                data-testid={`acceleration-install-${component.id}`}
                onClick={onPreview}
              >
                Install…
              </Button>
            ) : null}
            {downloadable && component.updateAvailable ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || component.removalPending}
                data-testid={`acceleration-update-${component.id}`}
                onClick={onPreview}
              >
                Update to {component.updateAvailable.version}…
              </Button>
            ) : null}
            {downloadable && component.previous ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || component.removalPending}
                data-testid={`acceleration-rollback-${component.id}`}
                onClick={() => void act((api) => api.rollback({ componentId: component.id }))}
              >
                Roll back to {component.previous.version}
              </Button>
            ) : null}
            {downloadable && component.current ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid={`acceleration-health-${component.id}`}
                onClick={() =>
                  void act(async (api) => {
                    await api.inspectHealth({ componentId: component.id });
                    return api.getStatus();
                  })
                }
              >
                Verify
              </Button>
            ) : null}
            {hasPackageRecipe && (component.current || component.previous) ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid={`acceleration-remove-${component.id}`}
                onClick={onRemove}
              >
                {component.removalPending ? "Retry removal…" : "Remove…"}
              </Button>
            ) : null}
          </div>
        }
        detail={
          error || component.message ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error ?? component.message}
            </p>
          ) : undefined
        }
      />
    </div>
  );
}

export function AccelerationComponentsGroup({
  controller,
  onOpenModelView,
}: {
  controller: AccelerationComponentsController | null;
  onOpenModelView?: (view: "library" | "engine") => void;
}) {
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  if (!controller?.status) return null;
  const previewing = controller.status.components.find((item) => item.id === previewingId) ?? null;
  const removing = controller.status.components.find((item) => item.id === removingId) ?? null;

  return (
    <section className="space-y-3" data-testid="acceleration-components-group">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">Model acceleration components</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Review accelerator families and where to configure them. Exact pairing and measured speed depend on the runtime, checkpoint and hardware.
        </p>
      </div>
      {onOpenModelView ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenModelView("library")}>Open Model Library</Button>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenModelView("engine")}>Open Engine</Button>
        </div>
      ) : null}
      <SettingsGroupCard>
        {controller.status.components.map((component) => (
          <ComponentRow
            key={component.id}
            controller={controller}
            component={component}
            onPreview={() => setPreviewingId(component.id)}
            onRemove={() => setRemovingId(component.id)}
          />
        ))}
      </SettingsGroupCard>
      {previewing ? (
        <InstallComponentDialog
          controller={controller}
          component={previewing}
          onClose={() => setPreviewingId(null)}
        />
      ) : null}
      {removing ? (
        <RemoveComponentDialog
          controller={controller}
          component={removing}
          onClose={() => setRemovingId(null)}
        />
      ) : null}
    </section>
  );
}
