// Teammate side of Share my setup (specs/share-my-setup.md): a shared setup's proposed permission
// rules are only a proposal. Each is shown with a checkbox; only Add selected writes them into this
// project's rules, through the same path as the rules editor.
import { useState } from "react";
import type { ISetupShareService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { toast } from "@/components/ui/toast.js";
import { useProjectPermissionRules } from "@/hooks/useProjectPermissionRules.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { mergeSharedRules, parseSharedRule, type SharedRuleBehavior } from "@/settings/setupShareRules.js";

type Behavior = SharedRuleBehavior;
const BEHAVIORS: Behavior[] = ["deny", "ask", "allow"];

export function SetupShareRulesReview({ service, workspacePath }: { service: ISetupShareService; workspacePath: string }) {
  const platform = usePlatform();
  const rules = useProjectPermissionRules({ workspacePath });
  const [proposal, setProposal] = useState<{ folder: string; entries: Array<{ key: string; behavior: Behavior; text: string }> } | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  const pick = async () => {
    setError(null);
    const folder = await platform.selectDirectory();
    if (!folder) return;
    try {
      const shared = await service.readSharedRules({ pluginRoot: folder });
      if (!shared) {
        setError("This folder has no shared permission rules.");
        return;
      }
      setChosen(new Set());
      setProposal({
        folder,
        entries: BEHAVIORS.flatMap((behavior) => shared[behavior].map((text, index) => ({ key: `${behavior}:${index}`, behavior, text }))),
      });
    } catch (reason) {
      setError(getErrorMessage(reason));
    }
  };

  const add = async () => {
    if (!proposal || !rules.rules) return;
    const picked = proposal.entries.flatMap((entry) => {
      const rule = chosen.has(entry.key) ? parseSharedRule(entry.text) : null;
      return rule ? [{ behavior: entry.behavior, rule }] : [];
    });
    const failure = await rules.save(mergeSharedRules(rules.rules, picked));
    if (failure) setError(failure);
    else {
      toast(`Added ${picked.length} ${picked.length === 1 ? "rule" : "rules"} to this project`);
      setProposal(null);
    }
  };

  return (
    <div className="space-y-2" data-testid="setup-share-rules-review">
      <Button size="sm" variant="outline" data-testid="setup-share-review-rules" onClick={() => void pick()}>
        Review shared rules…
      </Button>
      {proposal ? (
        <div className="space-y-2 rounded-md border border-border p-3">
          <p className="text-ui-sm text-foreground-subtle">
            Proposed by the setup in {proposal.folder}. Nothing is added until you choose rules and press Add.
          </p>
          <ul className="space-y-1">
            {proposal.entries.map((entry) => (
              <li key={entry.key} className="flex items-center gap-2" data-testid="setup-share-shared-rule">
                <Checkbox
                  aria-label={`${entry.behavior} ${entry.text}`}
                  checked={chosen.has(entry.key)}
                  onCheckedChange={(value) =>
                    setChosen((current) => {
                      const next = new Set(current);
                      if (value === true) next.add(entry.key);
                      else next.delete(entry.key);
                      return next;
                    })
                  }
                />
                <span className="rounded bg-tag px-1.5 text-ui-xs text-foreground-subtle">{entry.behavior}</span>
                <span className="min-w-0 truncate font-mono text-ui-sm text-foreground">{entry.text}</span>
              </li>
            ))}
          </ul>
          <Button size="sm" disabled={chosen.size === 0 || !rules.rules} data-testid="setup-share-add-rules" onClick={() => void add()}>
            Add selected to this project
          </Button>
        </div>
      ) : null}
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
