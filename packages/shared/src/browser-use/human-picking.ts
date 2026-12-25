import { z } from "zod";

/**
 * Per-tab human element-picking state for the embedded browser
 * (specs/browser-use.md, row 3292). While true, Main pauses relayed agent `Input.*`
 * CDP actuation against that tab so agent clicks/keys never collide with the picker overlay.
 */
export const browserViewSetHumanPickingRequestSchema = z
  .object({
    tabId: z.string().trim().min(1),
    picking: z.boolean(),
  })
  .strict();
export type BrowserViewSetHumanPickingRequest = z.infer<
  typeof browserViewSetHumanPickingRequestSchema
>;

export const BROWSER_HUMAN_PICKING_PAUSED_MESSAGE =
  "Agent browser input is paused while you are picking or annotating an element on this page.";

export function isBrowserAgentInputCdpMethod(method: string): boolean {
  return method.startsWith("Input.");
}

export interface ShadowPickScope<E> {
  elementsFromPoint(x: number, y: number): ReadonlyArray<E>;
  contains(node: NoInfer<E>): boolean;
}

/**
 * Document hit-testing retargets open shadow-root content to its shadow host, so
 * descend recursively into open shadow roots while keeping only elements owned by
 * each root (`scope.contains(candidate)`). Closed shadow roots expose `shadowRoot === null`.
 */
export function pickElementAtPoint<E extends { readonly shadowRoot: ShadowPickScope<E> | null }>(
  scope: ShadowPickScope<E>,
  x: number,
  y: number,
  isExcluded: (element: E) => boolean,
  maxDepth = 16,
): E | null {
  if (maxDepth < 0) return null;
  for (const candidate of scope.elementsFromPoint(x, y)) {
    if (!scope.contains(candidate) || isExcluded(candidate)) continue;
    const inner =
      candidate.shadowRoot && maxDepth > 0
        ? pickElementAtPoint(candidate.shadowRoot, x, y, isExcluded, maxDepth - 1)
        : null;
    return inner ?? candidate;
  }
  return null;
}
