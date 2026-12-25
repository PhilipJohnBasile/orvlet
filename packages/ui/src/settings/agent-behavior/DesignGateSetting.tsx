// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Agent behavior → Design gate (specs/design-gate.md, row 2047): on by default; a feature, behavior
// change or bug fix starts with question rounds and a written design, and no source is edited until the user
// accepts it. The agent reads the setting when a task starts.
import { useEffect, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function DesignGateSetting() {
  const service = useOptionalServices()?.agentCustomizationService ?? null;
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    if (!service) return;
    let active = true;
    service.getDesignGate().then(
      (view) => {
        if (!active) return;
        setEnabled(view.enabled);
        setInvalid(view.invalid);
      },
      () => active && setEnabled(true),
    );
    return () => {
      active = false;
    };
  }, [service]);

  if (!service) return null;
  return (
    <SettingsSubsection title="Design gate">
      <SwitchRow
        label="Design before building"
        description="When a request adds or changes behavior or fixes a bug, the agent first asks you questions (what it is for, then the technical choices with the alternatives it rejected) and writes a short design. It edits no source until you accept it. Typos, documentation, configuration, renames and questions skip this. Applies to tasks that start after you change it."
        checked={enabled ?? true}
        disabled={enabled === null || invalid}
        testId="design-gate-switch"
        onChange={async (next) => {
          try {
            const view = await service.saveDesignGate({ enabled: next });
            setEnabled(view.enabled);
          } catch (error) {
            toast(`Could not save the design gate setting: ${getErrorMessage(error)}`, { variant: "warning" });
          }
        }}
      />
      {invalid ? (
        <p className="px-4 pb-3 text-ui-base text-destructive" role="alert">
          The design gate file could not be read, so the default (on) applies. Fix or remove it before changing the setting.
        </p>
      ) : null}
    </SettingsSubsection>
  );
}
