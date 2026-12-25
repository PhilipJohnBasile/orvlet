// The single-card welcome of the new layout (specs/ui-redesign.md, row P1-1): the privacy sentence, one primary
// button, and the other first-run routes under a closed "More options" disclosure (calm retune, 2026-12-13).
// The row 2432 setup profile is chosen only on the Train tab's Install profile card; this card neither reads nor writes it.
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.js";
import { OrvletAppIcon } from "@/components/ui/OrvletLogo.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalOrvletIntl } from "@/i18n/IntlProvider.js";
import visualQuietMessages from "@/i18n/locales/en-US-visual-quiet.js";

export const WELCOME_PRIVACY_LINE = visualQuietMessages["welcome.card.privacy"]!;

function useWelcomeText(): (id: string) => string {
  const intl = useOptionalOrvletIntl()?.intl;
  return (id) => (intl ? intl.formatMessage({ id }) : (visualQuietMessages[id] ?? id));
}

const optionRowClass = "h-9 w-full justify-start px-3 text-left text-ui-base font-normal";

export function WelcomeCard(props: {
  onContinue: () => void;
  onImport: () => void;
  onApiKey: () => void;
  /** Row 3197: agent readiness and project discovery from Claude Code, Codex and Pi histories. */
  onSetupAgents?: (() => void) | undefined;
  onTailor?: (() => void) | undefined;
  /** Whether local Python training setup is supported in this host (false in OrvletMac WKWebView / web). */
  trainingAvailable?: boolean | undefined;
}) {
  const text = useWelcomeText();
  const [moreOpen, setMoreOpen] = useState(false);
  return (
    <div className="flex flex-col items-center gap-4 px-8 py-8 text-center" data-testid="welcome-card">
      <div role="img" aria-label="Orvlet" className="inline-flex">
        <OrvletAppIcon className="size-10 ring-1 ring-card-border" />
      </div>
      <h2 className="text-ui-xl font-semibold text-foreground">{text("welcome.card.title")}</h2>
      <p className="max-w-[44ch] text-center text-ui-base text-foreground-subtle" data-testid="welcome-privacy-line">
        {text("welcome.card.privacy")}
      </p>
      <Button type="button" size="lg" className="mt-2 h-9 w-full text-ui-base" onClick={props.onContinue} data-testid="welcome-continue">
        {text("welcome.card.getStarted")}
      </Button>
      <Collapsible open={moreOpen} onOpenChange={setMoreOpen} className="w-full">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost-muted" className="mx-auto" data-testid="welcome-more-options">
            {text("welcome.card.moreOptions")}
            <ChevronDownIcon aria-hidden="true" className={cn("size-4 transition-transform", moreOpen && "rotate-180")} />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-2 flex flex-col gap-0.5" data-testid="welcome-more-options-list">
            {props.onSetupAgents ? (
              <Button type="button" variant="ghost" className={optionRowClass} onClick={props.onSetupAgents} data-testid="welcome-setup-agents">
                {text("welcome.card.setupAgents")}
              </Button>
            ) : null}
            <Button type="button" variant="ghost" className={optionRowClass} onClick={props.onImport} data-testid="welcome-import">
              {text("welcome.card.import")}
            </Button>
            {props.onTailor ? (
              <Button type="button" variant="ghost" className={optionRowClass} onClick={props.onTailor} data-testid="welcome-tailor">
                {text("welcome.card.tailor")}
              </Button>
            ) : null}
            <Button type="button" variant="ghost" className={optionRowClass} onClick={props.onApiKey} data-testid="welcome-api-key">
              {text("welcome.card.apiKey")}
            </Button>
          </div>
        </CollapsibleContent>
      </Collapsible>
      {props.trainingAvailable !== false ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="welcome-training-note">
          {text("welcome.card.trainingNote")}
        </p>
      ) : null}
    </div>
  );
}
