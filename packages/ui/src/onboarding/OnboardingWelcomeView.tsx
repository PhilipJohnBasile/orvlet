import { ArrowRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { OrvletAppIcon } from "@/components/ui/OrvletLogo.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { OnboardingWelcomeAsciiVisual } from "@/onboarding/OnboardingWelcomeAsciiVisual.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";

export function OnboardingWelcomeView(props: { onStart: () => void; onOpenMigration: () => void; onOpenRuntime?: () => void }) {
  const { intl } = useOrvletIntl();
  const commandPaletteShortcut = useShortcutCommandLabel("openCommandCenter");
  // First-run tips (specs/onboarding.md); the palette tip follows the user's current binding.
  const tips = [
    ...(commandPaletteShortcut
      ? [
          intl.formatMessage(
            { id: "onboarding.tips.commandPalette" },
            { shortcut: commandPaletteShortcut },
          ),
        ]
      : []),
    intl.formatMessage({ id: "onboarding.tips.slash" }),
    intl.formatMessage({ id: "onboarding.tips.mention" }),
    intl.formatMessage({ id: "onboarding.tips.settings" }),
  ];

  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-1/2 flex-col px-8 py-8">
        <div className="space-y-6">
          <div className="inline-flex items-center rounded-full border border-border bg-background-alt px-3 py-1 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "onboarding.welcome.eyebrow" })}
          </div>

          <div className="space-y-2">
            <div role="img" aria-label="Orvlet" className="inline-flex">
              <OrvletAppIcon className="size-14 shadow-lg/20 ring-1 ring-white/10" />
            </div>
            <div className="text-ui-xl font-bold text-foreground">
              {intl.formatMessage({ id: "onboarding.welcome.title" })}
            </div>
          </div>
        </div>

        <div className="flex flex-1 items-center">
          <div className="w-full space-y-4">
            <Button
              type="button"
              size="lg"
              className="h-10 w-full justify-between text-ui-base"
              onClick={props.onStart}
            >
              {intl.formatMessage({ id: "onboarding.welcome.start" })}
              <ArrowRightIcon className="size-4" />
            </Button>
            {props.onOpenRuntime ? (
              <Button
                type="button"
                size="lg"
                variant="outline"
                className="h-10 w-full justify-between text-ui-base"
                onClick={props.onOpenRuntime}
              >
                Set up a local model
                <ArrowRightIcon className="size-4" />
              </Button>
            ) : null}
            <Button
              type="button"
              size="lg"
              variant="outline"
              className="h-10 w-full justify-between text-ui-base"
              onClick={props.onOpenMigration}
            >
              {intl.formatMessage({ id: "onboarding.welcome.migrate" })}
              <ArrowRightIcon className="size-4" />
            </Button>
          </div>
        </div>

        <section
          aria-label={intl.formatMessage({ id: "onboarding.tips.title" })}
          className="space-y-2 pt-6"
        >
          <div className="text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "onboarding.tips.title" })}
          </div>
          <ul className="list-disc space-y-1 pl-5 text-ui-base leading-6 text-foreground-subtle">
            {tips.map((tip) => (
              <li key={tip}>{tip}</li>
            ))}
          </ul>
        </section>

        <div className="pt-4 text-ui-base leading-6 text-foreground-subtle">
          {intl.formatMessage({ id: "onboarding.welcome.helper" })}
        </div>
      </div>

      <div className="flex w-1/2 flex-col p-2 pl-0">
        <OnboardingWelcomeAsciiVisual />
      </div>
    </div>
  );
}
