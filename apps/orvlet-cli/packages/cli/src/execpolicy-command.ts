import type { PermissionRuleTestResult } from "@orvlet/core";
import { testLocalProjectPermissionRules } from "@orvlet/bootstrap";

const USAGE = "Usage: orvlet execpolicy check [--cwd <dir>] -- <command>\n";

export interface ExecpolicyCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

// Same wording as Settings (specs/tool-approvals.md, "Shell scripts are opaque").
const FAIL_CLOSED_NOTE =
  "Orvlet cannot read every command this runs (such as a shell script file), so every deny and ask rule applies to it.";

type RuleTester = typeof testLocalProjectPermissionRules;

export function describeCommandRuleTest(result: PermissionRuleTestResult): string {
  if (result.behavior === "none" || !result.rule) {
    return "No rule matches: the task's permission mode decides.";
  }
  const ruleContent = result.rule.ruleContent?.trim();
  const label = ruleContent ? `${result.rule.toolName}(${ruleContent})` : result.rule.toolName;
  const reason = result.rule.reason?.trim();
  const suffix = (reason ? `: ${reason}` : "") + (result.failClosed ? `. ${FAIL_CLOSED_NOTE}` : "");
  switch (result.behavior) {
    case "deny":
      return `Denied by ${label}${suffix}`;
    case "ask":
      return `Asks: ${label}${suffix}`;
    case "allow":
      return `Allowed by ${label}${suffix}`;
  }
}

function parseCommand(
  argv: readonly string[],
): { help: true } | { command: string } | { error: string } {
  if (argv.length === 0 || (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h"))) {
    return { help: true };
  }
  if (argv[0] !== "check") return { error: `Unknown execpolicy command: ${argv[0] ?? ""}` };
  if (argv.length === 2 && (argv[1] === "--help" || argv[1] === "-h")) {
    return { help: true };
  }
  if (argv[1] !== "--") return { error: "Use `--` before the command to check." };
  const command = argv.slice(2).join(" ").trim();
  return command ? { command } : { error: "A command is required after `execpolicy check --`." };
}

export async function runExecpolicyCommand(
  context: ExecpolicyCommandContext,
  testRules: RuleTester = testLocalProjectPermissionRules,
): Promise<number> {
  const parsed = parseCommand(context.argv);
  if ("help" in parsed) {
    context.stdout.write(USAGE);
    return 0;
  }
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n${USAGE}`);
    return 1;
  }

  try {
    const result = await testRules({
      command: parsed.command,
      workingDirectory: context.cwd,
      env: context.env,
    });
    context.stdout.write(`${describeCommandRuleTest(result)}\n`);
    return 0;
  } catch {
    context.stderr.write("Could not read the local permission rules.\n");
    return 1;
  }
}
