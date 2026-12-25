// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse → Document, Vision & Speech: local RF-DETR detection & segmentation
 * entry linking directly to Settings → Media → Create, alongside the honest upstream status for
 * mlx-vlm SAM 3 conversion (row 2635, specs/mlx-vision-tools-row2634.md).
 */
import { ArrowRightIcon, ScanSearchIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export function VisionDetectionCard() {
  return (
    <SettingsGroupCard>
      <div className="space-y-3 p-4" data-testid="model-library-vision-detection-card">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-ui-base font-medium text-foreground">
              <ScanSearchIcon className="size-4 text-foreground-subtle" aria-hidden="true" />
              <span>Local object detection &amp; segmentation (RF-DETR / SAM 3)</span>
            </div>
            <p className="text-ui-sm text-foreground-subtle">
              Run local COCO box detection and instance-mask segmentation offline on this Mac via Settings → Media → Create. Nothing is downloaded automatically.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="model-library-open-rfdetr"
            onClick={() => setPendingSettingsSectionIntent("media")}
          >
            <span>Open in Media → Create</span>
            <ArrowRightIcon className="ml-1.5 size-3.5" aria-hidden="true" />
          </Button>
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2" data-testid="model-library-rfdetr-entry">
            <div className="min-w-0 space-y-0.5">
              <div className="text-ui-sm font-medium text-foreground">
                RF-DETR Detection (Base) &amp; Segmentation (Small)
              </div>
              <p className="text-ui-xs text-foreground-subtle">
                Draws labeled bounding boxes, instance masks, and confidence scores on local fixture and workspace images via <code>orvlet_mlx_vision.py detect</code>.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="default" data-testid="model-library-rfdetr-status">
                Ready in Media → Create
              </Badge>
              <Badge variant="outline">Boxes &amp; Masks</Badge>
              <Badge variant="outline">Apache-2.0</Badge>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2"
            data-testid="model-library-sam3-status-entry"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="text-ui-sm font-medium text-foreground">
                SAM 3 (mlx-vlm conversion)
              </div>
              <p className="text-ui-xs text-foreground-subtle">
                Upstream <code>mlx-vlm</code> SAM 3 conversion currently returns zero detections on reference scenes (including via the upstream CLI). Orvlet surfaces this upstream status honestly rather than faking masks; use RF-DETR above for verified local boxes and masks.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary" data-testid="model-library-sam3-status">
                Upstream conversion pending
              </Badge>
            </div>
          </div>
        </div>
      </div>
    </SettingsGroupCard>
  );
}
