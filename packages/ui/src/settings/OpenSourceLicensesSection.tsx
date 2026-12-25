// Settings → About → Open source licenses (specs/open-source-licenses.md, row 3130): the third-party
// packages named in the generated notices that ship with the app, with search and the full notice
// text of one entry. Read from a local file by Main; nothing is fetched.
import { useEffect, useMemo, useState } from "react";
import {
  searchLicenseEntries,
  type OpenSourceLicenseDetail,
  type OpenSourceLicenseEntry,
} from "@orvlet/shared/open-source-licenses";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export const TID_OPEN_SOURCE_LICENSES = "settings-open-source-licenses";
const VISIBLE_LIMIT = 200;

export function OpenSourceLicensesSection() {
  const platform = useOptionalPlatform();
  const [entries, setEntries] = useState<OpenSourceLicenseEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<OpenSourceLicenseEntry | null>(null);
  const [detail, setDetail] = useState<OpenSourceLicenseDetail | null | undefined>(undefined);

  useEffect(() => {
    if (!platform?.listOpenSourceLicenses) return undefined;
    let disposed = false;
    platform
      .listOpenSourceLicenses()
      .then((list) => {
        if (!disposed) setEntries(list.entries);
      })
      .catch((error: unknown) => {
        logger.warn("[open-source-licenses] reading failed", error);
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, [platform]);

  useEffect(() => {
    if (!selected || !platform?.getOpenSourceLicenseDetail) return undefined;
    let disposed = false;
    setDetail(undefined);
    platform
      .getOpenSourceLicenseDetail(selected.id)
      .then((next) => {
        if (!disposed) setDetail(next);
      })
      .catch(() => {
        if (!disposed) setDetail(null);
      });
    return () => {
      disposed = true;
    };
  }, [platform, selected]);

  const matches = useMemo(() => searchLicenseEntries(entries ?? [], query), [entries, query]);
  if (!platform?.listOpenSourceLicenses) return null;

  if (selected) {
    return (
      <div className="min-w-0 space-y-3" data-testid={TID_OPEN_SOURCE_LICENSES}>
        <Button variant="outline" size="sm" onClick={() => setSelected(null)} data-testid="settings-open-source-licenses-back">
          Back to the list
        </Button>
        <h3 className="text-ui-lg font-medium text-foreground" data-testid="settings-open-source-licenses-title">
          {selected.name}
          {selected.version ? ` ${selected.version}` : ""}
        </h3>
        <p className="text-ui-sm text-foreground-subtle">
          {selected.license} · {selected.component}
        </p>
        {detail === undefined ? (
          <p className="text-ui-base text-foreground-subtle">Loading the notice…</p>
        ) : detail === null || detail.notices.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle">This entry has no notice text in the bundled file.</p>
        ) : (
          detail.notices.map((notice, index) => (
            <div key={`${notice.source}-${index}`} className="space-y-1">
              <p className="text-ui-sm text-foreground-subtle">{notice.source}</p>
              <pre
                className="max-h-96 overflow-auto rounded-xl border border-border bg-card px-4 py-3 text-ui-sm whitespace-pre-wrap select-text"
                data-testid="settings-open-source-licenses-text"
              >
                {notice.text}
              </pre>
            </div>
          ))
        )}
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-3" data-testid={TID_OPEN_SOURCE_LICENSES}>
      <div>
        <h3 className="text-ui-lg font-medium text-foreground">Open source licenses</h3>
        <p className="mt-1 text-ui-sm leading-5 text-foreground-subtle">
          The third-party packages included in this app, from the notices that ship with it. Nothing is fetched.
        </p>
      </div>
      {failed ? (
        <p className="text-ui-base text-destructive" role="alert">
          The licenses could not be read.
        </p>
      ) : null}
      <Input
        aria-label="Search open source licenses"
        placeholder="Search by name, version or license"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        data-testid="settings-open-source-licenses-search"
      />
      {entries ? (
        <>
          <p className="text-ui-sm text-foreground-subtle" data-testid="settings-open-source-licenses-count">
            {matches.length} of {entries.length}
          </p>
          <ul className="max-h-96 divide-y divide-border overflow-auto rounded-xl border border-border bg-card">
            {matches.slice(0, VISIBLE_LIMIT).map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className="flex w-full items-baseline justify-between gap-3 px-4 py-2 text-left text-ui-base hover:bg-muted"
                  onClick={() => setSelected(entry)}
                  data-testid="settings-open-source-licenses-row"
                >
                  <span className="min-w-0 break-all">
                    {entry.name}
                    {entry.version ? <span className="text-foreground-subtle"> {entry.version}</span> : null}
                  </span>
                  <span className="shrink-0 text-ui-sm text-foreground-subtle">
                    {entry.license} · {entry.component}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {matches.length > VISIBLE_LIMIT ? (
            <p className="text-ui-sm text-foreground-subtle">Showing the first {VISIBLE_LIMIT}. Search to narrow the list.</p>
          ) : null}
        </>
      ) : failed ? null : (
        <p className="text-ui-base text-foreground-subtle">Loading…</p>
      )}
    </div>
  );
}
