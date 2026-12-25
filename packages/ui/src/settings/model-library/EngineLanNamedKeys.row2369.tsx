/**
 * Settings → Model library → Engine → Share on the local network → Named keys (row 2369,
 * specs/orvlet-engine-lan-sharing.md, "Several named LAN keys"). A share may carry up to eight
 * further keys, each with its own name and scopes and revocable on its own; a key's text is shown
 * once, when it is made, and never listed again.
 */
import { useState } from "react";
import { CopyIcon, KeyRoundIcon, PlusIcon, Trash2Icon } from "lucide-react";
import type {
  OrvletEngineLanNamedKey,
  OrvletEngineLanNamedKeyCreate,
  OrvletEngineLanNamedKeyScope,
  OrvletEngineLanView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

const SCOPE_LABEL: Record<OrvletEngineLanNamedKeyScope, string> = {
  inference: "Chat, messages and embeddings",
  "models:read": "List models",
};

export function EngineLanNamedKeys({
  namedKeys,
  onChanged,
}: {
  namedKeys: readonly OrvletEngineLanNamedKey[];
  onChanged: (view: OrvletEngineLanView) => void;
}) {
  const { providerSettingsService } = useServices();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<readonly OrvletEngineLanNamedKeyScope[]>(["inference"]);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);

  const toggle = (scope: OrvletEngineLanNamedKeyScope, on: boolean) =>
    setScopes((current) => (on ? [...new Set([...current, scope])] : current.filter((value) => value !== scope)));

  const add = async () => {
    const create: OrvletEngineLanNamedKeyCreate = { name: name.trim(), scopes: [...scopes] };
    if (create.name.length === 0) {
      toast("Name the key first.", { variant: "warning" });
      return;
    }
    if (create.scopes.length === 0) {
      toast("Choose at least one scope for the key.", { variant: "warning" });
      return;
    }
    setBusy(true);
    try {
      const answer = await providerSettingsService.addOrvletEngineLanNamedKey(create);
      onChanged(answer.view);
      setCreated({ name: create.name, key: answer.key });
      setName("");
      toast(`Named key '${create.name}' added.`);
    } catch (error) {
      logger.warn("[ModelLibrary] Adding a named LAN key failed", error);
      toast(describe(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (entryName: string) => {
    setBusy(true);
    try {
      onChanged(await providerSettingsService.revokeOrvletEngineLanNamedKey(entryName));
      if (created?.name === entryName) setCreated(null);
      toast(`Named key '${entryName}' revoked.`);
    } catch (error) {
      logger.warn("[ModelLibrary] Revoking a named LAN key failed", error);
      toast(describe(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const copyCreated = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.key);
      toast("Named key copied.");
    } catch (error) {
      logger.warn("[ModelLibrary] Copying the named LAN key failed", error);
      toast(describe(error), { variant: "warning" });
    }
  };

  return (
    <div className="space-y-3 border-t border-border px-4 py-3" data-testid="engine-lan-named-keys">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-ui-base font-medium text-foreground">Named keys</span>
        <span className="text-ui-xs text-foreground-subtle">
          {namedKeys.length} of 8. Each key reaches only its scopes and is revoked on its own.
        </span>
      </div>
      {namedKeys.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No named keys yet. The primary LAN key still works.</p>
      ) : (
        <ul className="space-y-1">
          {namedKeys.map((entry) => (
            <li key={entry.name} className="flex flex-wrap items-center justify-between gap-2" data-testid="engine-lan-named-key">
              <span className="font-mono text-ui-sm text-foreground">
                {entry.name}
                <span className="text-foreground-subtle"> · {entry.prefix}… · {entry.scopes.join(", ")}</span>
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid="engine-lan-named-key-revoke"
                onClick={() => void revoke(entry.name)}
              >
                <Trash2Icon aria-hidden="true" />
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <Input
          value={name}
          maxLength={40}
          placeholder="Key name, e.g. lounge iPad"
          aria-label="Named key name"
          data-testid="engine-lan-named-key-name"
          onChange={(event) => setName(event.target.value)}
        />
        {(Object.keys(SCOPE_LABEL) as OrvletEngineLanNamedKeyScope[]).map((scope) => (
          <label key={scope} className="flex items-center gap-2 text-ui-sm text-foreground">
            <Checkbox
              checked={scopes.includes(scope)}
              data-testid={`engine-lan-named-key-scope-${scope}`}
              onCheckedChange={(checked) => toggle(scope, checked === true)}
            />
            {SCOPE_LABEL[scope]}
          </label>
        ))}
        <Button
          type="button"
          size="sm"
          disabled={busy || namedKeys.length >= 8}
          data-testid="engine-lan-named-key-add"
          onClick={() => void add()}
        >
          <PlusIcon aria-hidden="true" />
          Add key
        </Button>
      </div>
      {created ? (
        <div className="space-y-2 rounded-md border border-border bg-card px-3 py-2" data-testid="engine-lan-named-key-created">
          <p className="text-ui-sm text-foreground">
            Key {created.name} was made. Copy it now: it is not shown again.
          </p>
          <code className="block break-all text-ui-sm text-foreground">{created.key}</code>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => void copyCreated()} data-testid="engine-lan-named-key-copy">
              <CopyIcon aria-hidden="true" />
              Copy key
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setCreated(null)} data-testid="engine-lan-named-key-done">
              Done
            </Button>
          </div>
        </div>
      ) : null}
      <p className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
        <KeyRoundIcon aria-hidden="true" />
        Every key is sealed with macOS Keychain. The engine log records the key's name, never the key.
      </p>
    </div>
  );
}
