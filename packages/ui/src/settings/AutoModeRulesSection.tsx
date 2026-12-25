import { useEffect, useState } from "react";
import {
  BUILT_IN_REVIEWER_HARD_DENY,
  DEFAULT_REVIEWER_ALLOW_RULES,
  DEFAULT_REVIEWER_SOFT_DENY_RULES,
  REVIEWER_RULE_MAX_ENTRIES,
  REVIEWER_RULE_MAX_LENGTH,
  effectiveReviewerRules,
  hardDenyRuleProblem,
  type ApprovalReviewerRules,
  type ReviewerRuleList,
} from "@orvlet/shared/approval-reviewer-rules";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useApprovalReviewerSettings } from "@/hooks/useApprovalReviewerSettings.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * Settings → Command sandbox → Auto mode (specs/approval-reviewer.md, "Auto mode rules"; row 1819):
 * the reviewer's allow, soft-deny and hard-deny rules next to the defaults, with reset, and the
 * list of recent auto-mode refusals.
 */

interface ListSpec {
  list: ReviewerRuleList;
  title: string;
  description: string;
  defaults: readonly string[];
  placeholder: string;
}

const LISTS: readonly ListSpec[] = [
  {
    list: "allow",
    title: "Allow rules",
    description: "Cases the reviewer may approve when the call is also low risk. One per line.",
    defaults: DEFAULT_REVIEWER_ALLOW_RULES,
    placeholder: "Running pnpm test in this project",
  },
  {
    list: "softDeny",
    title: "Soft-deny rules",
    description: "Cases the reviewer must not approve: Auto-review refuses a clear conflict, otherwise it asks you. One per line.",
    defaults: DEFAULT_REVIEWER_SOFT_DENY_RULES,
    placeholder: "Pushing to any remote",
  },
  {
    list: "hardDeny",
    title: "Hard-deny rules",
    description:
      "Patterns the reviewer never approves: a tool name or Tool(pattern), such as Bash(npm publish*) or WebFetch(*.internal.example). Auto-review refuses a match and names the rule; other modes ask you. The built-in limits always apply too.",
    defaults: [],
    placeholder: "Bash(npm publish*)",
  },
];

export function parseRuleDraft(draft: string, list: ReviewerRuleList): { entries: string[]; invalid: string[] } {
  const entries: string[] = [];
  const invalid: string[] = [];
  for (const line of draft.split(/\n+/u)) {
    const entry = line.trim();
    if (!entry) continue;
    if (entry.length > REVIEWER_RULE_MAX_LENGTH) invalid.push(`${entry.slice(0, 40)}… (longer than ${REVIEWER_RULE_MAX_LENGTH} characters)`);
    else if (list === "hardDeny" && hardDenyRuleProblem(entry)) invalid.push(`${entry} (${hardDenyRuleProblem(entry)})`);
    else if (!entries.includes(entry)) entries.push(entry);
  }
  if (entries.length > REVIEWER_RULE_MAX_ENTRIES) invalid.push(`more than ${REVIEWER_RULE_MAX_ENTRIES} rules`);
  return { entries, invalid };
}

/** The rules to save when `list` is set to `entries` (or back to its default when `entries` is undefined). */
export function rulesWith(current: ApprovalReviewerRules | undefined, list: ReviewerRuleList, entries: string[] | undefined): ApprovalReviewerRules {
  const next: ApprovalReviewerRules = { ...current };
  if (entries === undefined) delete next[list];
  else next[list] = entries;
  return next;
}

function RuleListEditor({
  spec,
  stored,
  disabled,
  onSave,
}: {
  spec: ListSpec;
  stored: readonly string[];
  disabled: boolean;
  onSave: (entries: string[] | undefined) => Promise<void>;
}) {
  const storedText = stored.join("\n");
  const [draft, setDraft] = useState(storedText);
  useEffect(() => setDraft(storedText), [storedText]);
  const parsed = parseRuleDraft(draft, spec.list);
  const dirty = parsed.entries.join("\n") !== storedText;
  const isDefault = spec.list === "hardDeny" ? stored.length === 0 : storedText === spec.defaults.join("\n");
  return (
    <SettingsRow
      label={spec.title}
      description={spec.description}
      control={
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            disabled={disabled || !dirty || parsed.invalid.length > 0}
            data-testid={`auto-rules-${spec.list}-save`}
            onClick={() => void onSave(parsed.entries)}
          >
            Save
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || isDefault}
            data-testid={`auto-rules-${spec.list}-reset`}
            onClick={() => void onSave(undefined)}
          >
            Reset to defaults
          </Button>
        </div>
      }
      detail={
        <div className="space-y-2">
          <Textarea
            value={draft}
            disabled={disabled}
            aria-label={spec.title}
            aria-invalid={parsed.invalid.length > 0}
            placeholder={spec.placeholder}
            className="max-w-[560px]"
            rows={5}
            data-testid={`auto-rules-${spec.list}`}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          {parsed.invalid.length > 0 ? (
            <p className="text-ui-sm text-foreground" data-testid={`auto-rules-${spec.list}-error`}>
              Not usable: {parsed.invalid.join(", ")}
            </p>
          ) : null}
          <div className="text-ui-sm text-foreground-subtle" data-testid={`auto-rules-${spec.list}-defaults`}>
            <span className="font-medium">Defaults</span>
            {spec.defaults.length > 0 ? (
              <ul className="ml-4 list-disc">
                {spec.defaults.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            ) : (
              <span>: none. Built-in limits that always apply:</span>
            )}
            {spec.list === "hardDeny" ? (
              <ul className="ml-4 list-disc" data-testid="auto-rules-builtin-hard-deny">
                {BUILT_IN_REVIEWER_HARD_DENY.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      }
    />
  );
}

export function AutoModeRulesSection() {
  const reviewer = useApprovalReviewerSettings();
  const [saving, setSaving] = useState(false);
  if (reviewer.unavailable) return null;
  const view = reviewer.view;
  const settings = view?.settings;
  const effective = effectiveReviewerRules(settings?.rules);
  const disabled = saving || !view || Boolean(view.error);

  const saveRules = async (rules: ApprovalReviewerRules | null) => {
    if (!settings) return;
    setSaving(true);
    try {
      await reviewer.save({
        mode: settings.mode,
        ...(settings.timeoutMs !== undefined ? { timeoutMs: settings.timeoutMs } : {}),
        ...(settings.instructions ? { instructions: settings.instructions } : {}),
        rules,
      });
    } catch (error) {
      logger.warn("[approval-reviewer] saving the auto mode rules failed", { error: error instanceof Error ? error.message : String(error) });
      toast(error instanceof Error ? error.message : "Could not save the Auto mode rules.", { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };

  const denials = view?.recentDenials ?? [];
  return (
    <SettingsSubsection
      title="Auto mode"
      description="The rules the approval reviewer follows in Auto-review and Auto-approve (turn it on under Models → Approval reviewer). Edit a list to replace its defaults; reset brings them back."
    >
      <SettingsGroupCard>
        {view?.error ? <p className="p-3 text-ui-base text-foreground">{view.error}</p> : null}
        {LISTS.map((spec) => (
          <RuleListEditor
            key={spec.list}
            spec={spec}
            stored={effective[spec.list]}
            disabled={disabled}
            onSave={(entries) => saveRules(rulesWith(settings?.rules, spec.list, entries))}
          />
        ))}
        <SettingsRow
          label="Reset everything"
          description="Use the default allow and soft-deny rules and no hard-deny rules of your own."
          control={
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || !settings?.rules}
              data-testid="auto-rules-reset-all"
              onClick={() => void saveRules(null)}
            >
              Reset all to defaults
            </Button>
          }
        />
        <SettingsRow
          label="Recent denials"
          description="What Auto-review refused, newest first. Each refusal also appears in the task with its reason."
          control={null}
          detail={
            denials.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="auto-rules-denials-empty">
                Nothing has been refused yet.
              </p>
            ) : (
              <ul className="space-y-2" data-testid="auto-rules-denials">
                {denials.map((denial) => (
                  <li key={`${denial.at}:${denial.toolName}:${denial.reason}`} className="text-ui-base text-foreground">
                    <span className="font-medium">{denial.toolName}</span>
                    {denial.subject ? <code className="ml-2 break-all font-mono text-ui-sm">{denial.subject}</code> : null}
                    <span className="ml-2 text-foreground-subtle">
                      {denial.risk} risk, {new Date(denial.at).toLocaleString()}
                    </span>
                    <div className="text-ui-sm text-foreground-subtle">{denial.reason}</div>
                  </li>
                ))}
              </ul>
            )
          }
        />
      </SettingsGroupCard>
    </SettingsSubsection>
  );
}
