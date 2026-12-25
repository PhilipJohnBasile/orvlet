import { ArrowRight } from "lucide-react";
import type { OrvletPluginInfo } from "@orvlet/shared";

/**
 * The starter prompts an installed, enabled plugin declares in its manifest
 * (specs/plugin-starter-prompts.md). None for a disabled or policy-blocked plugin.
 */
export function visiblePluginStarterPrompts(info: OrvletPluginInfo | undefined): string[] {
  if (!info || !info.enabled || info.managedBlockReason || info.packageStatus === "missing") return [];
  return (info.starterPrompts ?? []).slice(0, 6);
}

/** "Starter prompts": choosing one opens a new task with the text in the composer, unsent. */
export function PluginStarterPromptsSection({
  info,
  onStartPrompt,
}: {
  info: OrvletPluginInfo | undefined;
  onStartPrompt?: (prompt: string) => void;
}) {
  const prompts = visiblePluginStarterPrompts(info);
  if (prompts.length === 0 || !onStartPrompt) return null;
  return (
    <section className="space-y-2" data-testid="plugin-starter-prompts" aria-labelledby="plugin-starter-prompts-title">
      <h3 id="plugin-starter-prompts-title" className="text-ui-base font-medium text-foreground">
        Starter prompts
      </h3>
      <p className="text-ui-sm text-foreground-subtle">Opens a new task with the prompt ready to review; nothing is sent.</p>
      <ul className="space-y-1.5">
        {prompts.map((prompt) => (
          <li key={prompt}>
            <button
              type="button"
              data-testid="plugin-starter-prompt"
              className="flex w-full items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2 text-left text-ui-base text-foreground transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              onClick={() => onStartPrompt(prompt)}
            >
              <span className="min-w-0 whitespace-normal">{prompt}</span>
              <ArrowRight className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
