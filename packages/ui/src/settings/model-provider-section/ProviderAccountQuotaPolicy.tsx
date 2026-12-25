// The quota policy switch of the provider card's Accounts group (row 3073, specs/provider-account-switcher.md,
// "Start on the account with the most quota"). Stored as the app setting `providerAccountPolicy`.
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";

export function ProviderAccountQuotaPolicy({ visible, readOnly }: { visible: boolean; readOnly: boolean }) {
  const { settings, update } = useSettings();
  if (!visible) return null;
  const on = settings?.providerAccountPolicy === "most-quota";
  return (
    <label className="mt-2 flex items-start gap-2 text-ui-base" data-testid="model-provider-account-quota-policy">
      <input
        type="checkbox"
        className="mt-1"
        checked={on}
        disabled={readOnly}
        onChange={(event) =>
          void update({ providerAccountPolicy: event.target.checked ? "most-quota" : "active" }).then(
            () => toast(event.target.checked ? "New tasks start on the account with the most quota left." : "New tasks follow the active account."),
            () => toast("Could not save the account policy.", { variant: "warning" }),
          )
        }
        data-testid="model-provider-account-quota-policy-input"
      />
      <span>
        Start new tasks on the account with the most quota left
        <span className="block text-ui-caption text-foreground-subtle">
          Uses only the rate-limit values each account&apos;s provider last reported. An account you pick in a task&apos;s composer overrides
          this, and a task never changes account while it runs. With no report yet, the active account is used.
        </span>
      </span>
    </label>
  );
}
