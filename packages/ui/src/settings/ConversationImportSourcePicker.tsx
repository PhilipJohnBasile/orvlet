// The conversation import wizard's source choice (specs/conversation-import-wizard.md, sixth
// slice): Claude Code, Codex or ZCode (legacy snapshots and the current database) as a radio group. Every other tool has no source.
import type { ConversationImportSourceId } from "@orvlet/shared/claude-code-session-import-wizard";
import {
  CONVERSATION_IMPORT_SOURCES,
  CONVERSATION_IMPORT_SOURCE_LABELS,
} from "@orvlet/shared/conversation-import-sources";
import { Button } from "@/components/ui/button.js";

export function ConversationImportSourcePicker({
  value,
  disabled,
  onChange,
}: {
  value: ConversationImportSourceId;
  disabled: boolean;
  onChange: (next: ConversationImportSourceId) => void;
}) {
  return (
    <div
      className="flex flex-wrap gap-2"
      role="radiogroup"
      aria-label="Import from"
      data-testid="conversation-import-sources"
    >
      {CONVERSATION_IMPORT_SOURCES.map((id) => (
        <Button
          key={id}
          type="button"
          size="sm"
          role="radio"
          aria-checked={value === id}
          variant={value === id ? "selected" : "outline"}
          disabled={disabled}
          onClick={() => onChange(id)}
          data-testid={`conversation-import-source-${id}`}
        >
          {CONVERSATION_IMPORT_SOURCE_LABELS[id]}
        </Button>
      ))}
    </div>
  );
}
