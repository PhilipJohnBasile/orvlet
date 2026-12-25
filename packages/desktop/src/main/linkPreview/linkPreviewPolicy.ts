// Effective policy identity makes repeated settings delivery idempotent.
import {
  linkPreviewDomainListSchema,
  linkPreviewModeSchema,
  type LinkPreviewPolicy,
} from "@orvlet/shared";

export interface LinkPreviewSettings {
  linkPreviewMode?: unknown;
  linkPreviewAllowedDomains?: unknown;
}

export function policyFrom(
  settings: LinkPreviewSettings | null | undefined,
  previous: LinkPreviewPolicy,
): LinkPreviewPolicy {
  if (!settings) return previous;
  const mode =
    settings.linkPreviewMode === undefined
      ? previous.mode
      : (linkPreviewModeSchema.safeParse(settings.linkPreviewMode).data ?? "off");
  const allowedDomains =
    settings.linkPreviewAllowedDomains === undefined
      ? previous.allowedDomains
      : (linkPreviewDomainListSchema.safeParse(settings.linkPreviewAllowedDomains).data ?? []);
  const domains = [...allowedDomains].sort();
  if (
    mode === previous.mode &&
    JSON.stringify(domains) === JSON.stringify([...previous.allowedDomains].sort())
  )
    return previous;
  return { mode, allowedDomains: domains };
}
