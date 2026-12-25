/**
 * Composer entry for Design mode (specs/design-mode.md, row 2888b). Visible on a desktop that can render the design
 * canvas. In an open task, pressing it seeds "/design " in the composer for the user to finish; it never sends
 * anything itself. In a draft it is shown disabled with its reason, because `/design <brief>` needs a task.
 */
import { memo } from "react";
import { PaletteIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** The text the Design entry puts in the composer; keeps anything already typed after it. */
export function seedDesignCommand(current: string): string {
  const trimmed = current.trim();
  if (/^\/design(\s|$)/iu.test(trimmed)) return current;
  return trimmed ? `/design ${trimmed}` : "/design ";
}

function V4ComposerDesignEntryImpl(props: { sessionId?: string | null; disabled?: boolean; onSeed: () => void }) {
  const opener = useArtifactOpener();
  const { intl } = useOrvletIntl();
  if (!opener?.available || opener.remote) return null;
  const draft = !props.sessionId;
  return (
    <ControlHintTooltip
      title={
        draft
          ? intl.formatMessage({ id: "composer.design.draftReason" })
          : "Design: describe a screen or deck and the agent drafts it in the canvas beside the chat."
      }
    >
      <Button
        type="button"
        variant="ghost"
        size="default"
        disabled={draft || props.disabled}
        {...(draft ? { title: intl.formatMessage({ id: "composer.design.draftReason" }), "data-design-entry-draft": "true" } : {})}
        data-testid="v4-composer-design-entry"
        data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.designEntry}
        aria-label="Design"
        onClick={props.onSeed}
        className="group/design h-7 w-fit justify-center gap-1 rounded-lg px-1.5 py-1.5 text-ui-base"
      >
        <PaletteIcon className="size-4 shrink-0" aria-hidden />
        <span className="hidden whitespace-nowrap @xl/composer:inline-flex group-data-[composer-compact=true]/design:hidden">
          Design
        </span>
      </Button>
    </ControlHintTooltip>
  );
}

export const V4ComposerDesignEntry = memo(V4ComposerDesignEntryImpl);
