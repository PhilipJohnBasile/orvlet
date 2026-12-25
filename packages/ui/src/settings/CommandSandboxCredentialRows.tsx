import { useEffect, useState } from "react";
import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import { maskedFileEntryProblem, type MaskedFileEntry } from "@orvlet/shared/credential-masking";
import { unixSocketEntryProblem } from "@orvlet/shared/unix-socket-rules";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/**
 * Credential and socket rows of a command sandbox policy (specs/command-sandbox.md, "Unix sockets" and
 * "Credential masking"; rows 1898 and 1809).
 */

/** One socket path per line (row 1898): valid entries without duplicates, and the invalid ones named. */
export function parseUnixSocketDraft(draft: string): { entries: string[]; invalid: string[] } {
  const entries: string[] = [];
  const invalid: string[] = [];
  for (const line of draft.split(/\n+/u)) {
    const entry = line.trim();
    if (!entry) continue;
    const problem = unixSocketEntryProblem(entry);
    if (problem) invalid.push(`${entry} (${problem})`);
    else if (!entries.includes(entry)) entries.push(entry);
  }
  return { entries, invalid };
}

/** `path` masks the whole file; `path :: pattern` masks only what the pattern matches (row 1809). */
export function parseMaskedFilesDraft(draft: string): { entries: MaskedFileEntry[]; invalid: string[] } {
  const entries: MaskedFileEntry[] = [];
  const invalid: string[] = [];
  for (const line of draft.split(/\n+/u)) {
    const text = line.trim();
    if (!text) continue;
    const split = text.indexOf(" :: ");
    const entry: MaskedFileEntry = split < 0 ? { path: text } : { path: text.slice(0, split).trim(), spans: [text.slice(split + 4).trim()] };
    const problem = maskedFileEntryProblem(entry);
    if (problem) invalid.push(`${text} (${problem})`);
    else entries.push(entry);
  }
  // The same path on several lines: patterns together; a line without a pattern masks the whole file.
  const byPath = new Map<string, MaskedFileEntry>();
  for (const entry of entries) {
    const current = byPath.get(entry.path);
    if (!current) byPath.set(entry.path, { path: entry.path, ...(entry.spans ? { spans: [...entry.spans] } : {}) });
    else if (!entry.spans || !current.spans) byPath.set(entry.path, { path: entry.path });
    else byPath.set(entry.path, { path: entry.path, spans: [...new Set([...current.spans, ...entry.spans])] });
  }
  return { entries: [...byPath.values()], invalid };
}

function maskedFilesDraftOf(entries: readonly MaskedFileEntry[] | undefined): string {
  return (entries ?? []).flatMap((entry) => (entry.spans?.length ? entry.spans.map((span) => `${entry.path} :: ${span}`) : [entry.path])).join("\n");
}

export function MaskedFilesRow({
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
  const stored = maskedFilesDraftOf(policy.maskedFiles);
  const [draft, setDraft] = useState(stored);
  useEffect(() => {
    setDraft(stored);
  }, [stored]);
  const parsed = parseMaskedFilesDraft(draft);
  const dirty = maskedFilesDraftOf(parsed.entries) !== stored;
  return (
    <SettingsRow
      label="Credential files shown masked"
      description="One file per line, such as ~/.aws/credentials. Sandboxed commands cannot read the real file; they get a copy with secrets replaced by sentinels (the path is in ORVLET_MASKED_FILES), and the agent's Read tool shows the same copy. Add ' :: pattern' to mask only what a regular expression matches; JSON Web Tokens are always replaced by a token of the same shape."
      control={
        <Button
          type="button"
          size="sm"
          disabled={disabled || !dirty || parsed.invalid.length > 0}
          data-testid={`${testIdPrefix}-masked-files-save`}
          onClick={() => {
            const { maskedFiles: _previous, ...rest } = policy;
            void onChange(parsed.entries.length > 0 ? { ...rest, maskedFiles: parsed.entries } : rest);
          }}
        >
          Save files
        </Button>
      }
      detail={
        <div className="space-y-2">
          <Textarea
            value={draft}
            disabled={disabled}
            aria-label={`${title} credential files shown masked`}
            aria-invalid={parsed.invalid.length > 0}
            placeholder={"~/.aws/credentials :: AKIA[0-9A-Z]{16}\n~/.config/gh/hosts.yml"}
            className="max-w-[520px] font-mono"
            data-testid={`${testIdPrefix}-masked-files`}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          {parsed.invalid.length > 0 ? (
            <p className="text-ui-sm text-foreground" data-testid={`${testIdPrefix}-masked-files-error`}>
              Not usable: {parsed.invalid.join(", ")}
            </p>
          ) : null}
        </div>
      }
    />
  );
}

export function UnixSocketRow({
  title,
  field,
  label,
  description,
  placeholder,
  policy,
  disabled,
  testIdPrefix,
  onChange,
}: {
  title: string;
  field: "allowUnixSockets" | "denyUnixSockets";
  label: string;
  description: string;
  placeholder: string;
  policy: CommandSandboxPolicy;
  disabled: boolean;
  testIdPrefix: string;
  onChange: (policy: CommandSandboxPolicy) => Promise<void>;
}) {
  const stored = (policy[field] ?? []).join("\n");
  const [draft, setDraft] = useState(stored);
  useEffect(() => {
    setDraft(stored);
  }, [stored]);
  const parsed = parseUnixSocketDraft(draft);
  const dirty = parsed.entries.join("\n") !== stored;
  const slug = field === "allowUnixSockets" ? "allow-sockets" : "deny-sockets";
  return (
    <SettingsRow
      label={label}
      description={description}
      control={
        <Button
          type="button"
          size="sm"
          disabled={disabled || !dirty || parsed.invalid.length > 0}
          data-testid={`${testIdPrefix}-${slug}-save`}
          onClick={() => {
            const { [field]: _previous, ...rest } = policy;
            void onChange(parsed.entries.length > 0 ? { ...rest, [field]: parsed.entries } : rest);
          }}
        >
          Save sockets
        </Button>
      }
      detail={
        <div className="space-y-2">
          <Textarea
            value={draft}
            disabled={disabled}
            aria-label={`${title} ${label}`}
            aria-invalid={parsed.invalid.length > 0}
            placeholder={placeholder}
            className="max-w-[520px] font-mono"
            data-testid={`${testIdPrefix}-${slug}`}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          {parsed.invalid.length > 0 ? (
            <p className="text-ui-sm text-foreground" data-testid={`${testIdPrefix}-${slug}-error`}>
              Not usable: {parsed.invalid.join(", ")}
            </p>
          ) : null}
        </div>
      }
    />
  );
}
