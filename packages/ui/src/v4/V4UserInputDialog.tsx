import { memo, useCallback, useRef, useState } from "react";
import {
  TID_V4_USER_INPUT_DIALOG,
  TID_V4_USER_INPUT_OPTION,
  TID_V4_USER_INPUT_TEXT,
  testId,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { cn } from "@/components/lib/utils.js";
import { useApprovalKeyboardArming } from "@/hooks/useApprovalKeyboardArming.js";
import { ApprovalKeysPausedHint } from "@/ApprovalKeyGuard.js";
import { BlockedKindStatusBadge } from "@/BlockedKindStatusBadge.js";
import type { V4UserInputViewModel } from "@/v4/pendingInteractionAdapter.js";

interface V4UserInputDialogProps {
  model: V4UserInputViewModel;
  onSubmit: (answer: { optionId?: string; freeText?: string }) => void;
}

/** v4 userInput The smallest interacting window (cutting). */
function V4UserInputDialogImpl({ model, onSubmit }: V4UserInputDialogProps) {
  const [freeText, setFreeText] = useState("");
  // Enter and Space wait for the arming delay (specs/tool-approvals.md, "Keyboard arming after
  // focus changes"); clicks are immediate.
  const cardRef = useRef<HTMLDivElement | null>(null);
  const { armed: keysArmed, keysState } = useApprovalKeyboardArming(cardRef, model.interactionId);

  const handleOption = useCallback(
    (optionId: string) => {
      (() => onSubmit({ optionId }))();
    },
    [onSubmit],
  );

  const handleFreeTextSubmit = useCallback(() => {
    const trimmed = freeText.trim();
    if (!trimmed && model.freeText) return;
    onSubmit(model.freeText ? { freeText: trimmed } : { optionId: model.options[0]?.optionId });
  }, [freeText, model.freeText, model.options, onSubmit]);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
      data-testid={TID_V4_USER_INPUT_DIALOG}
    >
      <div
        ref={cardRef}
        data-approval-keys={keysState}
        className={cn(
          "w-full max-w-lg rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4 shadow-lg transition-opacity duration-150",
          !keysArmed && "opacity-80",
        )}
      >
        <div className="mb-2 flex items-center gap-2">
          <BlockedKindStatusBadge
            blockedKind={model.blockedKind}
            fallback={model.sensitive ? "credential" : "question"}
          />
        </div>
        <p className="mb-3 text-ui-base text-[var(--color-foreground)]">{model.prompt}</p>
        {model.options.length > 0 ? (
          <div className="mb-3 flex flex-col gap-2">
            {model.options.map((option) => (
              <Button
                key={option.optionId}
                type="button"
                variant="outline"
                data-testid={testId(TID_V4_USER_INPUT_OPTION, option.optionId)}
                onClick={() => handleOption(option.optionId)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        ) : null}
        {model.freeText ? (
          <div className="flex flex-col gap-2">
            <Input
              type={model.sensitive ? "password" : "text"}
              value={freeText}
              onChange={(event) => setFreeText(event.target.value)}
              data-testid={TID_V4_USER_INPUT_TEXT}
            />
            <Button type="button" onClick={handleFreeTextSubmit}>
              submitted
            </Button>
          </div>
        ) : null}
        <ApprovalKeysPausedHint paused={!keysArmed} className="mt-2" />
      </div>
    </div>
  );
}

export const V4UserInputDialog = memo(V4UserInputDialogImpl);
