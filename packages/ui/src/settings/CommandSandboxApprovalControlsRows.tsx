import { useEffect, useId, useState } from "react";
import { APPROVAL_AUTO_REJECT_KINDS, type ApprovalAutoRejectKind } from "@orvlet/shared/approval-controls-schema";
import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import { denyReadEntryProblem } from "@orvlet/shared/deny-read-rules";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { MaskedFilesRow, UnixSocketRow } from "@/settings/CommandSandboxCredentialRows.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * Approval controls of a command sandbox policy (specs/approval-controls.md, specs/command-sandbox.md
 * "Deny-read rules"): paths nothing may read, reads outside the project, permanent deletions and the
 * prompt kinds declined automatically.
 */

export const AUTO_REJECT_LABELS: Record<ApprovalAutoRejectKind, { label: string; description: string }> = {
  network: { label: "Network access", description: "Web fetches, web searches and new hosts for sandboxed commands." },
  "outside-write": { label: "Changing files outside the project", description: "Edits and writes to folders outside the project." },
  "outside-read": { label: "Reading files outside the project", description: "Reads and searches of folders outside the project." },
  mcp: { label: "MCP tool calls", description: "Tools from MCP servers that would ask." },
  "sandbox-escalation": { label: "Leaving the sandbox", description: "Running a command outside the sandbox or giving it more access." },
  "rule-ask": { label: "Your Ask rules", description: "Calls an Ask permission rule would ask about." },
};

/** Choices of the shell memory limit (row 1845), in MB. */
export const MEMORY_LIMIT_CHOICES_MB: readonly number[] = [1024, 2048, 4096, 8192, 16384];

export function parseDenyReadDraft(draft: string): { entries: string[]; invalid: string[] } {
  const entries: string[] = [];
  const invalid: string[] = [];
  for (const line of draft.split(/\n+/u)) {
    const entry = line.trim();
    if (!entry) continue;
    const problem = denyReadEntryProblem(entry);
    if (problem) invalid.push(`${entry} (${problem})`);
    else if (!entries.includes(entry)) entries.push(entry);
  }
  return { entries, invalid };
}

export function CommandSandboxApprovalControlsRows({
  title,
  policy,
  disabled,
  testIdPrefix,
  onChange,
}: {
  title: string;
  policy: CommandSandboxPolicy;
  disabled: boolean;
  testIdPrefix: string;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
}) {
  const baseId = useId();
  const stored = (policy.denyRead ?? []).join("\n");
  const [draft, setDraft] = useState(stored);
  useEffect(() => {
    setDraft(stored);
  }, [stored]);
  const parsed = parseDenyReadDraft(draft);
  const dirty = parsed.entries.join("\n") !== stored;
  const saveDenyRead = () => {
    if (parsed.invalid.length > 0) return;
    const { denyRead: _previous, ...rest } = policy;
    void onChange(parsed.entries.length > 0 ? { ...rest, denyRead: parsed.entries } : rest);
  };
  const rejected = new Set<ApprovalAutoRejectKind>(policy.autoReject ?? []);
  const toggleReject = (kind: ApprovalAutoRejectKind, checked: boolean) => {
    const next = APPROVAL_AUTO_REJECT_KINDS.filter((entry) => (entry === kind ? checked : rejected.has(entry)));
    const { autoReject: _previous, ...rest } = policy;
    void onChange(next.length > 0 ? { ...rest, autoReject: next } : rest);
  };
  return (
    <>
      <SettingsRow
        label="Never read these paths"
        description="One per line: an exact path (/etc/hosts, ~/.ssh) or a pattern inside the project (**/*.env, secrets/**). File tools refuse them and sandboxed commands cannot read them, even where other settings allow it."
        control={
          <Button
            type="button"
            size="sm"
            disabled={disabled || !dirty || parsed.invalid.length > 0}
            data-testid={`${testIdPrefix}-deny-read-save`}
            onClick={saveDenyRead}
          >
            Save paths
          </Button>
        }
        detail={
          <div className="space-y-2">
            <Textarea
              value={draft}
              disabled={disabled}
              aria-label={`${title} paths that are never read`}
              aria-invalid={parsed.invalid.length > 0}
              placeholder={"~/.ssh\n**/*.env"}
              className="max-w-[520px] font-mono"
              data-testid={`${testIdPrefix}-deny-read`}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
            {parsed.invalid.length > 0 ? (
              <p className="text-ui-sm text-foreground" data-testid={`${testIdPrefix}-deny-read-error`}>
                Not usable: {parsed.invalid.join(", ")}
              </p>
            ) : null}
          </div>
        }
      />
      <SettingsRow
        label="Reading files outside the project"
        description={
          policy.outsideReads === "block"
            ? "Refused in every mode, Full access included. Folders you already allowed for the project still work."
            : policy.outsideReads === "always-ask"
              ? "Orvlet asks in every mode, Full access included: allow once, allow the folder for this task, or always for this project."
              : "Orvlet asks first (not in Full access): allow once, allow the folder for this task, or always for this project."
        }
        control={
          <Select
            value={policy.outsideReads ?? "ask"}
            disabled={disabled}
            onValueChange={(value) => {
              const { outsideReads: _previous, ...rest } = policy;
              void onChange(value === "block" || value === "always-ask" ? { ...rest, outsideReads: value } : rest);
            }}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label={`${title} reading files outside the project`}
              data-testid={`${testIdPrefix}-outside-reads`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ask" data-testid={`${testIdPrefix}-outside-reads-ask`}>
                Ask
              </SelectItem>
              <SelectItem value="always-ask" data-testid={`${testIdPrefix}-outside-reads-always-ask`}>
                Ask, also in Full access
              </SelectItem>
              <SelectItem value="block" data-testid={`${testIdPrefix}-outside-reads-block`}>
                Block
              </SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Changing files outside the project"
        description={
          policy.outsideWrites === "block"
            ? "Write, Edit and notebook edits outside the project folders are refused in every mode, Full access included. Folders you already allowed for the project still work."
            : "Orvlet asks first (not in Full access): allow once, allow the folder for this task, or always for this project."
        }
        control={
          <Select
            value={policy.outsideWrites ?? "ask"}
            disabled={disabled}
            onValueChange={(value) => {
              const { outsideWrites: _previous, ...rest } = policy;
              void onChange(value === "block" ? { ...rest, outsideWrites: value } : rest);
            }}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label={`${title} changing files outside the project`}
              data-testid={`${testIdPrefix}-outside-writes`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ask" data-testid={`${testIdPrefix}-outside-writes-ask`}>
                Ask
              </SelectItem>
              <SelectItem value="block" data-testid={`${testIdPrefix}-outside-writes-block`}>
                Block
              </SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <MaskedFilesRow title={title} policy={policy} disabled={disabled} testIdPrefix={testIdPrefix} onChange={onChange} />
      <UnixSocketRow
        title={title}
        field="allowUnixSockets"
        label="Unix sockets sandboxed commands may use"
        description="One socket file per line, such as the Docker socket. A sandboxed command with the network off or limited to the allowlist can connect to exactly these sockets and no other."
        placeholder={"/var/run/docker.sock"}
        policy={policy}
        disabled={disabled}
        testIdPrefix={testIdPrefix}
        onChange={onChange}
      />
      <UnixSocketRow
        title={title}
        field="denyUnixSockets"
        label="Unix sockets sandboxed commands may never use"
        description="One socket file per line. Refused even when the network is on, and when the same socket is also listed as allowed."
        placeholder={"~/.ssh/agent.sock"}
        policy={policy}
        disabled={disabled}
        testIdPrefix={testIdPrefix}
        onChange={onChange}
      />
      <SettingsRow
        label="Memory limit for shell commands"
        description="Off by default. A command whose processes use more memory than this is stopped, with a notice, before a runaway build stalls the Mac."
        control={
          <Select
            value={policy.memoryLimitMb === undefined ? "off" : String(policy.memoryLimitMb)}
            disabled={disabled}
            onValueChange={(value) => {
              const { memoryLimitMb: _previous, ...rest } = policy;
              void onChange(value === "off" ? rest : { ...rest, memoryLimitMb: Number(value) });
            }}
          >
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label={`${title} memory limit for shell commands`} data-testid={`${testIdPrefix}-memory-limit`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="off">Off</SelectItem>
              {MEMORY_LIMIT_CHOICES_MB.map((mb) => (
                <SelectItem key={mb} value={String(mb)} data-testid={`${testIdPrefix}-memory-limit-${mb}`}>
                  {mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}
                </SelectItem>
              ))}
              {policy.memoryLimitMb !== undefined && !MEMORY_LIMIT_CHOICES_MB.includes(policy.memoryLimitMb) ? (
                <SelectItem value={String(policy.memoryLimitMb)}>{policy.memoryLimitMb} MB</SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        }
      />
      <SwitchRow
        label="Stop idle background shells when memory is low"
        description="A background command that wrote nothing for 5 minutes is stopped, with a notice, while this Mac is under memory pressure."
        checked={policy.reapIdleShells === true}
        disabled={disabled}
        testId={`${testIdPrefix}-reap-idle`}
        onChange={(checked) => {
          const { reapIdleShells: _previous, ...rest } = policy;
          void onChange(checked ? { ...rest, reapIdleShells: true } : rest);
        }}
      />
      <SwitchRow
        label="Ask before permanently deleting files"
        description="Commands such as rm, rmdir, unlink, find -delete and git clean, and patches that delete a file, ask in every mode except Turbo, even with Edit automatically, Full access or automatic sandbox approval. Turn off to let the mode decide."
        checked={policy.deletions !== "mode"}
        disabled={disabled}
        testId={`${testIdPrefix}-deletions`}
        onChange={(checked) => {
          const { deletions: _previous, ...rest } = policy;
          void onChange(checked ? rest : { ...rest, deletions: "mode" });
        }}
      />
      <SettingsRow
        label="Decline automatically"
        description="Prompts of the kinds you check are declined without asking, and the model is told why. Approvals stay on for everything else."
        control={null}
        detail={
          <div className="grid gap-2 sm:grid-cols-2">
            {APPROVAL_AUTO_REJECT_KINDS.map((kind) => {
              const id = `${baseId}-${kind}`;
              const entry = AUTO_REJECT_LABELS[kind];
              return (
                <label key={kind} htmlFor={id} className="flex min-w-0 items-start gap-2">
                  <Checkbox
                    id={id}
                    className="mt-0.5"
                    checked={rejected.has(kind)}
                    disabled={disabled}
                    data-testid={`${testIdPrefix}-auto-reject-${kind}`}
                    onCheckedChange={(checked) => toggleReject(kind, checked === true)}
                  />
                  <span className="min-w-0">
                    <span className="block text-ui-base text-foreground">{entry.label}</span>
                    <span className="block text-ui-sm text-foreground-subtle">{entry.description}</span>
                  </span>
                </label>
              );
            })}
          </div>
        }
      />
    </>
  );
}

export { parseMaskedFilesDraft, parseUnixSocketDraft } from "@/settings/CommandSandboxCredentialRows.js";
