export type BuiltinOrvletSlashCommandHelpEntry = {
  aliases?: readonly string[];
  details: readonly string[];
  name: string;
  summary: string;
  usage: string;
};

export const BUILTIN_ORVLET_SLASH_COMMAND_HELP_ENTRIES: readonly BuiltinOrvletSlashCommandHelpEntry[] =
  [
    {
      details: [
        "Shows command-center help locally without creating a session or sending a model prompt.",
        "Pass a command name with or without the leading slash for command-specific help.",
      ],
      name: "help",
      summary: "Show this slash command help.",
      usage: "/help [command]",
    },

    {
      details: ["Runs the core manual compaction path and forwards optional summary instructions."],
      name: "compact",
      summary: "Compact the current conversation with optional instructions.",
      usage: "/compact [instructions]",
    },
    {
      details: [
        "Re-reads AGENTS.md and the other instruction files, the skill catalog, the memory index and extension context for this task.",
        "Runs locally and sends nothing to the model; the next message uses what was reloaded.",
      ],
      name: "reload",
      summary: "Reload instructions, skills and the memory index.",
      usage: "/reload",
    },
    {
      details: [
        "Gives this task a new prompt cache key, so the model's server starts a fresh cache (for example a new llama.cpp slot) while the conversation stays the same.",
        "Runs locally and sends nothing to the model. Providers without a per-task cache key have nothing to reset.",
      ],
      name: "reset-cache",
      summary: "Start a fresh provider prompt cache for this task.",
      usage: "/reset-cache",
    },
    {
      details: [
        "Shows how the last request filled the model's context window: system prompt, tools, instructions, memory, skills, conversation and free space.",
        "Runs locally and sends nothing to the model.",
      ],
      aliases: ["status"],
      name: "context",
      summary: "Show the current context usage breakdown.",
      usage: "/context",
    },
    {
      details: [
        "Shows a read-only Git patch for unstaged (default) or staged tracked changes; unstaged also lists untracked filenames.",
        "Desktop opens the existing Git review pane. No model request is made.",
      ],
      name: "diff",
      summary: "Inspect changes in the current workspace.",
      usage: "/diff [unstaged|staged]",
    },
    {
      details: [
        "Opens the existing @ mention picker in an interactive composer, keeping draft attachments.",
        "Headless clients explain how to use @path in a normal prompt; this command itself sends nothing.",
      ],
      name: "mention",
      summary: "Choose a reference for the next prompt.",
      usage: "/mention",
    },
    {
      details: [
        "Checks model providers, the default model, the command sandbox, Git and the GitHub CLI, language servers, MCP servers and free disk space.",
        "Runs only on this computer and uploads nothing; each problem comes with a fix.",
      ],
      name: "doctor",
      summary: "Check this setup and suggest fixes.",
      usage: "/doctor",
    },
    {
      details: [
        "Prints the last request this session sent to its model: provider, model, endpoint, headers and body, with credentials removed.",
        "The request is kept in memory only; nothing is written to disk or sent anywhere.",
      ],
      name: "request",
      summary: "Show the last model request (credentials removed).",
      usage: "/request",
    },
    {
      details: [
        "Prints the rate-limit headers each provider sent on its last response: what is left, the limit and when it resets.",
        "The values are the provider's own; Orvlet never estimates them. Nothing is sent to the model.",
      ],
      name: "limits",
      summary: "Show provider rate limits and reset times.",
      usage: "/limits",
    },
    {
      details: [
        "Prefills this task's last prompt into its own Orvlet Engine cache partition without generating anything.",
        "Only the built-in Orvlet Engine supports it; other providers send nothing. It runs no tools and is never retried.",
      ],
      name: "warm-cache",
      summary: "Warm this task's engine prompt cache.",
      usage: "/warm-cache",
    },
    {
      details: [
        "Runs a normal agent turn that inspects the current workspace and creates or updates AGENTS.md.",
        "Existing AGENTS.md files should be edited rather than overwritten.",
        "This command targets the workspace root, not the user default ~/.orvlet/AGENTS.md.",
      ],
      name: "init",
      summary: "Create or update workspace AGENTS.md instructions.",
      usage: "/init [notes]",
    },
    {
      details: [
        "Starts a durable expert workflow in yolo mode when called with a task.",
        "Use status, resume, or stop to manage the latest or a named workflow run.",
      ],
      name: "expert",
      summary: "Run or manage the expert workflow.",
      usage: "/expert [status|resume|stop|<task>]",
    },
    {
      aliases: ["variant"],
      details: [
        "In the TUI, type /effort or /variant to open composer suggestions.",
        "Submitting the empty command or list shows the current and selectable efforts as text.",
        "Use a listed level to switch the current session reasoning effort.",
      ],
      name: "effort",
      summary: "Show or switch the current session reasoning effort.",
      usage: "/effort [list|<level>]",
    },
    {
      details: [
        "Lists this session's dynamic workflow runs with server-decided status and resumability.",
        "cancel without a run id cancels the only in-flight run, or lists candidates when there are several.",
        "resume asks the server; a run the server refuses reports the structured reason.",
      ],
      name: "dwf",
      summary: "List, cancel, or resume dynamic workflow runs.",
      usage: "/dwf [list|cancel [runId]|resume <runId>]",
    },
    {
      details: [
        "In the TUI, opens a checkpoint picker when called without arguments.",
        "Use latest or a specific checkpoint id to bypass the picker.",
      ],
      name: "fork",
      summary: "Fork a new session from a workspace checkpoint.",
      usage: "/fork [latest|checkpointId]",
    },
    {
      details: [
        "Lists MCP server status by default.",
        "Use connect or disconnect with a configured server name to manage the session connection.",
      ],
      name: "mcp",
      summary: "Show or manage configured MCP servers.",
      usage: "/mcp [list|status|connect <server>|disconnect <server>]",
    },
    {
      aliases: ["plugin"],
      details: [
        "Opens a TUI plugin panel when called without arguments.",
        "Rows show ✓ for enabled plugins and ○ for disabled plugins.",
        "Use enable or disable with a plugin id to persist the switch in user config.",
        "Plugin capability changes apply to new sessions.",
      ],
      name: "plugins",
      summary: "Open the plugin manager.",
      usage: "/plugins [list|enable <plugin>|disable <plugin>]",
    },
    {
      details: [
        "Shows the current permission mode when submitted without arguments.",
        "Interactive TUI composer input opens a local picker before submit.",
        "Switchable modes are plan, build, edit, and yolo.",
        "Picker rows and explicit input submit /mode <mode> commands.",
      ],
      name: "mode",
      summary: "Show or switch the current permission mode.",
      usage: "/mode [plan|build|edit|yolo]",
    },
    {
      details: [
        "Shows the current and selectable models when called without arguments or with list.",
        "Use a provider/model id to select a model with its default reasoning effort; use /effort to change the effort.",
        "/model <name> [effort] [speed] applies the choice directly: <name> is a model id, id suffix or label, effort one of the model's reasoning levels, speed one of fast, standard, flex or auto. An unknown word is answered with the valid ones and nothing changes.",
        "/model recent (Alt+M in the terminal UI) offers the last few models you switched to.",
      ],
      name: "model",
      summary: "Show or switch the current session model.",
      usage: "/model [list|recent|<model> [effort] [speed]]",
    },
    {
      aliases: ["clear"],
      details: ["Starts a fresh root session and resets the TUI session projection."],
      name: "new",
      summary: "Start a fresh session in the TUI.",
      usage: "/new",
    },
    {
      aliases: ["continue"],
      details: [
        "In the TUI, opens a session picker when called without arguments; type to search.",
        "--all lists sessions of every directory; --sort created orders them by creation time.",
        "Resumes a specific session id when provided.",
        "/continue resumes the latest root session for the current directory.",
      ],
      name: "resume",
      summary: "Resume a saved session.",
      usage: "/resume [sessionId]",
    },
    {
      details: [
        "In the TUI, opens a checkpoint picker when called without arguments.",
        "Use status to show the latest checkpoint, or latest/a checkpoint id to restore directly.",
      ],
      name: "rewind",
      summary: "Inspect or restore workspace checkpoints.",
      usage: "/rewind [latest|checkpointId]",
    },
    {
      details: [
        "Without a name, lists discoverable skills for the current working directory.",
        "With a name, rewrites the next prompt so the Skill tool must load that skill first.",
      ],
      name: "skill",
      summary: "List skills, or force the next prompt to load one.",
      usage: "/skill [<skill-name> [task]]",
    },
    {
      aliases: ["target"],
      details: [
        "Shows the current session goal when called without arguments.",
        "Setting a new objective overwrites an existing goal; replace is an explicit alias.",
        "Use pause, resume, or clear to manage the current goal.",
      ],
      name: "goal",
      summary: "Show or set the current session goal.",
      usage: "/goal [pause|resume|clear|replace <objective>|<objective>]",
    },
    {
      details: [
        "Shows this task's working folder, its project folder and any additional project folders.",
        "Runs in the task's agent and sends nothing to the model.",
      ],
      name: "pwd",
      summary: "Show this task's working folder.",
      usage: "/pwd",
    },
    {
      details: [
        "Moves this task's working folder to another folder inside its project (or an additional project folder); later tool calls run there.",
        "/cd alone returns to the project folder. A folder outside the project is refused; the project itself never changes.",
      ],
      name: "cd",
      summary: "Change this task's working folder inside its project.",
      usage: "/cd [folder]",
    },
    {
      details: [
        "Asks this task's model to pick exactly one of the listed options and shows the answer.",
        "Options follow ' -- ', separated by '|'; 'yes/no' alone is a yes-or-no question. Image attachments are sent as context when the model accepts images.",
        "The reply is checked exactly; an answer that is not one of the options fails and is not retried.",
      ],
      name: "decide",
      summary: "Ask the model to pick one answer from a closed set.",
      usage: "/decide <question> -- <option> | <option> [| …]",
    },
    {
      details: [
        "Classifies the text after ' -- ' under a versioned policy file in this project (schema orvlet.content-policy/1) with this task's model.",
        "The answer is one of the policy's labels with high or low confidence, or needs-review; low confidence also needs review. Nothing else is accepted or retried.",
        "The decision record names the policy id, version and digest, the model and the content's hash. Classifying grants no permissions and changes no settings.",
      ],
      name: "classify",
      summary: "Classify content under a policy you define.",
      usage: "/classify <policy file> -- <content>",
    },
  ] as const;

/** Local composition/inspection commands; callers still own catalog precedence and admission. */
export function parseLocalInspectionSlashCommand(text: string): {
  name: "status" | "context" | "diff" | "mention";
  source: "unstaged" | "staged";
  error?: string;
} | null {
  const match = /^\/(status|context|diff|mention)(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!match) return null;
  const name = match[1]!.toLowerCase() as "status" | "context" | "diff" | "mention";
  const args = (match[2] ?? "").trim();
  const valid = name === "diff" ? !args || args === "unstaged" || args === "staged" : !args;
  return {
    name,
    source: args === "staged" ? "staged" : "unstaged",
    ...(!valid
      ? { error: name === "diff" ? "Usage: /diff [unstaged|staged]" : `Usage: /${name}` }
      : {}),
  };
}
