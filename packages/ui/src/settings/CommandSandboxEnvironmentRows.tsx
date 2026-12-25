import { useEffect, useState } from "react";
import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import {
  parseEnvironmentPatternList,
  type ShellEnvironmentInherit,
  type ShellEnvironmentPolicy,
} from "@orvlet/shared/shell-environment";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { CommandSandboxEnvironmentSetRow } from "@/settings/CommandSandboxEnvironmentSetRow.js";

/**
 * Environment rows of a command sandbox policy (specs/shell-environment-policy.md): which inherited
 * variables reach shell commands, agent-started terminals, hooks and stdio MCP servers.
 */

const INHERIT_CHOICES: Array<{
  value: ShellEnvironmentInherit;
  label: string;
  description: string;
}> = [
  {
    value: "all",
    label: "All",
    description: "Every variable of the agent's environment, except secret-looking ones.",
  },
  {
    value: "core",
    label: "Core only",
    description:
      "Only HOME, PATH, SHELL, USER, the temporary folder, locale and terminal variables.",
  },
  {
    value: "none",
    label: "None",
    description: "No inherited variables; only the ones listed below.",
  },
];

type PatternField = "include" | "exclude" | "secretAllowlist";

const PATTERN_FIELDS: Array<{
  field: PatternField;
  label: string;
  description: string;
  placeholder: string;
}> = [
  {
    field: "include",
    label: "Also include",
    description:
      "Variables inherited in addition to the choice above, for example JAVA_HOME or NVM_*.",
    placeholder: "JAVA_HOME\nNVM_*",
  },
  {
    field: "exclude",
    label: "Never include",
    description: "Variables that are never inherited, whatever else is set.",
    placeholder: "DOCKER_*",
  },
  {
    field: "secretAllowlist",
    label: "Allow these secrets",
    description:
      "Secret-looking variables (tokens, keys, passwords, AWS_*, DATABASE_URL, DSNs, password managers' sessions and URLs with credentials) are removed unless they are listed here.",
    placeholder: "NPM_TOKEN",
  },
];

function withEnvironment(
  policy: CommandSandboxPolicy,
  environment: ShellEnvironmentPolicy,
): CommandSandboxPolicy {
  const empty =
    environment.inherit === "all" &&
    !environment.include?.length &&
    !environment.exclude?.length &&
    !environment.secretAllowlist?.length &&
    !Object.keys(environment.set ?? {}).length;
  const { environment: _previous, ...rest } = policy;
  return empty ? rest : { ...rest, environment };
}

export function CommandSandboxEnvironmentRows({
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
  const environment: ShellEnvironmentPolicy = policy.environment ?? { inherit: "all" };
  const inheritDescription =
    INHERIT_CHOICES.find((choice) => choice.value === environment.inherit)?.description ?? "";
  return (
    <>
      <SettingsRow
        label="Inherited variables"
        description={`${inheritDescription} Applies to shell commands, terminals the agent starts, hooks and MCP servers. An MCP server's own env and project environment variables are always kept.`}
        controlLayout="wide"
        control={
          <Select
            value={environment.inherit}
            disabled={disabled}
            onValueChange={(value) =>
              void onChange(
                withEnvironment(policy, {
                  ...environment,
                  inherit: value as ShellEnvironmentInherit,
                }),
              )
            }
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label={`${title} inherited variables`}
              data-testid={`${testIdPrefix}-env-inherit`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {INHERIT_CHOICES.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {PATTERN_FIELDS.map((entry) => (
        <PatternListRow
          key={entry.field}
          {...entry}
          title={title}
          stored={environment[entry.field] ?? []}
          disabled={disabled}
          testId={`${testIdPrefix}-env-${entry.field}`}
          onSave={(patterns) => {
            const next: ShellEnvironmentPolicy = { ...environment };
            if (patterns.length > 0) next[entry.field] = patterns;
            else delete next[entry.field];
            return onChange(withEnvironment(policy, next));
          }}
        />
      ))}
      <CommandSandboxEnvironmentSetRow
        title={title}
        stored={environment.set ?? {}}
        disabled={disabled}
        testId={`${testIdPrefix}-env-set`}
        onSave={(values) => {
          const next = { ...environment };
          if (Object.keys(values).length > 0) next.set = values;
          else delete next.set;
          return onChange(withEnvironment(policy, next));
        }}
      />
    </>
  );
}

function PatternListRow({
  title,
  label,
  description,
  placeholder,
  stored,
  disabled,
  testId,
  onSave,
}: {
  title: string;
  label: string;
  description: string;
  placeholder: string;
  stored: readonly string[];
  disabled: boolean;
  testId: string;
  onSave: (patterns: string[]) => Promise<void>;
}) {
  const storedText = stored.join("\n");
  const [draft, setDraft] = useState(storedText);
  useEffect(() => {
    setDraft(storedText);
  }, [storedText]);
  const parsed = parseEnvironmentPatternList(draft);
  const dirty = parsed.patterns.join("\n") !== storedText;
  return (
    <SettingsRow
      label={label}
      description={`${description} Names with * and ?, one per line or separated by commas.`}
      control={
        <Button
          type="button"
          size="sm"
          disabled={disabled || !dirty || parsed.invalid.length > 0}
          data-testid={`${testId}-save`}
          onClick={() => void onSave(parsed.patterns)}
        >
          Save
        </Button>
      }
      detail={
        <div className="space-y-2">
          <Textarea
            value={draft}
            disabled={disabled}
            aria-label={`${title} ${label.toLowerCase()}`}
            aria-invalid={parsed.invalid.length > 0}
            placeholder={placeholder}
            className="max-w-[520px] font-mono"
            data-testid={testId}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          {parsed.invalid.length > 0 ? (
            <p className="text-ui-sm text-foreground" data-testid={`${testId}-error`}>
              Not a variable name pattern (letters, digits, _, * and ?): {parsed.invalid.join(", ")}
            </p>
          ) : null}
        </div>
      }
    />
  );
}
