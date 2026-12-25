// What the page registered through `window.orvletAnnotations` (specs/browser-pane-refresh-2026-10.md,
// row 1815), shown while the user annotates the page: selection targets, preset requests, the
// page's own preview controls, and how many page details travel with the comment. Everything here
// comes from the page: labels are plain text, nothing is executed, and nothing is sent until the
// user saves and sends the comment.
import type { PageAnnotationRegistration } from "@orvlet/shared/page-annotation-api";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function BrowserPageAnnotationPanel({
  registration,
  hasDraft,
  selectedPresetId,
  onAnnotateTarget,
  onPreset,
  onControl,
}: {
  registration: PageAnnotationRegistration;
  hasDraft: boolean;
  selectedPresetId?: string;
  onAnnotateTarget: (id: string) => void;
  onPreset: (id: string) => void;
  onControl: (id: string, value: string | boolean) => void;
}) {
  const metadataCount = Object.keys(registration.metadata).length;
  return (
    <div className="mb-2 flex flex-col gap-2 rounded-md border border-border px-2 py-2" data-testid="browser-page-annotations">
      <div className="text-ui-xs text-foreground-subtle">Provided by this page</div>
      {registration.targets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1" data-testid="browser-page-annotation-targets">
          <span className="text-ui-sm text-foreground-subtle">Annotate</span>
          {registration.targets.map((target) => (
            <Button key={target.id} type="button" size="xs" variant="outline" data-testid={`browser-page-annotation-target-${target.id}`} onClick={() => onAnnotateTarget(target.id)}>
              {target.label}
            </Button>
          ))}
        </div>
      ) : null}
      {hasDraft && registration.presets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1" data-testid="browser-page-annotation-presets">
          <span className="text-ui-sm text-foreground-subtle">Request</span>
          {registration.presets.map((preset) => (
            <Button
              key={preset.id}
              type="button"
              size="xs"
              variant={selectedPresetId === preset.id ? "default" : "outline"}
              data-testid={`browser-page-annotation-preset-${preset.id}`}
              title={preset.comment}
              onClick={() => onPreset(preset.id)}
            >
              {preset.label}
            </Button>
          ))}
        </div>
      ) : null}
      {registration.controls.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3" data-testid="browser-page-annotation-controls">
          {registration.controls.map((control) =>
            control.type === "toggle" ? (
              <label key={control.id} className="flex items-center gap-1 text-ui-sm text-foreground">
                <input type="checkbox" data-testid={`browser-page-annotation-control-${control.id}`} checked={control.value} onChange={(event) => onControl(control.id, event.target.checked)} />
                {control.label}
              </label>
            ) : (
              <label key={control.id} className="flex items-center gap-1 text-ui-sm text-foreground">
                {control.label}
                <Select value={control.value} onValueChange={(nextValue) => onControl(control.id, nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" data-testid={`browser-page-annotation-control-${control.id}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
                  {control.options.map((option) => (
                    <SelectItem value={option} key={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
</Select>
              </label>
            ),
          )}
        </div>
      ) : null}
      {metadataCount > 0 ? (
        <div className="text-ui-xs text-foreground-subtle" data-testid="browser-page-annotation-metadata">
          {metadataCount} page {metadataCount === 1 ? "detail travels" : "details travel"} with the comment: {Object.keys(registration.metadata).slice(0, 5).join(", ")}
        </div>
      ) : null}
    </div>
  );
}
