// "Ask about this video" in the browser pane menu (row 1822): on a YouTube video page, reads the
// video's captions from the page and puts them in the composer as quoted data, so the user can ask a
// question and the answer is grounded in the transcript. Nothing is sent until the user sends it.
import { VideoIcon } from "lucide-react";
import { isYouTubeVideoUrl } from "@orvlet/shared";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function AskAboutVideoMenuItem({ url, disabled, onAsk }: { url: string; disabled: boolean; onAsk: () => void }) {
  const { intl } = useOrvletIntl();
  if (!isYouTubeVideoUrl(url)) return null;
  return (
    <DropdownMenuItem data-testid="browser-menu-ask-video" disabled={disabled} onSelect={onAsk}>
      <VideoIcon className="size-4" />
      <span>{intl.formatMessage({ id: "browser.menu.askVideo" })}</span>
    </DropdownMenuItem>
  );
}
