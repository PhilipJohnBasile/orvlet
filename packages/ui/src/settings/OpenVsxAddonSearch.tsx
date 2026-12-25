/**
 * Find declarative add-ons on Open VSX for the Import from another editor panel
 * (specs/cross-editor-compatibility.md, "Open VSX declarative add-ons"). Showing this makes no
 * request. Searching is one explicit request restricted to the chosen kind's category; Review
 * downloads that one package on the local Host, which reads only its declarative files (icon
 * themes and their images, grammars, snippets, keybindings). The registry license is shown
 * verbatim with the review; nothing is saved, installed or applied until the user applies items.
 */
import { useState } from "react";
import { Search } from "lucide-react";
import type {
  OpenVsxAddonKind,
  OpenVsxAddonPackage,
  OpenVsxAddonSearchRequest,
  OpenVsxThemeListing,
  OpenVsxThemeSearchResult,
} from "@orvlet/shared/open-vsx";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export interface OpenVsxAddonService {
  searchOpenVsxAddons?(request: OpenVsxAddonSearchRequest): Promise<OpenVsxThemeSearchResult>;
  fetchOpenVsxAddonPackage?(request: { namespace: string; name: string }): Promise<OpenVsxAddonPackage>;
}

const KINDS: { kind: Exclude<OpenVsxAddonKind, "color-themes">; label: string }[] = [
  { kind: "icon-themes", label: "File icon themes" },
  { kind: "languages", label: "Languages and syntax grammars" },
  { kind: "snippets", label: "Snippets" },
  { kind: "keymaps", label: "Keymaps" },
];

export function OpenVsxAddonSearch({
  service,
  onPackage,
}: {
  service: OpenVsxAddonService | null;
  /** Receives the package read for review; the panel builds the per-item report from it. */
  onPackage: (pkg: OpenVsxAddonPackage) => Promise<void> | void;
}) {
  const [kind, setKind] = useState<Exclude<OpenVsxAddonKind, "color-themes">>("icon-themes");
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<OpenVsxThemeSearchResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const available = Boolean(service?.searchOpenVsxAddons && service.fetchOpenVsxAddonPackage);

  const search = async () => {
    if (!service?.searchOpenVsxAddons || !query.trim()) return;
    setBusy("search");
    setError(null);
    try {
      setResult(await service.searchOpenVsxAddons({ query, kind }));
    } catch (searchError) {
      setError(searchError instanceof Error ? searchError.message : String(searchError));
    } finally {
      setBusy(null);
    }
  };

  const review = async (listing: OpenVsxThemeListing) => {
    if (!service?.fetchOpenVsxAddonPackage) return;
    setBusy(`${listing.namespace}.${listing.name}`);
    setError(null);
    try {
      await onPackage(await service.fetchOpenVsxAddonPackage({ namespace: listing.namespace, name: listing.name }));
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : String(readError));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-2" data-testid="open-vsx-addons">
      <p className="text-ui-sm text-foreground-subtle">
        Or find one on Open VSX (open-vsx.org, run by the Eclipse Foundation). Searching sends your search text to
        open-vsx.org. Review downloads that one package on this computer and reads only its declarative files —
        icon themes and their images, grammars, snippets and keybindings. Extension code is never extracted or run.
        The package&apos;s license is shown with the review, and nothing is saved until you apply it.
      </p>
      {!available ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="open-vsx-addons-unavailable">
          Open VSX search needs this computer&apos;s local Host.
        </p>
      ) : (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void search();
          }}
        >
          <Select
            value={kind}
            onValueChange={(value) => {
              setKind(value as typeof kind);
              setResult(null);
            }}
          >
            <SelectTrigger
              aria-label="What to find on Open VSX"
              className="h-8 w-56 text-ui-sm"
              data-testid="open-vsx-addons-kind"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {KINDS.map((option) => (
                <SelectItem key={option.kind} value={option.kind}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <input
            className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-ui-sm text-foreground"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search Open VSX"
            aria-label="Search Open VSX"
            data-testid="open-vsx-addons-input"
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={busy !== null || !query.trim()}
            data-testid="open-vsx-addons-submit"
          >
            <Search className="size-4" />
            Search
          </Button>
        </form>
      )}
      {error ? (
        <p className="text-ui-sm text-destructive" data-testid="open-vsx-addons-error">
          {error}
        </p>
      ) : null}
      {result ? (
        <div className="flex flex-col gap-1" data-testid="open-vsx-addons-results">
          <p className="text-ui-sm text-foreground-subtle">
            {result.totalSize} package{result.totalSize === 1 ? "" : "s"} on Open VSX
            {result.listings.length < result.totalSize ? `; showing ${result.listings.length}` : ""}
            {result.skipped > 0 ? `; ${result.skipped} malformed entries skipped` : ""}.
          </p>
          <ul className="flex flex-col gap-1">
            {result.listings.map((listing) => (
              <li
                key={`${listing.namespace}.${listing.name}`}
                className="flex items-start justify-between gap-2 rounded-md px-1 py-1"
                data-testid="open-vsx-addons-result"
                data-open-vsx-id={`${listing.namespace}.${listing.name}`}
              >
                <span className="min-w-0">
                  <span className="block text-ui-sm font-medium text-foreground">
                    {listing.displayName ?? listing.name}
                    <span className="text-foreground-subtle">
                      {" "}
                      · {listing.namespace}.{listing.name} {listing.version}
                      {listing.verified ? " · Publisher verified by Open VSX" : ""}
                      {listing.deprecated ? " · Deprecated" : ""}
                    </span>
                  </span>
                  {listing.description ? (
                    <span className="block text-ui-sm text-foreground-subtle">{listing.description}</span>
                  ) : null}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() => void review(listing)}
                  data-testid="open-vsx-addons-review"
                >
                  {busy === `${listing.namespace}.${listing.name}` ? "Reading…" : "Review"}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
