// The Chat style picker (specs/bot-rooms.md, slice 1e): chooses the Work chat skin. The
// view owns the choice and its storage; this is only the labelled control.
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import {
  parseWorkChatTheme,
  WORK_CHAT_THEMES,
  type WorkChatThemeId,
} from "@/work-chat/workChatThemes.js";

export function WorkChatThemePicker({
  value,
  onChange,
  compact = false,
}: {
  value: WorkChatThemeId;
  onChange: (id: WorkChatThemeId) => void;
  /** Side pane: the select alone, its label kept for assistive technology. */
  compact?: boolean;
}) {
  return (
    <div className="flex items-center gap-2 text-ui-sm" style={{ color: "var(--wc-muted)" }} title="Chat style">
      {compact ? null : <span>Chat style</span>}
      <Select value={value} onValueChange={(next) => onChange(parseWorkChatTheme(next))}>
        <SelectTrigger
          size="sm"
          className={compact ? "h-7 w-24 min-w-0 text-ui-sm" : "h-7 min-w-32 text-ui-sm"}
          style={{ borderColor: "var(--wc-border)", background: "var(--wc-bg)", color: "var(--wc-text)" }}
          data-testid="work-chat-theme-select"
          aria-label="Chat style"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {WORK_CHAT_THEMES.map((theme) => (
            <SelectItem key={theme.id} value={theme.id}>
              {theme.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
