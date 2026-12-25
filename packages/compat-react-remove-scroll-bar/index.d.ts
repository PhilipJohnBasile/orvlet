import type * as React from "react";
export {
  zeroRightClassName,
  fullWidthClassName,
  noScrollbarsClassName,
  removedBarSizeVariable,
  lockAttribute,
} from "./constants.js";

export type GapMode = "padding" | "margin";

export interface GapOffset {
  left: number;
  top: number;
  right: number;
  gap: number;
}

export interface BodyScroll {
  noRelative?: boolean;
  noImportant?: boolean;
  gapMode?: GapMode;
}

export declare const zeroGap: GapOffset;
export declare function getGapWidth(gapMode?: GapMode): GapOffset;
export declare function useLockAttribute(): void;
export declare const RemoveScrollBar: React.FC<BodyScroll>;
