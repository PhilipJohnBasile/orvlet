// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import type { CaptionProblem, EngineImageOptions } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { ImageStructuredCaptionForm } from "./ImageStructuredCaptionForm.js";

/** The prompt of an image run: a text box, or the JSON caption form for a model that reports a caption schema (row 2653). */
export function ImagePromptInput({ structured, captionForm, familyName, captionValue, onCaptionChange, captionProblems,
  onToggleMode, prompt, onPromptChange, disabled, onSubmit }: {
  structured: EngineImageOptions["structuredCaption"];
  captionForm: boolean;
  familyName?: string | undefined;
  captionValue: unknown;
  onCaptionChange: (value: unknown) => void;
  captionProblems: CaptionProblem[];
  onToggleMode: () => void;
  prompt: string;
  onPromptChange: (value: string) => void;
  disabled: boolean;
  onSubmit: () => void;
}) {
  return (
    <>
      {structured ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" data-testid="images-caption-mode" aria-pressed={captionForm}
            disabled={disabled} onClick={onToggleMode}>
            {captionForm ? "Write the prompt as text" : "Use the JSON caption form"}
          </Button>
          <p className="text-ui-xs text-foreground-subtle">
            {familyName ?? "This model"} takes a JSON caption. The form builds it and checks it against the model's schema before it is sent as the prompt.
          </p>
        </div>
      ) : null}
      {captionForm && structured ? (
        <ImageStructuredCaptionForm schema={structured.schema} value={captionValue} onChange={onCaptionChange}
          problems={captionProblems} disabled={disabled} />
      ) : (
        <div className="space-y-1">
          <p className="text-ui-sm text-foreground-subtle">Prompt</p>
          <Textarea
          disabled={disabled}
          value={prompt}
          onChange={(event) => onPromptChange(event.target.value)}
          placeholder="Describe the image: subject, setting, style, lighting"
          aria-label="Prompt"
          maxLength={4000}
          className="min-h-20"
          data-testid="images-prompt"
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) onSubmit();
          }}
          />
        </div>
      )}
    </>
  );
}
