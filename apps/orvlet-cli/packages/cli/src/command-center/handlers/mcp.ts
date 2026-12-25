import type { TuiSubmitPromptResult } from "@orvlet/tui";
import type { CommandCenterDeps, CommandCenterMcpStatus } from "../types.js";
import { splitArgs } from "../utils.js";
import { Writable } from "node:stream";
import { isProjectFolderTrusted, resolveHome } from "../../mcp-config/config-files.js";
import { runMcpConfigCommand } from "../../mcp-config/command.js";
import { advanceWizard, startWizard, type WizardOutcome, type WizardState } from "../../mcp-config/wizard.js";

const MCP_COMMAND_USAGE = "Usage: /mcp [list|status|add|connect <server>|disconnect <server>]";

export async function handleMcpCommand(
  args: string,
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  const app = await deps.getApp();
  const [action = "list", serverName] = splitArgs(args);

  if (action === "add" && args.trim().split(/\s+/u).length === 1) {
    return showWizard(deps, startWizard());
  }
  if (action === "wizard" || action === "wizard-secret") {
    const state = wizardSessions.get(deps);
    if (!state) return { mode: deps.getMode?.(), response: "No MCP setup is in progress. Type /mcp add to start." };
    const answer = args.trim().slice(action.length).trim();
    const home = resolveHome(process.env);
    const cwd = deps.workspaceDirectory?.() ?? process.cwd();
    return showWizard(
      deps,
      advanceWizard(state, answer, { projectTrusted: await isProjectFolderTrusted(home, cwd) }),
      cwd,
    );
  }

  if (action === "list" || action === "status") {
    if (!app.listMcpServers) {
      return {
        mode: deps.getMode?.(),
        response: "MCP is not available in this client.",
      };
    }

    const statuses = await app.listMcpServers();
    return {
      mode: deps.getMode?.(),
      response: formatMcpStatusList(statuses),
    };
  }

  if (action === "connect") {
    if (!serverName) {
      return {
        mode: deps.getMode?.(),
        response: MCP_COMMAND_USAGE,
      };
    }
    if (!app.connectMcpServer) {
      return {
        mode: deps.getMode?.(),
        response: "MCP connection management is not available in this client.",
      };
    }
    try {
      const status = await app.connectMcpServer(serverName);
      return {
        mode: deps.getMode?.(),
        response: `MCP server ${formatMcpStatusLine(serverName, status)}.`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        mode: deps.getMode?.(),
        response: `Unable to connect MCP server ${serverName}: ${message}`,
      };
    }
  }

  if (action === "disconnect") {
    if (!serverName) {
      return {
        mode: deps.getMode?.(),
        response: MCP_COMMAND_USAGE,
      };
    }
    if (!app.disconnectMcpServer) {
      return {
        mode: deps.getMode?.(),
        response: "MCP connection management is not available in this client.",
      };
    }
    const status = await app.disconnectMcpServer(serverName);
    return {
      mode: deps.getMode?.(),
      response: status
        ? `MCP server ${formatMcpStatusLine(serverName, status)}.`
        : `MCP server is not connected: ${serverName}`,
    };
  }

  return {
    mode: deps.getMode?.(),
    response: MCP_COMMAND_USAGE,
  };
}

function formatMcpStatusList(statuses: Record<string, CommandCenterMcpStatus>): string {
  const entries = Object.entries(statuses).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return "No MCP servers configured.";
  }

  return [
    "MCP servers:",
    ...entries.map(([name, status]) => `- ${formatMcpStatusLine(name, status)}`),
  ].join("\n");
}

function formatMcpStatusLine(name: string, status: CommandCenterMcpStatus): string {
  const toolCount = status.toolCount === 1 ? "1 tool" : `${status.toolCount} tools`;
  const hidden = status.hiddenToolCount ? `, ${status.hiddenToolCount} hidden by enabledTools/disabledTools` : "";
  const error = status.error ? ` (${status.error})` : "";
  return `${name}: ${status.status} via ${status.transport}; ${toolCount}${hidden}${error}`;
}

const wizardSessions = new WeakMap<CommandCenterDeps, WizardState>();

async function showWizard(
  deps: CommandCenterDeps,
  outcome: WizardOutcome,
  cwd: string = deps.workspaceDirectory?.() ?? process.cwd(),
): Promise<TuiSubmitPromptResult> {
  const mode = deps.getMode?.();
  if (outcome.kind === "cancelled") {
    wizardSessions.delete(deps);
    return { mode, response: "MCP setup cancelled. Nothing was written." };
  }
  if (outcome.kind === "done") {
    wizardSessions.delete(deps);
    let out = "";
    const sink = new Writable({
      write(chunk, _encoding, done) {
        out += String(chunk);
        done();
      },
    });
    const code = await runMcpConfigCommand({
      argv: outcome.argv,
      stdout: sink,
      stderr: sink,
      env: process.env,
      cwd,
      version: "tui",
    });
    return { mode, exitCode: code === 0 ? 0 : 1, response: out.trim() || (code === 0 ? "Server added." : "Could not add the server.") };
  }
  wizardSessions.set(deps, outcome.state);
  const { prompt } = outcome;
  const command = prompt.secret ? "/mcp wizard-secret" : "/mcp wizard";
  return {
    mode,
    response: [outcome.error, `MCP setup: ${prompt.title}`, prompt.help].filter(Boolean).join("\n"),
    selection: {
      title: "Add an MCP server",
      prompt: prompt.title,
      emptyMessage: "",
      help: prompt.help,
      placement: "composer",
      items: [
        {
          id: `mcp-wizard-${outcome.state.step}`,
          command,
          primary: prompt.title,
          input: {
            primary: prompt.title,
            help: prompt.help,
            mask: prompt.secret,
            cancelStatus: "MCP setup cancelled. Type /mcp add to start again.",
            submitStatus: "Answer sent.",
          },
        },
      ],
    },
  };
}
