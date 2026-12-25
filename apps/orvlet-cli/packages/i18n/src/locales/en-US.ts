import type { OrvletCopy } from "../types.js";

export const enUS: OrvletCopy = {
  locale: "en-US",
  cli: {
    errors: {
      localeUnsupported: (value) =>
        `Unsupported --locale value: ${value}. Supported locales: en-US, auto.`,
    },
    help: (version) => `orvlet ${version}

Usage:
  orvlet [command] [options]

With no command, orvlet opens the full-screen TUI.

Commands:
  acp        Run an Agent Client Protocol (ACP) agent over stdio for editors such as Zed
  agent run  Run a prompt or a workflow spec without the TUI, here or on a runner (\`agent run --help\`)
  api        Call a running \`orvlet serve\` over its Unix socket (\`api <method> [<json>]\`)
  app-server Run the Orvlet Protocol stdio app server
  attach     Follow and steer a run of a running \`orvlet serve\` (\`attach [<run-id>]\`, \`attach --new <prompt>\`)
  commands   List custom slash commands (\`commands list\`)
  completion Generate shell completions (\`completion bash|zsh|fish\`)
  diagnostics  Local diagnostic recording, off by default and never uploaded (\`diagnostics status|enable|disable|show|export --output <file>|clear\`)
  doctor     Inspect runtime and packaging assumptions
  engine logs  Print the Orvlet Engine's log (\`engine logs --follow --stats\`)
  environment Manage environment profiles for headless runs (\`environment list|add|remove\`)
  env        Runner environments on machines you own, over your SSH (\`env add|check|provision|exec|run|tasks|fetch|routine\`; \`env --help\`)
  eval       Run the project's evaluation cases against models (\`eval --help\`)
  migrate    Run one agent migration across local repositories in order (\`migrate run|status --spec <file>\`)
  exec       Run one prompt headless; anything that would ask is denied (\`exec [--output-schema <file>] [-o <file>] [--json] <prompt|->\`)
  mcp        Manage MCP servers (\`mcp add|remove|list|get|login\`; \`mcp --help\`)
  mcp serve  Serve the running Orvlet app to another app as an MCP server over stdio
  plugins    Manage plugins and marketplaces (\`plugins list|install|uninstall|enable|disable|update|validate|marketplace ...\`; alias: plugin)
  routines   Scheduled routines of this machine, run by its crontab (\`routines add|list|runs|tick|cron\`; \`routines --help\`)
  route      Explain, pin and record which local model is fastest to passing tests (\`route explain|record|import-shootout|pin|unpin|list\`)
  review     Review local changes and print findings (\`review [--uncommitted|--staged|--base <ref>|--commit <sha>|<from>..<to>] [--json]\`)
  research   Code a text/image corpus against a saved rubric and review dataset joins (\`research code|reconcile --help\`)
  runner     Manage SSH runners and move tasks to them (\`runner list|add|remove|check|handoff|attach\`)
  sandbox    Run a command in the OS sandbox (\`sandbox [--cwd <dir>] [--mode read-only|workspace-write] [--network off|on] -- <executable> [args...]\`)
  scenario   Run a fault-injection scenario against a fixture and a local model (\`scenario run --help\`)
  serve      Run the agent headless behind a local API, dashboard and socket (\`serve --help\`)
  service    Install \`serve\` as a user background service (\`service install|status|restart|uninstall\`)
  send       Post a message to a task in the running app, after you confirm it there (\`send <task-id> <message|->\`)
  skills     List local skills (\`skills list\`)
  trust      Trust a folder so its language servers, environment scripts, recipe checks and hooks may run (\`trust [path] [--yes]\`, \`trust --revoke [path]\`, \`trust --list\`)
  tui        Open the terminal UI
  version    Print the CLI version

Options:
  -h, --help       Show help
  -v, --version    Show version
  -p, --prompt <text>  Run a single prompt without opening the TUI (- reads it from standard input)
  --memory-bench   With --prompt, enable automatic Memory extraction and wait before exiting (requires Memory enabled)
  --browser-use <mode> Enable Browser Use backend (supported: headless)
  --surface <surface>  Presentation surface for headless prompts/app-server: terminal or desktop
  --browser-executable <path> Chrome/Chromium executable for headless Browser Use
  --attach <path>  Attach a local file to --prompt; repeat for multiple files
  --cwd <path>     Run this command from the given directory
  --disallowed-tools, --disallowedTools <tools...>
    Remove whole tools for this prompt/TUI run only; saved settings are unchanged.
    Comma or space-separated tool names, e.g. "Bash Edit".
    "Bash(git *)" removes all of Bash; command patterns are not matched.
  --force-mcs      Force mid-conversation system projection for Anthropic providers
  --locale <locale>  UI locale: en-US or auto
  --model <provider>/<model>  Model for new \`acp\` sessions or a --prompt run (default: your default model)
  --agent-profile <id>  Main-agent profile for a --prompt run: reviewer, planner or custom:<name>
  --mode <mode>    Permission mode for --prompt, --target and exec: build (default; anything that would ask is denied), edit, plan, or yolo (Full access, only when given)
  --config <key>=<JSON>  Override CLI runtime configuration for this invocation (repeatable; strings need JSON quotes)
                        logging.format: text/json for an already enabled app console sink (ORVLET_LOG_CONSOLE=1); files stay JSONL
  --enable <feature> / --disable <feature>  Per-run feature switch: mcp, subagent, memory, skill (repeatable)
  --output-schema <file>  exec: check the final message against this JSON Schema (exit code 3 on mismatch)
  -o, --output-last-message <file>  exec: write the final message to this file
  --approval-policy deny  exec: deny anything that would ask (the only policy, and the default)
  --resume <sessionId>  Resume a persisted session by sessionId (sess_...)
  --target <text>  Run or set the session goal in headless mode
  --target-replace Replace any existing session goal set by --target
  -c, --continue        Resume the latest session for the current directory
  --json           Print machine-readable JSON where supported
  --no-color       Disable ANSI colors
  --screen-reader  Plain linear text for screen readers instead of the full-screen interface
  --look <name>    Interface look for this run: retro (default), classic or plain
  --verbose        Print extra diagnostic detail

Slash Commands:
  /help [command]       Show slash command help
  /compact [instructions]  Compact the current conversation
  /reload               Reload instructions, skills and the memory index
  /expert [status|resume|stop|<task>]  Run or manage the expert workflow
  /dwf [list|cancel|resume]  List, cancel, or resume dynamic workflow runs
  /fork [latest|checkpointId]  Fork a new session from a workspace checkpoint
  /mcp [list|status|connect|disconnect]  Show or manage MCP servers
  /mode [mode]          Show or switch permission mode: build, edit, plan, or yolo
  /model [id]           Show or switch the current session model
  /new                  Start a fresh session in the TUI
  /resume [sessionId|--all] [--sort created]  Resume a session, or pick one (this directory, or all)
  /statusline, /title, /vim, /theme, /notifications  Terminal UI preferences (saved in ~/.orvlet/cli/tui.json)
  /rewind [latest|checkpointId]  Show latest checkpoint or restore workspace files
  /skill [name] [task]  List skills, or force the next prompt to load one
  /goal [action]        Show or set the current session goal
`,
  },
  tui: {
    copy: {
      copied: "Copied selected text to clipboard.",
      failed: "Could not copy selected text.",
      unavailable: "Text clipboard copy is not available in this terminal.",
    },
    effort: {
      disabled: "disabled",
      enabled: "enabled",
    },
    input: {
      activeStatusHint: "esc to interrupt",
      busyPlaceholder: "Type to queue input",
      placeholder: "Type a prompt",
      queuedMore: (count) => `+ ${count} more queued`,
      queuedSubmitHint: "Submitted after the next tool call.",
      queuedTitle: (count) => ` Queue (${count}) `,
      title: "Input",
      noHistorySource: "No input history source is configured.",
      noPreviousInput: "No previous input for this project.",
      restoredPreviousInput: "Restored previous input.",
      restoredPreviousInputWithAttachments: (count) =>
        `Restored previous input with ${count} attachment(s).`,
      restorePreviousInputFailed: "Could not restore previous input.",
      typePrompt: "Type a question and press Enter.",
    },
    modelSetupRequired: {
      help: "Configure your own provider, then use /model to select a model.",
      message: "No available models. Configure your own local runtime or API provider.",
      status: "No available models. Configure your own local runtime or API provider.",
      title: "model setup required",
    },

    model: {
      requestFailed: (message) => `Model request failed: ${message}`,
      responseReceived: "Model response received.",
      responseReceivedWithTokens: (tokens) => `Model response received. ${tokens} tokens.`,
      retryScheduled: ({ attempt, delay, maxAttempts, reason }) =>
        `Retrying model request ${attempt}/${Math.max(1, maxAttempts - 1)} in ${delay}: ${reason}`,
      streamStalled: "Model stream stalled.",
    },
    sidebar: {
      subagents: {
        title: "Subagents",
        empty: "No subagents yet.",
        emptyOutput: "No output yet.",
        back: "← Main conversation",
        readonly: "Read-only · Esc to return",
        loading: "Loading subagent output...",
        unavailable: "Subagent output unavailable.",
        retry: "Retry",
        more: "Load more",
        pendingMain: "Main conversation needs your input — return to respond",
        ended: (count) => `Ended (${count})`,
        status: {
          running: "running",
          waiting: "waiting",
          blocked: "blocked",
          success: "completed",
          failed: "failed",
          cancelled: "cancelled",
          lost: "lost",
        },
      },
      api: {
        empty: "No API calls yet.",
        model: "Model",
        more: (count) => `+${count} more`,
        requests: "Requests",
        server: "Server",
      },
      cache: {
        hit: "hit",
        lastHit: "last hit",
        lastMiss: "last miss",
        readWrite: ({ read, write }) => `${read} read / ${write} write`,
        total: "total",
      },
      context: {
        cache: "Cache",
        cacheReadWrite: "Cache R/W",
        inputOutput: "I/O",
        reason: "Reason",
        tokens: "Tokens",
        used: "Used",
        window: "Window",
      },
      modifiedFiles: {
        empty: "No file changes yet.",
        more: (count) => `+${count} more`,
      },
      mcp: {
        empty: "No MCP servers configured.",
        loadFailed: "MCP status unavailable.",
        loading: "Loading MCP status...",
        more: (count) => `+${count} more`,
        servers: "Servers",
        status: {
          connected: "connected",
          connecting: "connecting",
          disabled: "disabled",
          disconnected: "disconnected",
          failed: "failed",
          untrusted: "untrusted",
        },
        summary: ({ connected, total }) => `${connected}/${total} connected`,
        tools: (count) => `${count} ${count === 1 ? "tool" : "tools"}`,
      },
      request: {
        complete: "complete",
        error: "error",
        errorWithStatus: (statusCode) => `error ${statusCode}`,
        pending: "pending",
      },
      status: {
        last: "Last",
      },
      run: {
        draft: "Draft",
        draftChars: (count) => `${count} chars`,
        draftEmpty: "empty",
        messages: "Messages",
        mode: "Mode",
        model: "Model",
        provider: "Provider",
        thought: "Thought",
        trace: "Trace",
        turn: "Turn",
        workspace: "Workspace",
      },
      sections: {
        apis: "APIs",
        context: "Context",
        mcp: "MCP",
        modifiedFiles: "Modified Files",
        run: "Run",
        status: "Status",
        todos: "Todos",
      },
      shellSubtitle: "OpenTUI shell",
      title: "Sidebar",
      todos: {
        empty: "No todos yet.",
        more: (count) => `+${count} more`,
        progress: "Progress",
      },
    },
    status: {
      compactFailed: "Context compression failed.",
      compacted: "Conversation compacted.",
      compacting: "Compressing context...",
      interruptedStreamDiscarded: "Interrupted model stream discarded.",
      modelCalling: "Calling model...",
      permissionRequested: (toolName) => `Permission requested for ${toolName}.`,
      permissionResolved: (toolName) => `Permission resolved for ${toolName}.`,
      ready: "Ready.",
      recoveringStream: "Recovering interrupted model stream...",
      retryingStream: "Retrying model stream...",
      sessionResumed: "Session resumed.",
      targetChanged: (action) => `Target ${action}.`,
      thinking: "Thinking...",
      toolCompleted: (toolName) => `Tool ${toolName} completed.`,
      toolFailed: (toolName) => `Tool ${toolName} failed.`,
      toolPending: (toolName) => `Tool ${toolName} pending.`,
      toolRunning: (toolName) => `Tool ${toolName} running.`,
      turnFailed: "Turn failed.",
    },
    terminal: {
      requiresInteractive: "TUI requires an interactive terminal.",
      starting: "Starting Orvlet... Ctrl+C to exit",
    },
    transcript: {
      compact: {
        completed: "Context compressed",
        failed: "Context compression failed",
        interrupted: "Context compression interrupted",
        retry: (command) => `Ctrl-R to retry ${command}`,
        retrying: ({ attempt, maxAttempts }) =>
          maxAttempts > 0
            ? `Retrying context compression (${attempt}/${maxAttempts})`
            : "Retrying context compression",
        skipped: "Context is up to date; no compression needed",
        started: "Compressing context",
      },
      roles: {
        agent: "Agent",
        system: "System",
        user: "User",
      },
      thought: {
        complete: "Thought",
        thinking: "Thinking...",
      },
      title: "Transcript",
      workflow: {
        actors: "actors:",
        actorRow: ({ name, status }) => `${name} - ${status}`,
        usage: ({ spentTokens }) => `usage: ${spentTokens} tokens`,
        collapsed: ({ label, status, nodesSettled, nodesTotal }) =>
          `Workflow ${label} - ${status} (${nodesSettled}/${nodesTotal} steps)`,
        error: (message) => `error: ${message}`,
        expandHint: "+ to expand",
        collapseHint: "- to collapse",
        log: "log:",
        nodes: ({ nodesSettled, nodesTotal }) => `${nodesSettled}/${nodesTotal} steps settled`,
        result: (preview) => `result: ${preview}`,
        status: {
          completed: "completed",
          errored: "errored",
          pending: "pending",
          running: "running",
          stopped: "stopped",
        },
        stopReason: {
          user: "by you",
          model: "by the agent",
          provider: "model error",
          interrupted: "process exited",
          superseded: "superseded by an amended run",
        },
        truncated: "(truncated - full history in the run journal)",
        interruptedNotice: ({ label, runId }) =>
          `Workflow ${label} was interrupted and can be resumed: /dwf resume ${runId}`,
      },
    },
    selection: {
      defaultHelp: "Enter selects, Esc cancels",
      disabled: (reason) => ` [disabled: ${reason}]`,
      filterLine: ({ filter, help }) =>
        `filter: ${filter || "-"} | ${help ?? "Enter selects, Esc cancels"}`,
      noFilter: "-",
    },
    fileMention: {
      empty: "No matching workspace paths.",
      loading: "Loading workspace paths...",
      row: ({ path, selected }) => `${selected ? ">" : " "} ${path}`,
      title: "Files",
    },
    slash: {
      title: "Commands",
      row: ({ name, selected, summary }) => `${selected ? ">" : " "} /${name}  ${summary}`,
    },
  },
};
