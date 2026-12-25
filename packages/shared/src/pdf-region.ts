// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Page-region geometry for PDF comments (specs/pdf-region-comments.md): a dragged rectangle becomes
// fractions of one page, and a stored region is placed on the scrolled document from page heights
// alone, so a comment on a page outside the render window keeps its position. Pure.

export interface PdfRegion {
  /** 1-based page number. */
  page: number;
  /** Fractions (0-1) of the page width and height. */
  x: number;
  y: number;
  w: number;
  h: number;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** A region from two corner points (pixels inside a page of `width` x `height`), or null when it is under 4 px either way. */
export function pdfRegionFromDrag(page: number, width: number, height: number, a: { x: number; y: number }, b: { x: number; y: number }): PdfRegion | null {
  if (!(width > 0) || !(height > 0) || !Number.isInteger(page) || page < 1) return null;
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const w = Math.abs(a.x - b.x);
  const h = Math.abs(a.y - b.y);
  if (w < 4 || h < 4) return null;
  const x = clamp(left / width);
  const y = clamp(top / height);
  return { page, x, y, w: clamp((left + w) / width) - x, h: clamp((top + h) / height) - y };
}

/** Top offset of a page in the scrolled document, from the heights of all pages (measured, or estimated for unrendered ones) and the gap. */
export function pdfPageTop(pageHeights: readonly number[], page: number, gap: number): number {
  let top = 0;
  for (let index = 0; index < Math.min(page - 1, pageHeights.length); index += 1) top += pageHeights[index]! + gap;
  return top;
}

/** The region as a pixel rectangle in the scrolled document, valid whether or not the page is currently rendered. */
export function pdfRegionRect(
  region: PdfRegion,
  pageHeights: readonly number[],
  pageWidth: number,
  gap: number,
): { left: number; top: number; width: number; height: number } | null {
  const pageHeight = pageHeights[region.page - 1];
  if (pageHeight === undefined) return null;
  return {
    left: region.x * pageWidth,
    top: pdfPageTop(pageHeights, region.page, gap) + region.y * pageHeight,
    width: region.w * pageWidth,
    height: region.h * pageHeight,
  };
}

/** The pages (1-based) to keep rendered: those intersecting the viewport plus `overscan` pages each side. */
export function pdfRenderWindow(pageHeights: readonly number[], gap: number, scrollTop: number, viewportHeight: number, overscan: number): number[] {
  const pages: number[] = [];
  let top = 0;
  for (let index = 0; index < pageHeights.length; index += 1) {
    const bottom = top + pageHeights[index]!;
    if (bottom >= scrollTop && top <= scrollTop + viewportHeight) pages.push(index + 1);
    top = bottom + gap;
  }
  if (pages.length === 0) return [];
  const first = Math.max(1, pages[0]! - overscan);
  const last = Math.min(pageHeights.length, pages[pages.length - 1]! + overscan);
  return Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
}
