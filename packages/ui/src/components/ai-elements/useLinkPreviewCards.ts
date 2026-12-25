// Main owns caching and policy. This hook owns only a projection of its current request inputs.
import { useEffect, useMemo, useState } from "react";
import {
  checkLinkPreviewUrl,
  extractLinkPreviewUrls,
  type LinkPreviewCard,
  type LinkPreviewPolicy,
  type LinkPreviewResult,
} from "@orvlet/shared";

type FetchPreview = ((url: string) => Promise<LinkPreviewResult>) | undefined;
/**
 * `admit` keeps only addresses with provenance (link-preview-provenance.ts): an address the model
 * wrote itself is never fetched automatically. Without `admit` nothing is previewed.
 */
export function linkPreviewCandidates(
  markdown: string,
  policy: LinkPreviewPolicy,
  admit?: (url: string) => boolean,
): string[] {
  if (policy.mode === "off" || !admit) return [];
  return extractLinkPreviewUrls(markdown).filter((url) => checkLinkPreviewUrl(url, policy).ok && admit(url));
}

export function useLinkPreviewCards(
  text: string,
  streaming: boolean,
  policy: LinkPreviewPolicy,
  fetch: FetchPreview,
  admit?: (url: string) => boolean,
): LinkPreviewCard[] {
  // A policy change matters even if it leaves the initial URLs unchanged (redirect/image rules).
  const domains = JSON.stringify(policy.allowedDomains);
  const request = useMemo(
    () => ({
      urls: streaming
        ? []
        : linkPreviewCandidates(text, { mode: policy.mode, allowedDomains: JSON.parse(domains) }, admit),
      fetch,
    }),
    // `admit` reads a store fed while rows render; it is not a dependency (a new closure each render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [text, streaming, policy.mode, domains, fetch],
  );
  const [result, setResult] = useState<{ request: typeof request; cards: LinkPreviewCard[] }>();
  useEffect(() => {
    if (!request.fetch || request.urls.length === 0) return;
    let disposed = false;
    void Promise.all(request.urls.map((url) => request.fetch!(url).catch(() => null))).then(
      (answers) => {
        if (!disposed)
          setResult({
            request,
            cards: answers.flatMap((answer) => (answer?.ok ? [answer.card] : [])),
          });
      },
    );
    return () => {
      disposed = true;
    };
  }, [request]);
  // Hide obsolete results during render, before the effect cleanup runs.
  return result?.request === request ? result.cards : [];
}
