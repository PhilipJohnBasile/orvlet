/**
 * Order in which the composer's leading controls collapse their labels to icons
 * (specs/composer-controls.md, "Collapse order"). Lower values collapse first. Controls carry the
 * value in `data-composer-collapse-priority`; `useComposerToolbarFit` compacts them in this order
 * until the toolbar fits.
 */
export const COMPOSER_COLLAPSE_PRIORITY = {
  /** "Computer Use: off" (specs/computer-use.md, "Composer entry"): a hint, so it gives way first. */
  computerUseOff: -8,
  /** The host chip ("Ask other AIs..."): the first label to give way; the Permission label never collapses here. */
  hostChip: -7,
  /** A non-default processing tier ("Priority", "Economy"); the default is icon-only already. */
  processingTier: -6,
  /** "Profile: <name>" (specs/agent-profiles.md); its name stays in the tooltip and accessible name. */
  agentProfile: -5,
  /** "Permissions: <name>" (specs/permission-profiles.md); same as the agent profile. */
  permissionProfile: -4,
  /** Status only; it yields its label before the permission mode loses its text. */
  commandSandboxStatus: -3,
  /** A chosen external agent ("Agent: <name>"); the built-in agent is icon-only already. */
  externalAgent: -2,
  /** Priority 0 also lets the provider prefix compact when the mode icon alone still does not fit. */
  permissionMode: 0,
  computerUse: 1,
  /** The Design entry (specs/design-mode.md); icon-only when the composer is compact. */
  designEntry: 1,
  planMarker: 2,
} as const;

export type ComposerCollapseControl = keyof typeof COMPOSER_COLLAPSE_PRIORITY;

/** Parses a `data-composer-collapse-priority` value; unknown values collapse last. */
export function parseComposerCollapsePriority(value: string | undefined): number {
  const parsed = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/** Stable ascending order by collapse priority (DOM order breaks ties). */
export function orderByComposerCollapsePriority<T>(
  controls: readonly T[],
  readPriority: (control: T) => string | undefined,
): T[] {
  return controls
    .map((control, index) => ({
      control,
      index,
      priority: parseComposerCollapsePriority(readPriority(control)),
    }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map((entry) => entry.control);
}
