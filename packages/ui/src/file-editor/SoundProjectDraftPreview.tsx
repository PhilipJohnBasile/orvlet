import { useCallback, useState } from "react";
import type { IFileService } from "@orvlet/services";
import { base64ToBytes } from "@/components/MediaCredentialsBar.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isSoundProjectPath } from "@/lib/soundProjectPreview.js";
import { SoundProjectPreviewContent } from "@/previewPaneSoundContent.js";

export { isSoundProjectPath };

const MAX_ASSET_BYTES = 16 * 1024 * 1024;

/** A keyed, read-only projection of a `sound-project.json` draft; the editor draft stays the only text owner. */
export function SoundProjectDraftPreview({
  text,
  path,
  fileService,
}: {
  text: string;
  path: string;
  fileService: Partial<Pick<IFileService, "readMediaPreview">>;
}) {
  const { intl } = useOrvletIntl();
  const [enabled, setEnabled] = useState(false);
  const readBytes = useCallback(
    async (assetPath: string) => {
      if (!fileService.readMediaPreview) throw new Error(intl.formatMessage({ id: "soundPreview.noReader" }));
      const preview = await fileService.readMediaPreview({ path: assetPath, maxBytes: MAX_ASSET_BYTES });
      return base64ToBytes(preview.dataBase64);
    },
    [fileService, intl],
  );
  return (
    <section
      className={`flex shrink-0 flex-col border-t border-border ${enabled ? "h-[55%]" : ""}`}
      aria-label={intl.formatMessage({ id: "soundPreview.timeline" })}
      data-testid="file-editor-sound-preview"
    >
      <div className="flex items-center gap-2 p-2">
        <Button type="button" size="sm" variant="ghost" aria-pressed={enabled} onClick={() => setEnabled((value) => !value)} data-testid="file-editor-sound-preview-toggle">
          {enabled ? intl.formatMessage({ id: "soundPreview.hide" }) : intl.formatMessage({ id: "soundPreview.show" })}
        </Button>
        {enabled ? <span className="text-ui-xs text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.readOnly" })}</span> : null}
      </div>
      {enabled ? (
        <div className="min-h-0 flex-1">
          <SoundProjectPreviewContent
            content={text}
            path={path}
            readBytes={readBytes}
            fallback={<p role="status" className="p-3 text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "soundPreview.notAProject" })}</p>}
          />
        </div>
      ) : null}
    </section>
  );
}
