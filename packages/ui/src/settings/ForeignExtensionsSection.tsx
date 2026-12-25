/**
 * Settings → Extensions → VS Code extensions (sandboxed) (row 1611 class 2,
 * specs/cross-editor-executable-translation.md, "Class 2"). Showing this section reads only the
 * installed list. Searching Open VSX, reviewing a package, installing (after accepting its
 * license), enabling (pinned to the package hash), running a command in the OS sandbox and
 * writing the result to the file are each a separate click. Nothing runs or is written otherwise.
 */
import { useCallback, useEffect, useState } from "react";
import { FileInput, Search } from "lucide-react";
import type { ForeignExtensionList, ForeignExtensionReview } from "@orvlet/shared/foreign-extension-contract";
import type { OpenVsxThemeSearchResult } from "@orvlet/shared/open-vsx";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { ForeignExtensionInstalledCard as InstalledCard } from "@/settings/ForeignExtensionInstalledCard.js";
import {
  ForeignExtensionReviewCard as ReviewCard,
  errorText,
  fieldClass,
  type ForeignExtensionService,
} from "@/settings/ForeignExtensionCards.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export type { ForeignExtensionService };


export function ForeignExtensionsSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const service = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  const platform = useOptionalPlatform();
  const pickFile = useCallback(async () => (platform ? ((await platform.selectFile()) ?? null) : null), [platform]);
  return (
    <ForeignExtensionsPanel
      service={service}
      pickFile={pickFile}
      workspacePath={workspacePath ?? null}
      workspaceIdentity={workspaceIdentity ?? null}
    />
  );
}

export function ForeignExtensionsPanel({
  service,
  pickFile,
  workspacePath,
  workspaceIdentity,
}: {
  service: ForeignExtensionService | null;
  pickFile: () => Promise<string | null>;
  workspacePath: string | null;
  workspaceIdentity: string | null;
}) {
  const [list, setList] = useState<ForeignExtensionList | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<OpenVsxThemeSearchResult | null>(null);
  const [review, setReview] = useState<ForeignExtensionReview | null>(null);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const available = Boolean(service?.listForeignExtensions && service.installForeignExtension);

  const refresh = useCallback(async () => {
    if (!service?.listForeignExtensions) return;
    try {
      setList(await service.listForeignExtensions());
    } catch (listError) {
      setError(errorText(listError));
    }
  }, [service]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setStatus(null);
    try {
      await action();
    } catch (actionError) {
      setError(errorText(actionError));
    } finally {
      setBusy(null);
    }
  };

  const showReview = (next: ForeignExtensionReview) => {
    setReview(next);
    setConsent(false);
  };

  if (!available) {
    return (
      <SettingsSubsection title="VS Code extensions (sandboxed)">
        <p className="px-4 text-ui-sm text-foreground-subtle" data-testid="foreign-ext-unavailable">
          Sandboxed VS Code extensions need this computer&apos;s local Host.
        </p>
      </SettingsSubsection>
    );
  }

  return (
    <SettingsSubsection
      title="VS Code extensions (sandboxed)"
      description="Runs the commands of VS Code-format extensions you install, each run in a fresh process inside Orvlet's macOS sandbox: no network, no other programs, and no files except the extension's own folders. Only a supported API subset exists (commands, the active document and its edits, settings defaults, messages, output channels and the status bar); this is not VS Code compatibility. You review each package and its license before installing, enable it yourself, and nothing is written to your file until you choose Write to file."
    >
      <div className="flex flex-col gap-3 px-4" data-testid="foreign-extensions">
        {list?.unavailableReason ? (
          <p className="text-ui-sm text-foreground" data-testid="foreign-ext-run-unavailable">
            {list.unavailableReason}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <form
            className="flex min-w-0 flex-1 gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!service?.searchOpenVsxExtensions || !query.trim()) return;
              const search = service.searchOpenVsxExtensions;
              void act("search", async () => {
                setResults(await search({ query }));
              });
            }}
          >
            <input
              className={`${fieldClass} flex-1`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search Open VSX extensions"
              aria-label="Search Open VSX extensions"
              data-testid="foreign-ext-search-input"
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy !== null || !query.trim()} data-testid="foreign-ext-search">
              <Search className="size-4" />
              Search
            </Button>
          </form>
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null || !service?.reviewForeignExtensionFile}
            data-testid="foreign-ext-review-file"
            onClick={() =>
              void act("review-file", async () => {
                const path = await pickFile();
                if (!path || !service?.reviewForeignExtensionFile) return;
                showReview(await service.reviewForeignExtensionFile({ path }));
              })
            }
          >
            <FileInput className="size-4" />
            Review a .vsix file…
          </Button>
        </div>
        <p className="text-ui-sm text-foreground-subtle">
          Searching sends your search text to open-vsx.org. Review downloads that one package to memory on this computer;
          nothing is installed until you accept its license and choose Install.
        </p>
        {error ? (
          <p className="text-ui-sm text-destructive" data-testid="foreign-ext-error">
            {error}
          </p>
        ) : null}
        {status ? (
          <p className="text-ui-sm text-foreground" data-testid="foreign-ext-status">
            {status}
          </p>
        ) : null}

        {results ? (
          <ul className="flex flex-col gap-1" data-testid="foreign-ext-results">
            {results.listings.map((listing) => (
              <li
                key={`${listing.namespace}.${listing.name}`}
                className="flex items-start justify-between gap-2 rounded-md border border-border px-2 py-1"
                data-testid="foreign-ext-result"
                data-foreign-ext-id={`${listing.namespace}.${listing.name}`}
              >
                <span className="min-w-0 text-ui-sm">
                  <span className="block font-medium text-foreground">
                    {listing.displayName ?? listing.name}
                    <span className="text-foreground-subtle">
                      {" "}
                      · {listing.namespace}.{listing.name} {listing.version}
                      {listing.verified ? " · Publisher verified by Open VSX" : ""}
                      {listing.deprecated ? " · Deprecated" : ""}
                    </span>
                  </span>
                  {listing.description ? <span className="block text-foreground-subtle">{listing.description}</span> : null}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  data-testid="foreign-ext-review"
                  onClick={() =>
                    void act(`review:${listing.namespace}.${listing.name}`, async () => {
                      if (!service?.reviewOpenVsxExtension) return;
                      showReview(await service.reviewOpenVsxExtension({ namespace: listing.namespace, name: listing.name }));
                    })
                  }
                >
                  Review
                </Button>
              </li>
            ))}
          </ul>
        ) : null}

        {review ? (
          <ReviewCard
            review={review}
            consent={consent}
            busy={busy !== null}
            onConsent={setConsent}
            onCancel={() => setReview(null)}
            onInstall={() =>
              void act("install", async () => {
                if (!service?.installForeignExtension) return;
                const installed = await service.installForeignExtension({ stagingId: review.stagingId, acceptedConsentText: review.consentText });
                setReview(null);
                setStatus(`Installed ${installed.id} ${installed.version}. It is off until you enable it.`);
                await refresh();
              })
            }
          />
        ) : null}

        {list && list.extensions.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="foreign-ext-empty">
            No VS Code extensions installed.
          </p>
        ) : null}
        {list?.extensions.map((extension) => (
          <InstalledCard
            key={extension.id}
            extension={extension}
            busy={busy !== null}
            runAvailable={!list.unavailableReason}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            service={service}
            pickFile={pickFile}
            onError={setError}
            onChanged={refresh}
          />
        ))}
      </div>
    </SettingsSubsection>
  );
}
