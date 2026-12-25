import { useEffect, useState } from "react";
import {
  EXPERIMENTAL_FEATURES,
  isExperimentalFeatureEnabled,
  type ExperimentalFeature,
} from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { PeerEnvironmentsState } from "@orvlet/shared/peer-environments";

/**
 * Labs switch for environment links (specs/peer-environments.md). Its state lives in Main beside the saved
 * environments, not in the app settings file, so it has its own row; off by default.
 */
function EnvironmentLinksLabsRow() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<PeerEnvironmentsState | null>(null);
  useEffect(() => {
    if (!platform?.getPeerEnvironmentsState) return;
    let disposed = false;
    void platform.getPeerEnvironmentsState().then((next) => {
      if (!disposed) setState(next);
    }, () => undefined);
    const dispose = platform.onPeerEnvironmentsStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);
  if (!platform?.peerEnvironmentsAct || !state) return null;
  return (
    <SettingsSubsection title="Linked environments">
      <SwitchRow
        label="Environment links · Beta"
        description="Link two Orvlet apps with a pairing code and an access ceiling so one can start threads on the other. Off by default; turn it on on both machines. While off, no agent starts work over a link. Also in Settings → Remote control."
        checked={state.linksEnabled}
        testId="settings-experimental-environment-links"
        onChange={(enabled) =>
          void platform.peerEnvironmentsAct!({ type: "setLinksEnabled", enabled }).then(setState, (error: unknown) => {
            logger.warn("[experimental] environment links update failed", error);
            toast("Could not save “Environment links”.", { variant: "warning" });
          })
        }
      />
    </SettingsSubsection>
  );
}

export const TID_SETTINGS_EXPERIMENTAL = "settings-experimental";

/**
 * Settings → Experimental (specs/experimental-features.md): every row is an existing settings key that
 * real code reads. The row writes the same key as the feature's own settings row.
 */
export function ExperimentalSection() {
  const { settingService } = useServices();
  const { settings, update } = useSettings();
  const [managedKeys, setManagedKeys] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    void settingService.getManagedSettings().then(
      (managed) => {
        if (!cancelled) setManagedKeys(new Set(Object.keys(managed ?? {})));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [settingService]);

  const save = async (feature: ExperimentalFeature, checked: boolean) => {
    try {
      await update({ [feature.settingKey]: checked });
    } catch (error) {
      logger.warn("[experimental] settings update failed", error);
      toast(`Could not save “${feature.label}”.`, { variant: "warning" });
    }
  };

  return (
    <div className="space-y-6" data-testid={TID_SETTINGS_EXPERIMENTAL}>
      <p className="text-ui-base leading-6 text-foreground-subtle">
        Choose which beta and experimental features to use.
      </p>
      <SettingsSubsection title="Beta and experimental features">
        {EXPERIMENTAL_FEATURES.map((feature) => {
          const locked = managedKeys.has(feature.settingKey);
          return (
            <SwitchRow
              key={feature.id}
              label={`${feature.label} · ${feature.stage}`}
              description={`${feature.description}${feature.alsoIn ? ` Also in ${feature.alsoIn}.` : ""}${locked ? " Set by your administrator." : ""}`}
              checked={isExperimentalFeatureEnabled(feature, settings)}
              disabled={!settings || locked}
              testId={`${TID_SETTINGS_EXPERIMENTAL}-${feature.id}`}
              onChange={(checked) => save(feature, checked)}
            />
          );
        })}
      </SettingsSubsection>
      <EnvironmentLinksLabsRow />
    </div>
  );
}
