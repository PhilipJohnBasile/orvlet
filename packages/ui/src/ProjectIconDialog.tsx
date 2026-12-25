// Project icon dialog (specs/sidebar-organization.md, row 3039): choose an emoji, a coloured
// monogram or a small image. Presentation only; the folder and identity are untouched.
import { useRef, useState } from "react";
import type { ProjectIconSetting } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { ProjectIconView } from "@/ProjectIconView.js";
import { PROJECT_EMOJI_CHOICES, PROJECT_ICON_IMAGE_EDGE, PROJECT_MONOGRAM_COLORS } from "@/lib/projectPrefs.js";

interface IconIntl {
  formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
}

const MAX_DATA_URL_CHARS = 24_000;

/** Scales a picked image so its longest edge is PROJECT_ICON_IMAGE_EDGE and returns a small data URL. */
export async function imageFileToIconDataUrl(file: File): Promise<string | null> {
  if (!/^image\/(?:png|jpeg|webp|gif)$/u.test(file.type)) return null;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return null;
  const scale = Math.min(1, PROJECT_ICON_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  for (const [type, quality] of [["image/png", undefined], ["image/jpeg", 0.8], ["image/jpeg", 0.5]] as const) {
    const url = canvas.toDataURL(type, quality);
    if (url.length <= MAX_DATA_URL_CHARS) return url;
  }
  return null;
}

export function ProjectIconDialog({
  open,
  displayName,
  current,
  intl,
  onOpenChange,
  onChoose,
}: {
  open: boolean;
  displayName: string;
  current: ProjectIconSetting | null;
  intl: IconIntl;
  onOpenChange: (open: boolean) => void;
  /** null restores the default folder icon. */
  onChoose: (icon: ProjectIconSetting | null) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [custom, setCustom] = useState("");
  const [error, setError] = useState(false);
  const choose = (icon: ProjectIconSetting | null) => {
    setError(false);
    onChoose(icon);
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-2xl p-0" data-testid="project-icon-dialog">
        <div className="flex flex-col gap-5 p-6">
          <DialogHeader className="space-y-2">
            <DialogTitle>{intl.formatMessage({ id: "workspaceSidebar.projectIconTitle" })}</DialogTitle>
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "workspaceSidebar.projectIconHelp" })}
            </p>
          </DialogHeader>
          <section className="flex flex-col gap-2">
            <h3 className="text-ui-sm font-medium">{intl.formatMessage({ id: "workspaceSidebar.projectIconEmoji" })}</h3>
            <div className="flex flex-wrap gap-1">
              {PROJECT_EMOJI_CHOICES.map((emoji) => (
                <Button
                  key={emoji}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="project-icon-emoji"
                  aria-label={emoji}
                  aria-pressed={current?.kind === "emoji" && current.value === emoji}
                  onClick={() => choose({ kind: "emoji", value: emoji })}
                >
                  {emoji}
                </Button>
              ))}
            </div>
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const value = custom.trim();
                if (value && [...value].length <= 8 && !/[\p{L}\p{N}\s]/u.test(value)) {
                  choose({ kind: "emoji", value });
                }
              }}
            >
              <Input
                value={custom}
                maxLength={16}
                data-testid="project-icon-emoji-custom"
                aria-label={intl.formatMessage({ id: "workspaceSidebar.projectIconEmojiCustom" })}
                placeholder={intl.formatMessage({ id: "workspaceSidebar.projectIconEmojiCustom" })}
                onChange={(event) => setCustom(event.target.value)}
              />
            </form>
          </section>
          <section className="flex flex-col gap-2">
            <h3 className="text-ui-sm font-medium">{intl.formatMessage({ id: "workspaceSidebar.projectIconMonogram" })}</h3>
            <div className="flex flex-wrap gap-1">
              {PROJECT_MONOGRAM_COLORS.map((color) => (
                <Button
                  key={color}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="project-icon-monogram"
                  data-color={color}
                  aria-label={`${intl.formatMessage({ id: "workspaceSidebar.projectIconMonogram" })} ${color}`}
                  aria-pressed={current?.kind === "monogram" && current.color === color}
                  onClick={() => choose({ kind: "monogram", color })}
                >
                  <ProjectIconView icon={{ kind: "monogram", color }} displayName={displayName} />
                </Button>
              ))}
            </div>
          </section>
          <section className="flex flex-col gap-2">
            <h3 className="text-ui-sm font-medium">{intl.formatMessage({ id: "workspaceSidebar.projectIconImage" })}</h3>
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="hidden"
              data-testid="project-icon-image-input"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (!file) return;
                void imageFileToIconDataUrl(file).then((dataUrl) => {
                  if (dataUrl) choose({ kind: "image", dataUrl });
                  else setError(true);
                });
              }}
            />
            <div className="flex items-center gap-2">
              <Button type="button" variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
                {intl.formatMessage({ id: "workspaceSidebar.projectIconImageChoose" })}
              </Button>
              {error ? (
                <span role="alert" className="text-ui-sm text-destructive-foreground">
                  {intl.formatMessage({ id: "workspaceSidebar.projectIconImageFailed" })}
                </span>
              ) : null}
            </div>
          </section>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" data-testid="project-icon-remove" onClick={() => choose(null)}>
              {intl.formatMessage({ id: "workspaceSidebar.projectIconRemove" })}
            </Button>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
