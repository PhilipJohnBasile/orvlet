import type { PresentationSurface } from "@orvlet/core";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import type { parseGlobalArgs } from "./arguments.js";
import type { CliPermissionMode, CliResumeRequest, RunDependencies } from "./cli-types.js";
import { runAcpCommand } from "./acp-command.js";
import { runCommandsCommand } from "./commands-command.js";
import { runPluginsCommand } from "./plugins-command.js";
import { runDoctor, runOrvletProtocolCommand, writeHelp } from "./run-builtin-commands.js";
import { commandName, pluginsCommandFlags } from "./run-options.js";
import { runSkillsCommand } from "./skills-command.js";
import { runTuiCommand } from "./tui-command.js";
import { runExecCommand } from "./exec-command.js";
import { runReviewCommand } from "./review/review-command.js";
import { runTriageCommand } from "./triage-command.js";
import { runDoctorStorageCommand } from "./doctor-storage-command.js";
import { runDoctorAnalyseCommand } from "./doctor-analyse-command.js";

interface CliCommandDispatchInput {
  ctx: RunContext;
  options: GlobalOptions;
  commandDeps: RunDependencies;
  parsed: ReturnType<typeof parseGlobalArgs>;
  command: string;
  version: string;
  mode: CliPermissionMode | undefined;
  resumeRequest: CliResumeRequest;
  toolDisallowlist: readonly string[] | undefined;
  forceMcs: boolean;
  presentationSurface: PresentationSurface;
  workingDirectory: string;
  restricted: boolean;
  acpModel: string | undefined;
  agentProfile: string | undefined;
  caps?: { maxTurns?: number; maxCostUsd?: number; tokenBudget?: number };
}

export async function dispatchCliCommand({
  ctx,
  options,
  commandDeps,
  parsed,
  command,
  version,
  mode,
  resumeRequest,
  toolDisallowlist,
  forceMcs,
  presentationSurface,
  workingDirectory,
  restricted,
  acpModel,
  agentProfile,
  caps,
}: CliCommandDispatchInput): Promise<number> {
  switch (command) {
    case "exec":
      return await runExecCommand(
        ctx,
        {
          positionals: parsed.positionals.slice(1),
          approvalPolicy: parsed.values["approval-policy"] as string | undefined,
          fork: parsed.values.fork as string | undefined,
          verbatim: parsed.values.verbatim === true,
          outputSchemaPath: parsed.values["output-schema"] as string | undefined,
          outputLastMessagePath: parsed.values["output-last-message"] as string | undefined,
          mode,
          attachments: parsed.values.attach ?? [],
          resumeRequest,
          toolDisallowlist,
          sessionChoices: {
            ...(acpModel ? { model: acpModel } : {}),
            ...(agentProfile ? { agentProfile } : {}),
          },
          presentationSurface,
          workingDirectory,
          restricted,
          ...(caps ? { caps } : {}),
        },
        options,
        commandDeps,
        version,
      );
    case "review":
      return await runReviewCommand(
        ctx,
        {
          positionals: parsed.positionals.slice(1),
          uncommitted: parsed.values.uncommitted === true,
          staged: parsed.values.staged === true,
          base: parsed.values.base as string | undefined,
          commit: parsed.values.commit as string | undefined,
          ...(acpModel ? { model: acpModel } : {}),
          workingDirectory,
        },
        options,
        commandDeps,
        version,
      );
    case "acp":
      return await runAcpCommand(ctx, options, commandDeps, version, acpModel, {
        ...(typeof parsed.values.listen === "string" ? { listen: parsed.values.listen } : {}),
        printToken: parsed.values["print-token"] === true,
      });
    case "help":
      writeHelp(ctx.stdout, options.locale, options.detectedLocale);
      return 0;
    case "version":
      ctx.stdout.write(`orvlet ${version}\n`);
      return 0;
    case "agent-server":
    case "app-server":
      return await runOrvletProtocolCommand(
        ctx,
        options,
        commandDeps,
        presentationSurface,
        parsed.values["prepare-storage"] === true,
      );
    case "triage":
      return await runTriageCommand(ctx, {
        ...(typeof parsed.values.agent === "string" ? { agent: parsed.values.agent } : {}),
        ...(acpModel ? { model: acpModel } : {}),
        version,
      });
    case "doctor":
      // `--analyse` asks the selected model which catalog repairs fit (specs/doctor-repairs.md).
      if (parsed.values.analyse === true || parsed.values.analyze === true) {
        return await runDoctorAnalyseCommand(
          ctx,
          { workingDirectory, ...(acpModel ? { model: acpModel } : {}) },
          options,
          commandDeps,
          version,
        );
      }
      if (parsed.values.storage === true) {
        return runDoctorStorageCommand(ctx, { fix: parsed.values.fix === true, dryRun: parsed.values["dry-run"] === true });
      }
      return await runDoctor(ctx, options, workingDirectory);

    case "commands":
      return await runCommandsCommand(ctx, options, commandDeps, parsed.positionals.slice(1));
    case "plugin":
    case "plugins":
      return await runPluginsCommand(
        ctx,
        options,
        commandDeps,
        parsed.positionals.slice(1),
        pluginsCommandFlags(parsed.values),
      );
    case "skills":
      return await runSkillsCommand(ctx, options, commandDeps, parsed.positionals.slice(1));
    case "tui":
      return await runTuiCommand(
        ctx,
        options,
        commandDeps,
        version,
        mode,
        resumeRequest,
        toolDisallowlist,
        forceMcs,
      );
    default:
      ctx.stderr.write(`Unknown command: ${commandName(parsed.positionals)}\n\n`);
      writeHelp(ctx.stderr, options.locale, options.detectedLocale);
      return 1;
  }
}
