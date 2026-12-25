import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useProjectPermissionRules } from "@/hooks/useProjectPermissionRules.js";
import { ArtifactReviewPolicyRow } from "@/settings/ArtifactReviewPolicyRow.js";
import { PermissionRuleSuggestions } from "@/settings/PermissionRuleSuggestions.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import {
  PERMISSION_RULE_BEHAVIORS,
  PERMISSION_RULE_BEHAVIOR_LABELS,
  addPermissionRule,
  describePermissionRule,
  describePermissionRuleTest,
  removePermissionRule,
  type PermissionRuleBehavior,
  type PermissionRuleDraft,
} from "@/settings/permissionRulesModel.js";

/**
 * Settings → Command sandbox → Permission rules (specs/tool-approvals.md, "Rule reasons and the
 * rule tester"): the project's allow, ask and deny rules with their reasons, and a box that tests a
 * shell command against them without running it.
 */

const EMPTY_DRAFT: PermissionRuleDraft = {
  behavior: "deny",
  toolName: "Bash",
  ruleContent: "",
  reason: "",
};

export function PermissionRulesSection({
  projectName,
  workspacePath,
  workspaceIdentity,
}: {
  projectName: string;
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const state = useProjectPermissionRules({ workspacePath, workspaceIdentity });
  const [draft, setDraft] = useState<PermissionRuleDraft>(EMPTY_DRAFT);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [command, setCommand] = useState("");
  const [testResult, setTestResult] = useState<string | null>(null);

  const rules = state.rules;
  const store = async (next: NonNullable<typeof rules>) => {
    setSaving(true);
    const error = await state.save(next);
    setSaving(false);
    setMessage(error);
    return error === null;
  };

  const add = async () => {
    if (!rules) return;
    const result = addPermissionRule(rules, draft);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    if (await store(result.rules)) setDraft({ ...EMPTY_DRAFT, behavior: draft.behavior });
  };

  const runTest = async () => {
    const trimmed = command.trim();
    if (!trimmed) return;
    try {
      setTestResult(describePermissionRuleTest(await state.test(trimmed)));
    } catch (error) {
      logger.warn("[permission-rules] testing a command failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      setTestResult("Could not test the command.");
    }
  };

  return (
    <SettingsSubsection
      title={`Permission rules: ${projectName}`}
      description="Rules decide before the permission mode: a deny rule refuses, an ask rule always asks, an allow rule runs without asking. A deny rule's reason is told to the agent so it can choose another way."
    >
      <div className="space-y-4" data-testid="settings-permission-rules">
        {state.error ? (
          <p className="text-ui-base text-foreground" data-testid="settings-permission-rules-error">
            {state.error}
          </p>
        ) : !rules ? (
          <p className="text-ui-base text-foreground-subtle">Loading permission rules…</p>
        ) : (
          PERMISSION_RULE_BEHAVIORS.map((behavior) => (
            <RuleGroup
              key={behavior}
              behavior={behavior}
              rules={rules[behavior]}
              disabled={saving}
              onRemove={(index) => void store(removePermissionRule(rules, behavior, index))}
            />
          ))
        )}

        {rules ? (
          <div className="space-y-2" data-testid="settings-permission-rules-add">
            <p className="text-ui-base font-medium text-foreground">Add rule</p>
            <div className="grid grid-cols-[8rem_8rem_minmax(0,1fr)] gap-2">
              <Select
                value={draft.behavior}
                onValueChange={(value) => setDraft({ ...draft, behavior: value as PermissionRuleBehavior })}
              >
                <SelectTrigger aria-label="Rule behavior" data-testid="settings-permission-rules-behavior">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PERMISSION_RULE_BEHAVIORS.map((behavior) => (
                    <SelectItem key={behavior} value={behavior}>
                      {PERMISSION_RULE_BEHAVIOR_LABELS[behavior]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                aria-label="Tool"
                placeholder="Bash"
                value={draft.toolName}
                data-testid="settings-permission-rules-tool"
                onChange={(event) => setDraft({ ...draft, toolName: event.target.value })}
              />
              <Input
                aria-label="Pattern"
                placeholder="npm:*  (empty: every call of the tool)"
                value={draft.ruleContent}
                data-testid="settings-permission-rules-pattern"
                onChange={(event) => setDraft({ ...draft, ruleContent: event.target.value })}
              />
            </div>
            <div className="flex gap-2">
              <Input
                aria-label="Reason"
                placeholder="Reason (optional), for example: use pnpm instead of npm"
                value={draft.reason}
                data-testid="settings-permission-rules-reason"
                onChange={(event) => setDraft({ ...draft, reason: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void add();
                }}
              />
              <Button
                size="sm"
                disabled={saving}
                data-testid="settings-permission-rules-add-button"
                onClick={() => void add()}
              >
                Add rule
              </Button>
            </div>
          </div>
        ) : null}
        {message ? (
          <p className="text-ui-base text-foreground" role="alert" data-testid="settings-permission-rules-message">
            {message}
          </p>
        ) : null}

        {rules ? (
          <PermissionRuleSuggestions
            rules={rules}
            disabled={saving}
            propose={state.propose}
            saveRules={store}
          />
        ) : null}

        {rules ? <ArtifactReviewPolicyRow policy={state.artifactReview} onSave={state.saveArtifactReview} /> : null}

        <div className="space-y-2" data-testid="settings-permission-rules-test">
          <p className="text-ui-base font-medium text-foreground">Test a command</p>
          <div className="flex gap-2">
            <Input
              aria-label="Command to test"
              placeholder="npm install left-pad"
              value={command}
              data-testid="settings-permission-rules-test-input"
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void runTest();
              }}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={!rules || command.trim().length === 0}
              data-testid="settings-permission-rules-test-button"
              onClick={() => void runTest()}
            >
              Test
            </Button>
          </div>
          {testResult ? (
            <p className="text-ui-base text-foreground" data-testid="settings-permission-rules-test-result">
              {testResult}
            </p>
          ) : null}
          <p className="text-ui-sm text-foreground-subtle">
            Only this project&apos;s shell command rules are checked; the command is not run. The
            permission mode, the command sandbox and the question before reading files that may
            contain secrets are not part of the test. A shell script file (such as{" "}
            <code>sh plan.sh</code>) is not read, so every deny and ask rule applies to it, not
            only a rule that names it.
          </p>
        </div>
      </div>
    </SettingsSubsection>
  );
}

function RuleGroup({
  behavior,
  rules,
  disabled,
  onRemove,
}: {
  behavior: PermissionRuleBehavior;
  rules: readonly { toolName: string; ruleContent?: string; reason?: string }[];
  disabled: boolean;
  onRemove: (index: number) => void;
}) {
  return (
    <div className="space-y-1" data-testid={`settings-permission-rules-${behavior}`}>
      <p className="text-ui-base font-medium text-foreground">
        {PERMISSION_RULE_BEHAVIOR_LABELS[behavior]}
      </p>
      {rules.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle">No rules.</p>
      ) : (
        <ul className="space-y-1">
          {rules.map((rule, index) => (
            <li
              key={`${rule.toolName}\u0000${rule.ruleContent ?? ""}`}
              className="flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <p className="truncate font-mono text-ui-base text-foreground">{describePermissionRule(rule)}</p>
                {rule.reason ? (
                  <p className="text-ui-sm text-foreground-subtle">{rule.reason}</p>
                ) : null}
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled}
                aria-label={`Remove ${describePermissionRule(rule)}`}
                onClick={() => onRemove(index)}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
