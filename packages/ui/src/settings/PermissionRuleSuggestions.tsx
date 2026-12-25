/**
 * Suggested rules from your history (specs/tool-approvals.md; ledger row 1645): proposed exact
 * allow rules for read-only shell commands you approved repeatedly, and environment notes for the
 * approval reviewer, shown as a reviewable list. Nothing is selected or saved until you choose:
 * only checked rules are added to this project's rules, and the notes are added to the reviewer's
 * instructions only when you keep that box checked and save.
 */
import { useState } from "react";
import type { OrvletPermissionRulesProposeResult, OrvletProjectPermissionRules } from "@orvlet/shared";
import { APPROVAL_REVIEWER_MAX_INSTRUCTIONS_LENGTH } from "@orvlet/shared/approval-reviewer";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useApprovalReviewerSettings } from "@/hooks/useApprovalReviewerSettings.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";

const WHY_LABELS = {
  writes_or_unknown: "may change files, or Orvlet cannot tell it only reads",
  network: "reaches the network",
  already_allowed: "already allowed",
  not_a_command_tool: "not a shell command (rules for it are not suggested)",
} as const;

export function mergeReviewerInstructions(current: string | undefined, notes: string): string {
  const merged = [current?.trim(), notes.trim()].filter(Boolean).join("\n");
  return merged.slice(0, APPROVAL_REVIEWER_MAX_INSTRUCTIONS_LENGTH);
}

export function PermissionRuleSuggestions({
  rules,
  disabled,
  propose,
  saveRules,
}: {
  rules: OrvletProjectPermissionRules;
  disabled: boolean;
  propose: () => Promise<OrvletPermissionRulesProposeResult | string>;
  saveRules: (next: OrvletProjectPermissionRules) => Promise<boolean>;
}) {
  const reviewer = useApprovalReviewerSettings();
  const [result, setResult] = useState<OrvletPermissionRulesProposeResult | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [notes, setNotes] = useState("");
  const [saveNotes, setSaveNotes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = async () => {
    setBusy(true);
    setMessage(null);
    const next = await propose();
    setBusy(false);
    if (typeof next === "string") {
      setMessage(next);
      return;
    }
    setResult(next);
    setSelected(new Set());
    setNotes(next.notes.join("\n"));
    setSaveNotes(false);
    if (next.rules.length === 0 && next.notes.length === 0) {
      setMessage(`Nothing to suggest yet (${next.scannedCalls} approved calls in ${next.scannedSessions} tasks).`);
    }
  };

  const save = async () => {
    if (!result) return;
    setBusy(true);
    setMessage(null);
    const accepted = result.rules.filter((rule) => selected.has(rule.ruleContent));
    let ok = true;
    if (accepted.length > 0) {
      ok = await saveRules({
        ...rules,
        allow: [
          ...rules.allow,
          ...accepted.map((rule) => ({ toolName: rule.toolName, ruleContent: rule.ruleContent, reason: rule.reason })),
        ],
      });
    }
    if (ok && saveNotes && notes.trim() && reviewer.view) {
      try {
        await reviewer.save({
          mode: reviewer.view.settings.mode,
          instructions: mergeReviewerInstructions(reviewer.view.settings.instructions, notes),
        });
      } catch {
        ok = false;
        setMessage("The rules were saved, but the reviewer notes were not.");
      }
    }
    setBusy(false);
    if (ok) {
      setMessage(
        `Saved ${accepted.length} rule${accepted.length === 1 ? "" : "s"}${saveNotes && notes.trim() ? " and the reviewer notes" : ""}.`,
      );
      setResult(null);
    }
  };

  return (
    <div className="space-y-2" data-testid="settings-permission-rules-suggestions">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-ui-base font-medium text-foreground">Suggested rules from your history</p>
          <p className="text-ui-sm text-foreground-subtle">
            Reads this project&apos;s tasks on the machine that runs it and suggests exact allow rules for read-only
            shell commands you approved more than once. Commands that change files or reach the network are never
            suggested. Nothing is saved until you choose.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || busy}
          data-testid="settings-permission-rules-suggest"
          onClick={() => void load()}
        >
          Suggest rules
        </Button>
      </div>
      {result ? (
        <div className="space-y-3 rounded-lg border border-border bg-card px-3 py-2.5" data-testid="settings-permission-rules-proposals">
          {result.rules.length > 0 ? (
            <ul className="space-y-1">
              {result.rules.map((rule) => (
                <li key={rule.ruleContent} className="flex items-center gap-2">
                  <Checkbox
                    checked={selected.has(rule.ruleContent)}
                    aria-label={`Allow ${rule.ruleContent}`}
                    data-testid="settings-permission-rules-proposal"
                    onCheckedChange={(checked) => {
                      const next = new Set(selected);
                      if (checked === true) next.add(rule.ruleContent);
                      else next.delete(rule.ruleContent);
                      setSelected(next);
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-ui-base text-foreground">
                    + Allow Bash({rule.ruleContent})
                  </span>
                  <span className="shrink-0 text-ui-sm text-foreground-subtle">{rule.count}×</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-ui-base text-foreground-subtle">No rules to suggest.</p>
          )}
          {result.notProposed.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-ui-sm text-foreground-subtle">
                Not suggested ({result.notProposed.length})
              </summary>
              <ul className="mt-1 space-y-0.5">
                {result.notProposed.map((entry) => (
                  <li key={`${entry.toolName}\u0000${entry.summary}`} className="text-ui-sm text-foreground-subtle">
                    <span className="font-mono">{entry.summary}</span> ({entry.count}×): {WHY_LABELS[entry.why]}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {result.notes.length > 0 ? (
            <div className="space-y-1">
              <label className="flex items-center gap-2 text-ui-base text-foreground">
                <Checkbox
                  checked={saveNotes}
                  disabled={!reviewer.view}
                  data-testid="settings-permission-rules-notes-save"
                  onCheckedChange={(checked) => setSaveNotes(checked === true)}
                />
                Add these notes to the approval reviewer&apos;s instructions
              </label>
              <SettingsFormTextarea
                value={notes}
                rows={3}
                aria-label="Reviewer environment notes"
                data-testid="settings-permission-rules-notes"
                onChange={(event) => setNotes(event.target.value)}
              />
            </div>
          ) : null}
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={busy || (selected.size === 0 && !(saveNotes && notes.trim()))}
              data-testid="settings-permission-rules-proposals-save"
              onClick={() => void save()}
            >
              Save selected
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setResult(null)}>
              Discard
            </Button>
          </div>
        </div>
      ) : null}
      {message ? (
        <p className="text-ui-base text-foreground" role="status" data-testid="settings-permission-rules-suggest-message">
          {message}
        </p>
      ) : null}
    </div>
  );
}
