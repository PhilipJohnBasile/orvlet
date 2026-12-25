// A small comment field used wherever a review comment is added (specs/review-feedback.md), with
// on-device dictation where the desktop offers voice input (specs/voice-input.md, "Comment fields").
import { useId, useRef, useState } from "react";
import { REVIEW_COMMENT_BODY_MAX_CHARS } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useDictation, type VoiceDictationPlatform } from "@/hooks/useDictation.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useTextareaDictationTarget } from "@/hooks/useTextareaDictationTarget.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { isDictationProblem } from "@/lib/dictationState.js";
import { DictationButton, DictationProblemNotice } from "@/voice/DictationControls.js";

export function ReviewCommentForm({
  quote,
  initialBody = "",
  saveLabel = "Save comment",
  onSave,
  onCancel,
}: {
  /** The anchored text, shown above the field ("" for a whole artifact). */
  quote?: string;
  initialBody?: string;
  saveLabel?: string;
  /** Resolves true when stored; the field keeps its text otherwise. */
  onSave: (body: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const fieldId = useId();
  const [body, setBody] = useState(initialBody);
  const [saving, setSaving] = useState(false);
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const formRef = useRef<HTMLDivElement | null>(null);
  const platform = useOptionalPlatform();
  const voice: VoiceDictationPlatform | null =
    platform?.startVoiceDictation && isAppleKeyboardPlatform() ? platform : null;
  const dictationTarget = useTextareaDictationTarget(fieldRef, setBody, REVIEW_COMMENT_BODY_MAX_CHARS);
  const dictation = useDictation({ platform: voice, target: dictationTarget, containerRef: formRef });
  const save = async () => {
    const text = body.trim();
    if (!text || saving) return;
    // A dictation still running would keep writing into the saved field.
    dictation.cancel();
    setSaving(true);
    const ok = await onSave(text);
    setSaving(false);
    if (ok) setBody("");
  };
  return (
    <div
      ref={formRef}
      className="space-y-1.5 rounded-lg border border-border bg-popover p-2 shadow-xs"
      data-testid="review-comment-form"
    >
      {quote ? (
        <blockquote className="line-clamp-3 border-l-2 border-border pl-2 text-ui-sm text-foreground-subtle">{quote}</blockquote>
      ) : null}
      <label htmlFor={fieldId} className="sr-only">
        Comment
      </label>
      <Textarea
        id={fieldId}
        ref={fieldRef}
        autoFocus
        value={body}
        maxLength={REVIEW_COMMENT_BODY_MAX_CHARS}
        placeholder="What should change?"
        data-testid="review-comment-field"
        className="min-h-16 text-ui-base"
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void save();
          }
        }}
      />
      {dictation.available && isDictationProblem(dictation.state.phase) ? (
        <DictationProblemNotice dictation={dictation} className="text-ui-sm" />
      ) : null}
      <div className="flex items-center justify-end gap-1.5">
        {dictation.available ? (
          <span className="mr-auto inline-flex">
            <DictationButton
              dictation={dictation}
              showProblemPopover={false}
              disabled={saving}
              testId="review-comment-dictation"
            />
          </span>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => {
            dictation.cancel();
            onCancel();
          }}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!body.trim() || saving}
          aria-busy={saving || undefined}
          data-testid="review-comment-save"
          onClick={() => void save()}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}
