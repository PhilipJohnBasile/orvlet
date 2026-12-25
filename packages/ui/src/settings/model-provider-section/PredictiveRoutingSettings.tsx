// Settings → Model providers → Predictive router (row 1595; specs/predictive-router-and-harness-rows1594-1596.md).
// Off by default. Turning it on lets the Host choose among your qualified models for a new task's
// first turn; a task with no fresh qualification receipt keeps the model you picked.
import { useCallback, useEffect, useState } from "react";
import type { IModelSelectionService, PredictiveRoutingPolicy } from "@orvlet/services";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export const PREDICTIVE_POLICY_OPTIONS: ReadonlyArray<{
  value: PredictiveRoutingPolicy["strategy"];
  label: string;
  description: string;
}> = [
  { value: "max_intelligence", label: "Quality first", description: "Prefer the model with the best measured quality." },
  { value: "balanced", label: "Balanced", description: "Weigh quality and cost together." },
  { value: "cost_saving", label: "Lowest cost", description: "Prefer the cheapest model that still qualifies." },
  { value: "manual", label: "Manual", description: "Never change the model you picked." },
];

export function PredictiveRoutingSettings({ service }: { service?: IModelSelectionService | null } = {}) {
  const optionalServices = useOptionalBaseWorkspaceServices();
  const active = service !== undefined ? service : (optionalServices?.modelSelectionService ?? null);
  const [policy, setPolicy] = useState<PredictiveRoutingPolicy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!active) {
      setError("The routing policy is not available until the local Host is connected.");
      return;
    }
    let cancelled = false;
    active.getPredictiveRouting().then(
      (next) => {
        if (cancelled) return;
        setPolicy(next);
        setError(null);
      },
      (cause: unknown) => {
        if (cancelled) return;
        logger.warn("[PredictiveRoutingSettings] Reading the routing policy failed", { error: cause });
        setError("The routing policy could not be loaded.");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active]);

  const save = useCallback(
    (next: PredictiveRoutingPolicy) => {
      if (!active) return;
      setPending(true);
      setError(null);
      active
        .setPredictiveRouting(next)
        .then(setPolicy, (cause: unknown) => {
          logger.warn("[PredictiveRoutingSettings] Saving the routing policy failed", { error: cause });
          setError(cause instanceof Error ? cause.message : "The routing policy was not saved.");
        })
        .finally(() => setPending(false));
    },
    [active],
  );

  const current = PREDICTIVE_POLICY_OPTIONS.find((option) => option.value === policy?.strategy);
  return (
    <section className="space-y-3" data-testid="predictive-routing-section">
      <div>
        <h3 className="text-ui-base font-medium text-foreground">Predictive router</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Optionally lets Orvlet pick a model for a new task from your own qualified models. Off by default; nothing
          is sent anywhere to decide, and a task with no fresh local qualification keeps the model you chose.
        </p>
      </div>
      {error ? (
        <p role="alert" className="text-ui-base text-destructive" data-testid="predictive-routing-error">
          {error}
        </p>
      ) : null}
      <SettingsGroupCard>
        {policy ? (
          <>
            <SettingsRow
              label="Route new tasks automatically"
              description="Choose the model for the first turn of a task using the policy below."
              control={
                <Switch
                  aria-label="Route new tasks automatically"
                  data-testid="predictive-routing-enabled"
                  checked={policy.enabled}
                  disabled={pending}
                  onCheckedChange={(enabled) => save({ ...policy, enabled })}
                />
              }
            />
            <SettingsRow
              label="Routing policy"
              description={current?.description}
              control={
                <Select
                  value={policy.strategy}
                  disabled={pending}
                  onValueChange={(strategy) => save({ ...policy, strategy: strategy as PredictiveRoutingPolicy["strategy"] })}
                >
                  <SelectTrigger size="lg" aria-label="Routing policy" className="w-56 min-w-0 justify-between" data-testid="predictive-routing-policy">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PREDICTIVE_POLICY_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              }
            />
            <SettingsRow
              label="Privacy: models on this Mac only"
              description="Never route to a cloud model, whatever the policy prefers."
              control={
                <Switch
                  aria-label="Route to models on this Mac only"
                  data-testid="predictive-routing-local-only"
                  checked={policy.localOnly}
                  disabled={pending}
                  onCheckedChange={(localOnly) => save({ ...policy, localOnly })}
                />
              }
            />
          </>
        ) : (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">
            {error ? "The routing policy is unavailable." : "Loading the routing policy…"}
          </p>
        )}
      </SettingsGroupCard>
    </section>
  );
}
