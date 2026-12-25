/**
 * Train → install profile (row 2432, specs/onboarding-setup-profiles-row-2432.md). Compact 2-column
 * Clean Pro selector showing the install profile and training-component size without installing
 * anything automatically.
 */
import { useSettings } from "@/hooks/useSettingService.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import {
  describeSetupProfile,
  describeSetupProfileSize,
  SETUP_PROFILES,
  setupProfile,
  type SetupProfile,
  type SetupProfileId,
} from "@/onboarding/onboardingSetupProfile.js";

export function TrainInstallProfileView({
  current,
  choose,
}: {
  current: SetupProfile;
  choose: (id: SetupProfileId) => void;
}) {
  return (
    <div data-testid="train-install-profile">
      <SettingsGroupCard>
        <div className="space-y-3 py-3">
          <div className="space-y-1">
            <h3 className="text-ui-base font-medium text-foreground">Install profile</h3>
            <p className="text-ui-sm text-foreground-subtle">{describeSetupProfile(current)}</p>
          </div>
          <fieldset className="grid gap-2.5 sm:grid-cols-2">
            <legend className="sr-only">Install profile</legend>
            {SETUP_PROFILES.map((profile) => {
              const selected = current.id === profile.id;
              return (
                <label
                  key={profile.id}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-ui-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
                    selected
                      ? "border-border-hover bg-selected"
                      : "border-border bg-card hover:border-border-hover hover:bg-hover/40"
                  }`}
                >
                  <input
                    type="radio"
                    name="train-install-profile"
                    className="sr-only"
                    checked={selected}
                    onChange={() => choose(profile.id)}
                    data-testid={`train-install-profile-${profile.id}`}
                  />
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                      selected
                        ? "border-primary bg-primary"
                        : "border-border-hover bg-background"
                    }`}
                  >
                    {selected ? <span className="size-1.5 rounded-full bg-primary-foreground" /> : null}
                  </span>
                  <span className="min-w-0 space-y-0.5">
                    <span className="block font-medium text-foreground">{profile.label}</span>
                    <span className="block text-ui-sm leading-5 text-foreground-subtle">
                      {profile.description} {describeSetupProfileSize(profile)}.
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>
        </div>
      </SettingsGroupCard>
    </div>
  );
}

export function TrainInstallProfileCard() {
  const { settings, update } = useSettings();
  const current = setupProfile(settings?.orvletSetupProfile);
  return (
    <TrainInstallProfileView
      current={current}
      choose={(id) => {
        if (id !== current.id) void update({ orvletSetupProfile: id });
      }}
    />
  );
}
