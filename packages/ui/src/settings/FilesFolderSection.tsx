// Settings → Files folder (specs/files-folder.md, row 2517): where the app writes agent-generated
// files, a folder picker, a reset to the default, and the folder's files listed in place.
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import { useFilesFolder } from "@/hooks/useFilesFolder.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

export const TID_FILES_FOLDER_SECTION = "settings-files-folder";
export const TID_FILES_FOLDER_PATH = "settings-files-folder-path";
export const TID_FILES_FOLDER_CHOOSE = "settings-files-folder-choose";
export const TID_FILES_FOLDER_RESET = "settings-files-folder-reset";
export const TID_FILES_FOLDER_REVEAL = "settings-files-folder-reveal";
export const TID_FILES_FOLDER_REFRESH = "settings-files-folder-refresh";
export const TID_FILES_FOLDER_LIST = "settings-files-folder-list";
export const TID_FILES_FOLDER_ROW = "settings-files-folder-row";
export const TID_FILES_FOLDER_EMPTY = "settings-files-folder-empty";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
  return `${Math.round(bytes / (1024 * 1024 * 102.4)) / 10} GB`;
}

export function FilesFolderSection() {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const folder = useFilesFolder();
  const fileCount = folder.listing?.files.length ?? 0;

  return (
    <section className="min-w-0 space-y-4" data-testid={TID_FILES_FOLDER_SECTION}>
      <p className="text-ui-base leading-6 text-foreground-subtle">
        {intl.formatMessage({ id: "settings.filesFolder.description" })}
      </p>
      <div className="min-w-0 space-y-3 rounded-xl bg-surface p-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-ui-sm font-medium">
            {intl.formatMessage({ id: "settings.filesFolder.location" })}
          </span>
          <span
            className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground-subtle"
            data-testid={TID_FILES_FOLDER_PATH}
            title={folder.listing?.folder}
          >
            {folder.listing?.folder ??
              (folder.status === "loading"
                ? intl.formatMessage({ id: "settings.filesFolder.loading" })
                : "—")}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid={TID_FILES_FOLDER_CHOOSE}
            onClick={() => void folder.choose()}
          >
            {intl.formatMessage({ id: "settings.filesFolder.choose" })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!folder.setting}
            data-testid={TID_FILES_FOLDER_RESET}
            onClick={() => void folder.reset()}
          >
            {intl.formatMessage({ id: "settings.filesFolder.reset" })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!folder.listing}
            data-testid={TID_FILES_FOLDER_REVEAL}
            onClick={() => void folder.reveal()}
          >
            {intl.formatMessage({ id: "settings.filesFolder.reveal" })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid={TID_FILES_FOLDER_REFRESH}
            onClick={() => void folder.refresh()}
          >
            {intl.formatMessage({ id: "settings.filesFolder.refresh" })}
          </Button>
        </div>
        {folder.status === "unavailable" ? (
          <p className="text-ui-sm text-foreground-subtle" role="status">
            {intl.formatMessage({ id: "settings.filesFolder.unavailable" })}
          </p>
        ) : null}
        {folder.error ? (
          <p className="text-ui-sm text-destructive" role="status">
            {folder.error}
          </p>
        ) : null}
        {folder.listing ? (
          fileCount === 0 ? (
            <p
              className="text-ui-sm text-foreground-subtle"
              role="status"
              data-testid={TID_FILES_FOLDER_EMPTY}
            >
              {intl.formatMessage({ id: "settings.filesFolder.empty" })}
            </p>
          ) : (
            <div
              className="overflow-hidden rounded-lg border border-border/60"
              data-testid={TID_FILES_FOLDER_LIST}
            >
              {folder.listing.files.slice(0, 100).map((file) => (
                <div
                  key={file.path}
                  className="flex min-w-0 items-center gap-2 border-b border-border/40 px-3 py-2 last:border-b-0"
                  data-testid={TID_FILES_FOLDER_ROW}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-sm text-foreground">
                      {file.relativePath}
                    </span>
                    <span className="block text-ui-xs text-foreground-subtle">
                      {formatSize(file.size)} · {new Date(file.modifiedMs).toLocaleString()}
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid={`${TID_FILES_FOLDER_ROW}-open`}
                    onClick={() => void platform?.openExternalFile?.(file.path)}
                  >
                    {intl.formatMessage({ id: "settings.filesFolder.open" })}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void platform?.openInFileManager(file.path)}
                  >
                    {intl.formatMessage({ id: "settings.filesFolder.revealOne" })}
                  </Button>
                </div>
              ))}
            </div>
          )
        ) : null}
        <p className="text-ui-xs text-foreground-subtle">
          {intl.formatMessage({ id: "settings.filesFolder.hint" }, { count: fileCount })}
        </p>
      </div>
    </section>
  );
}
