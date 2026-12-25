// The composer's magic keyword chips (specs/magic-keywords.md): what each keyword in the draft
// will change for this message, with Ignore. The keyword list is owned by app settings; the ignored
// ids belong to the current draft and reset when it is sent or cleared.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SparklesIcon, XIcon } from "lucide-react";
import type { ModelSelectionView } from "@orvlet/services";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import { appendMagicKeywordInstructions, withoutReasoningEffects } from "@orvlet/shared/magic-keywords";
import {
  activeMagicKeywords,
  applyMagicKeywordsToSubmission,
  buildMagicKeywordChips,
  magicKeywordModelInfos,
  type MagicKeywordChip,
} from "@/v4/composer/magicKeywordChips.js";

export interface MagicKeywordControls {
  chips: MagicKeywordChip[];
  ignore: (keywordId: string) => void;
  /** Applies the keywords of `text` to a submission at send time. */
  apply: (submission: ComposerSubmissionConfig, text: string) => ComposerSubmissionConfig;
  /** The message text with the keywords' instructions added (visible in the message). */
  withInstructions: (text: string) => string;
  resetIgnored: () => void;
}

export function useMagicKeywords(input: {
  text: string;
  modelSelectionView: ModelSelectionView | null | undefined;
  previewSubmission: () => ComposerSubmissionConfig | null;
  disabled?: boolean;
}): MagicKeywordControls {
  const settings = useOptionalSettingsSnapshot();
  const configured = input.disabled ? undefined : settings?.magicKeywords;
  const reasoningOff = settings?.magicKeywordsReasoning === false;
  const keywords = useMemo(
    () => (configured && reasoningOff ? withoutReasoningEffects(configured) : configured),
    [configured, reasoningOff],
  );
  const [ignored, setIgnored] = useState<ReadonlySet<string>>(() => new Set());
  const models = useMemo(() => magicKeywordModelInfos(input.modelSelectionView), [input.modelSelectionView]);
  const matches = useMemo(() => activeMagicKeywords(input.text, keywords, ignored), [ignored, input.text, keywords]);
  const { previewSubmission } = input;
  const chips = useMemo(
    () => (matches.length > 0 ? buildMagicKeywordChips(matches, models, previewSubmission()?.modelSelection) : []),
    [matches, models, previewSubmission],
  );
  const stateRef = useRef({ keywords, ignored, models });
  stateRef.current = { keywords, ignored, models };
  const emptyDraft = input.text.trim().length === 0;
  useEffect(() => {
    if (emptyDraft) setIgnored((current) => (current.size === 0 ? current : new Set()));
  }, [emptyDraft]);
  const ignore = useCallback((keywordId: string) => {
    setIgnored((current) => new Set([...current, keywordId]));
  }, []);
  const apply = useCallback((submission: ComposerSubmissionConfig, text: string) => {
    const current = stateRef.current;
    return applyMagicKeywordsToSubmission(
      submission,
      activeMagicKeywords(text, current.keywords, current.ignored),
      current.models,
    );
  }, []);
  const withInstructions = useCallback((text: string) => {
    const current = stateRef.current;
    return appendMagicKeywordInstructions(text, activeMagicKeywords(text, current.keywords, current.ignored));
  }, []);
  const resetIgnored = useCallback(() => setIgnored(new Set()), []);
  return useMemo(
    () => ({ chips, ignore, apply, withInstructions, resetIgnored }),
    [apply, chips, ignore, resetIgnored, withInstructions],
  );
}

export function MagicKeywordChipRow({ controls }: { controls: MagicKeywordControls }) {
  if (controls.chips.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2" data-testid="magic-keyword-chips" aria-label="Magic keywords in this message">
      {controls.chips.map((chip) => (
        <span
          key={chip.keywordId}
          className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-ui-xs text-foreground"
          data-testid="magic-keyword-chip"
          title={chip.note ?? `${chip.word} → ${chip.effect}`}
        >
          <SparklesIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="truncate">
            <span className="font-medium">{chip.word}</span> → {chip.effect}
            {chip.note ? <span className="text-warning"> ({chip.note})</span> : null}
          </span>
          <button
            type="button"
            className="rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline focus-visible:outline-2"
            aria-label={`Ignore ${chip.word} for this message`}
            onClick={() => controls.ignore(chip.keywordId)}
          >
            <XIcon aria-hidden="true" className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}
