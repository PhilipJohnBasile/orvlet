// Inline composer-anchored clarification overlay & masked secret prompt card (Wave 11D #17).
// Secrets are strictly held in ephemeral component state and cleared immediately on submit/cancel.
import { memo, useCallback, useState, type FormEvent } from "react";
import { EyeIcon, EyeOffIcon, HelpCircleIcon, KeyRoundIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  useInlineComposerPromptStore,
  type InlineClarifyPrompt,
  type InlineSecretPrompt,
} from "@/v4/composer/inlineComposerPromptStore.js";

const InlineClarifyCard = memo(function InlineClarifyCard({
  prompt,
  onClose,
}: {
  prompt: InlineClarifyPrompt;
  onClose: () => void;
}) {
  const [customAnswer, setCustomAnswer] = useState("");

  const pick = (answer: string) => {
    const trimmed = answer.trim();
    if (!trimmed) return;
    prompt.onResolve(trimmed);
    onClose();
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    pick(customAnswer);
  };

  return (
    <div
      role="region"
      aria-label="Clarification prompt"
      data-testid="inline-clarify-overlay"
      className="mb-2 w-full rounded-xl border border-border-hover bg-card px-3.5 py-3 shadow-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <HelpCircleIcon className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-ui-sm font-medium text-foreground">{prompt.question}</p>
            {prompt.detail ? (
              <p className="mt-0.5 text-ui-xs text-foreground-subtle">{prompt.detail}</p>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          aria-label="Dismiss clarification"
          onClick={() => {
            prompt.onDismiss?.();
            onClose();
          }}
          className="rounded-md p-1 text-foreground-subtle hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      {prompt.options.length > 0 ? (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {prompt.options.map((option) => (
            <button
              key={option.id}
              type="button"
              data-testid={`inline-clarify-option-${option.id}`}
              onClick={() => pick(option.label)}
              className="rounded-lg border border-border bg-surface/80 px-2.5 py-1.5 text-left text-ui-xs text-foreground transition-colors hover:border-brand/50 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="font-medium">{option.label}</span>
              {option.description ? (
                <span className="ml-1.5 text-foreground-subtle">{option.description}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}

      {prompt.allowCustomAnswer !== false ? (
        <form onSubmit={handleSubmit} className="mt-2.5 flex items-center gap-2">
          <Input
            value={customAnswer}
            onChange={(event) => setCustomAnswer(event.target.value)}
            placeholder="Or type a custom answer…"
            aria-label="Custom clarification answer"
            className="h-8 text-ui-xs"
            data-testid="inline-clarify-custom-input"
          />
          <Button
            type="submit"
            size="sm"
            disabled={!customAnswer.trim()}
            data-testid="inline-clarify-submit"
          >
            Answer
          </Button>
        </form>
      ) : null}
    </div>
  );
});

const InlineSecretCard = memo(function InlineSecretCard({
  prompt,
  onClose,
}: {
  prompt: InlineSecretPrompt;
  onClose: () => void;
}) {
  const [secretValue, setSecretValue] = useState("");
  const [revealed, setRevealed] = useState(false);

  const handleCancel = () => {
    setSecretValue("");
    prompt.onCancel?.();
    onClose();
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = secretValue.trim();
    if (!trimmed) return;
    setSecretValue("");
    prompt.onSubmit(trimmed);
    onClose();
  };

  return (
    <form
      onSubmit={handleSubmit}
      aria-label="Secret input prompt"
      data-testid="inline-secret-prompt-card"
      className="mb-2 w-full rounded-xl border border-warning/40 bg-card px-3.5 py-3 shadow-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <KeyRoundIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="text-ui-sm font-medium text-foreground">{prompt.title}</p>
              <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle">
                {prompt.secretName}
              </code>
            </div>
            <p className="mt-0.5 text-ui-xs text-foreground-subtle">
              {prompt.description ?? "Used for this session only and never written to disk or logs."}
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label="Cancel secret prompt"
          onClick={handleCancel}
          className="rounded-md p-1 text-foreground-subtle hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-2.5 flex items-center gap-2">
        <div className="relative flex-1">
          <Input
            type={revealed ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
            value={secretValue}
            onChange={(event) => setSecretValue(event.target.value)}
            placeholder={prompt.placeholder ?? `Enter ${prompt.secretName}`}
            aria-label={prompt.secretName}
            className="h-8 pr-8 font-mono text-ui-xs"
            data-testid="inline-secret-input"
          />
          <button
            type="button"
            aria-label={revealed ? "Hide value" : "Show value"}
            onClick={() => setRevealed((prev) => !prev)}
            className="absolute right-2 top-1/2 -translate-y-1/2 text-foreground-subtle hover:text-foreground"
          >
            {revealed ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
          </button>
        </div>
        <Button type="button" size="sm" variant="ghost" onClick={handleCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={!secretValue.trim()}
          data-testid="inline-secret-submit"
        >
          Provide
        </Button>
      </div>
    </form>
  );
});

export interface InlineComposerPromptHostProps {
  sessionKey: string;
}

function InlineComposerPromptHostImpl({ sessionKey }: InlineComposerPromptHostProps) {
  const prompt = useInlineComposerPromptStore(
    (state) => state.promptsBySession[sessionKey] ?? state.promptsBySession["*"] ?? null,
  );
  const dismissPrompt = useInlineComposerPromptStore((state) => state.dismissPrompt);
  const promptSessionKey = prompt?.sessionKey;
  const promptId = prompt?.id;
  const close = useCallback(() => {
    if (promptSessionKey && promptId) {
      dismissPrompt(promptSessionKey, promptId);
    }
  }, [dismissPrompt, promptId, promptSessionKey]);

  if (!prompt) return null;

  if (prompt.kind === "clarify") {
    return <InlineClarifyCard prompt={prompt} onClose={close} />;
  }
  return <InlineSecretCard prompt={prompt} onClose={close} />;
}

export const InlineComposerPromptHost = memo(InlineComposerPromptHostImpl);
