/**
 * Open VSX color themes (row 1612, specs/cross-editor-compatibility.md, "Open VSX color themes").
 * Showing this panel makes no request. Searching is one explicit request to open-vsx.org; "Get
 * themes" is one explicit download of that package on the Local Host, which reads only the
 * declared color-theme JSON files. A chosen theme is translated into the theme draft for review —
 * the app changes only on Apply theme. Extension code is never extracted or run.
 */
import { useState } from "react";
import { Search } from "lucide-react";
import { translateVsCodeThemeFile, type CrossEditorThemeTranslation } from "@orvlet/shared/cross-editor-translation";
import type {
  OpenVsxThemeListing,
  OpenVsxThemePackage,
  OpenVsxThemeSearchRequest,
  OpenVsxThemeSearchResult,
} from "@orvlet/shared/open-vsx";
import { Button } from "@/components/ui/button.js";

export interface OpenVsxThemeService {
  searchOpenVsxThemes?(request: OpenVsxThemeSearchRequest): Promise<OpenVsxThemeSearchResult>;
  fetchOpenVsxThemePackage?(request: { namespace: string; name: string }): Promise<OpenVsxThemePackage>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function OpenVsxThemeSearch({
  service,
  onTranslated,
}: {
  service: OpenVsxThemeService | null;
  onTranslated: (translation: CrossEditorThemeTranslation) => void;
}) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<OpenVsxThemeSearchResult | null>(null);
  const [selected, setSelected] = useState<OpenVsxThemePackage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const available = Boolean(service?.searchOpenVsxThemes && service.fetchOpenVsxThemePackage);

  const search = async () => {
    if (!service?.searchOpenVsxThemes || !query.trim()) return;
    setBusy("search");
    setError(null);
    setSelected(null);
    try {
      setResult(await service.searchOpenVsxThemes({ query }));
    } catch (searchError) {
      setError(errorText(searchError));
    } finally {
      setBusy(null);
    }
  };

  const getThemes = async (listing: OpenVsxThemeListing) => {
    if (!service?.fetchOpenVsxThemePackage) return;
    setBusy(`get:${listing.namespace}.${listing.name}`);
    setError(null);
    try {
      setSelected(await service.fetchOpenVsxThemePackage({ namespace: listing.namespace, name: listing.name }));
    } catch (getError) {
      setError(errorText(getError));
    } finally {
      setBusy(null);
    }
  };

  const translate = (pkg: OpenVsxThemePackage, theme: OpenVsxThemePackage["themes"][number]) => {
    onTranslated(
      translateVsCodeThemeFile(theme.text, {
        fileLabel: `${theme.fileLabel} (Open VSX ${pkg.detail.namespace}.${pkg.detail.name} ${pkg.detail.version})`,
        publisher: pkg.detail.namespace,
        ...(pkg.detail.license ? { license: pkg.detail.license } : {}),
        ...(theme.uiTheme ? { uiTheme: theme.uiTheme } : {}),
      }),
    );
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-2" data-testid="open-vsx-themes">
      <p className="text-ui-sm text-foreground-subtle">
        Open VSX (open-vsx.org, run by the Eclipse Foundation) is an open registry of VS Code-format extensions.
        Searching sends your search text to open-vsx.org. Get themes downloads that one package on this computer and
        reads only its color-theme files; extension code is never extracted or run. Each theme keeps its own license,
        shown before you use it, and nothing changes until you apply a theme.
      </p>
      {!available ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="open-vsx-unavailable">
          Open VSX search needs this computer&apos;s local Host.
        </p>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void search();
          }}
        >
          <input
            className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-ui-sm text-foreground"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search Open VSX themes"
            aria-label="Search Open VSX themes"
            data-testid="open-vsx-search-input"
          />
          <Button type="submit" size="sm" variant="outline" disabled={busy !== null || !query.trim()} data-testid="open-vsx-search-submit">
            <Search className="size-4" />
            Search
          </Button>
        </form>
      )}
      {error ? (
        <p className="text-ui-sm text-destructive" data-testid="open-vsx-error">
          {error}
        </p>
      ) : null}
      {result ? (
        <div className="flex flex-col gap-1" data-testid="open-vsx-results">
          <p className="text-ui-sm text-foreground-subtle">
            {result.totalSize} theme package{result.totalSize === 1 ? "" : "s"} on Open VSX
            {result.listings.length < result.totalSize ? `; showing ${result.listings.length}` : ""}
            {result.skipped > 0 ? `; ${result.skipped} malformed entries skipped` : ""}.
          </p>
          <ul className="flex flex-col gap-1">
            {result.listings.map((listing) => (
              <li
                key={`${listing.namespace}.${listing.name}`}
                className="flex items-start justify-between gap-2 rounded-md px-1 py-1"
                data-testid="open-vsx-result"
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
                  onClick={() => void getThemes(listing)}
                  data-testid="open-vsx-get"
                >
                  Get themes
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {selected ? (
        <div className="flex flex-col gap-1 rounded-md border border-border bg-background p-2" data-testid="open-vsx-package">
          <p className="text-ui-sm text-foreground">
            {selected.detail.displayName ?? selected.detail.name} {selected.detail.version} by {selected.detail.namespace} ·{" "}
            {selected.detail.license ? `License: ${selected.detail.license}` : "License not stated by Open VSX"}
          </p>
          {selected.notRead.length > 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              Not read from this package: {selected.notRead.join(", ")}.
            </p>
          ) : null}
          {selected.skipped.map((entry) => (
            <p key={entry.label} className="text-ui-sm text-foreground-subtle">
              Not read — {entry.label}: {entry.reason}
            </p>
          ))}
          {selected.themes.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">This package declares no JSON color theme Orvlet can read.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {selected.themes.map((theme) => (
                <li key={theme.fileLabel + theme.label} className="flex items-center justify-between gap-2 text-ui-sm">
                  <span className="min-w-0 truncate text-foreground">
                    {theme.label} <span className="text-foreground-subtle">· {theme.fileLabel}</span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => translate(selected, theme)}
                    data-testid="open-vsx-translate"
                  >
                    Review in editor
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
