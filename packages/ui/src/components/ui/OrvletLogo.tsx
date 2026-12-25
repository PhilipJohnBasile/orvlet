import { createElement, type SVGProps } from "react";
import { cn } from "@/components/lib/utils.js";
import {
  MARK_PAINT,
  ORVLET_APP_ICON_CORNER_RADIUS,
  ORVLET_APP_ICON_MARK_COLOR,
  ORVLET_APP_ICON_TILE,
  ORVLET_MARK_SHAPES,
  ORVLET_MARK_VIEW_BOX,
} from "@/components/ui/orvletMarkGeometry.generated.js";

// Geometry comes from packages/desktop/build/icon-source.svg through the generated module, so the in-app mark,
// the startup shells and every shipped image change together when the logo source changes.
function OrvletMarkShapes({ color }: { color: string }) {
  return ORVLET_MARK_SHAPES.map((shape, index) => {
    const attributes: Record<string, string> = {};
    for (const [name, value] of Object.entries(shape.attributes)) {
      attributes[name] = value === MARK_PAINT ? color : value;
    }
    return createElement(shape.tag, { key: index, ...(attributes as SVGProps<SVGElement>) });
  });
}

/**
 * The Orvlet mark without its tile, drawn in `currentColor` so it inherits the surrounding theme in both light and
 * dark surfaces.
 */
export function OrvletLogo({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={ORVLET_MARK_VIEW_BOX}
      fill="none"
      className={cn("shrink-0 text-current", className)}
      aria-hidden="true"
      focusable="false"
    >
      <OrvletMarkShapes color="currentColor" />
    </svg>
  );
}

/**
 * The full application icon (tile plus mark), identical to the dock, installer and HTML startup-shell icon. Size it
 * with `className`; the corner radius scales with the icon so shadows and rings follow the tile shape.
 */
export function OrvletAppIcon({
  className,
  pulseWhileWaiting = false,
}: {
  className?: string;
  /** Gently pulses the mark if the surface is still showing after a few seconds (startup waits only). */
  pulseWhileWaiting?: boolean;
}) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={ORVLET_MARK_VIEW_BOX}
      fill="none"
      className={cn("shrink-0", className)}
      style={{ borderRadius: ORVLET_APP_ICON_CORNER_RADIUS }}
      aria-hidden="true"
      focusable="false"
    >
      <rect
        width={ORVLET_APP_ICON_TILE.size}
        height={ORVLET_APP_ICON_TILE.size}
        rx={ORVLET_APP_ICON_TILE.radius}
        fill={ORVLET_APP_ICON_TILE.color}
      />
      <g>
        {pulseWhileWaiting ? (
          <animate
            attributeName="opacity"
            begin="3s"
            dur="1.8s"
            repeatCount="indefinite"
            values="1;0.45;1"
          />
        ) : null}
        <OrvletMarkShapes color={ORVLET_APP_ICON_MARK_COLOR} />
      </g>
    </svg>
  );
}
