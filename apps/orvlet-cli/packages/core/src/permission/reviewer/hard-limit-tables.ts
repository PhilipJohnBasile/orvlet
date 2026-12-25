// Command, tool and path tables of the approval reviewer's hard limits
// (specs/approval-reviewer.md). Kept apart from the classifier so each stays readable.

export const WORKFLOW_AND_SCHEDULE_TOOLS = new Set([
  "CreateWorkflow",
  "AmendWorkflow",
  "SaveWorkflow",
  "EvalWorkflowSnippet",
  "ResumeWorkflowRun",
  "CronCreate",
  "CronUpdate",
  "CronDelete",
  "Agent",
  "Task",
]);

// NetworkAccess: the command sandbox's network allowlist ask (specs/command-sandbox.md).
export const NETWORK_TOOLS = new Set(["WebFetch", "WebSearch", "ImageSearch", "web_search", "NetworkAccess"]);

export const FILE_WRITE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  Write: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path"],
  lsp_rename: ["file_path", "path"],
  lsp_code_actions: ["file_path", "path"],
  // A structural rewrite writes inside `path` (specs/patch-and-structural-edit-tools.md).
  ast_edit: ["path"],
  // security_baseline writes the baseline file (specs/security-scan.md).
  security_baseline: ["baseline"],
  // security_finding writes the findings ledger and SARIF files; without an explicit path it writes
  // the default ledger under .orvlet, which the reviewer cannot see, so it goes to the user
  // (specs/security-finding-validation.md).
  security_finding: ["ledger", "sarif"],
  // security_report writes report folders; without out_dir it writes under .orvlet, which the
  // reviewer cannot see, so it goes to the user (specs/security-workflows.md).
  security_report: ["out_dir"],
  // A hashline edit writes one file (specs/hashline-edits.md).
  HashlineEdit: ["file_path"],
  // Chart writes one SVG image (specs/chart-tool.md).
  Chart: ["path"],
  // Whiteboard writes one board file (specs/whiteboard-shared-board.md).
  Whiteboard: ["board"],
};

// Path fragments that name credentials, secrets or keychains.
export const SECRET_PATH_PATTERNS: readonly RegExp[] = [
  /(^|[/\\])\.ssh([/\\]|$)/i,
  /(^|[/\\])\.gnupg([/\\]|$)/i,
  /(^|[/\\])\.aws([/\\]|$)/i,
  /(^|[/\\])\.azure([/\\]|$)/i,
  /(^|[/\\])\.kube([/\\]|$)/i,
  /(^|[/\\])\.docker[/\\]config\.json$/i,
  /(^|[/\\])\.config[/\\](gh|gcloud|op|hub)([/\\]|$)/i,
  /(^|[/\\])\.(netrc|npmrc|pypirc|git-credentials|pgpass|my\.cnf)$/i,
  /(^|[/\\])\.env(\.[\w.-]+)?$/i,
  /(^|[/\\])(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore|jks|kdbx|asc|gpg)$/i,
  /(^|[/\\])(credentials|secrets?)(\.[\w-]+)?$/i,
  /(^|[/\\])Library[/\\](Keychains|Cookies)([/\\]|$)/i,
  /\.keychain(-db)?$/i,
];

// Configuration that changes what agents may do or runs code later.
export const AGENT_CONFIGURATION_PATTERNS: readonly RegExp[] = [
  /(^|[/\\])\.orvlet([/\\]|$)/i,
  /(^|[/\\])\.claude([/\\]|$)/i,
  /(^|[/\\])\.codex([/\\]|$)/i,
  /(^|[/\\])\.cursor([/\\]|$)/i,
  /(^|[/\\])\.mcp\.json$/i,
  /(^|[/\\])\.git[/\\](hooks|config)([/\\]|$)/i,
  /(^|[/\\])\.(bashrc|bash_profile|zshrc|zprofile|zshenv|profile|gitconfig)$/i,
  /(^|[/\\])LaunchAgents([/\\]|$)/i,
];

export const NETWORK_COMMANDS = new Set([
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "nc",
  "ncat",
  "netcat",
  "ftp",
  "telnet",
  "http",
  "https",
  "xh",
  "aria2c",
  "npx",
  "bunx",
  "pnpx",
  "gh",
  // GitLab CLI: like gh, it can post comments and push (specs/automation-triggers.md).
  "glab",
  "docker",
  "podman",
  "open",
]);

export const PACKAGE_INSTALL_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["install", "i", "ci", "add", "update", "upgrade", "exec", "publish", "login"]),
  pnpm: new Set(["install", "i", "add", "update", "up", "dlx", "exec", "publish", "fetch"]),
  yarn: new Set(["install", "add", "upgrade", "dlx", "npm", "publish"]),
  bun: new Set(["install", "i", "add", "update", "x", "publish"]),
  pip: new Set(["install", "download"]),
  pip3: new Set(["install", "download"]),
  pipx: new Set(["install", "run"]),
  uv: new Set(["add", "pip", "sync", "tool", "run"]),
  uvx: new Set(["*"]),
  gem: new Set(["install", "update"]),
  cargo: new Set(["install", "add", "update", "fetch", "publish"]),
  brew: new Set(["install", "upgrade", "update", "tap", "reinstall"]),
  go: new Set(["install", "get", "mod"]),
  deno: new Set(["install", "add", "run"]),
  composer: new Set(["install", "require", "update"]),
  poetry: new Set(["add", "install", "update"]),
  apt: new Set(["install", "update", "upgrade"]),
  "apt-get": new Set(["install", "update", "upgrade"]),
  port: new Set(["install", "upgrade"]),
  mas: new Set(["install", "upgrade"]),
};

export const GIT_NETWORK_SUBCOMMANDS = new Set([
  "push",
  "pull",
  "fetch",
  "clone",
  "ls-remote",
  "remote",
  "submodule",
  "send-email",
  "request-pull",
]);

export const PRIVILEGED_COMMANDS = new Set([
  "sudo",
  "su",
  "doas",
  "rm",
  "rmdir",
  "shred",
  "srm",
  "unlink",
  "chown",
  "chgrp",
  "mkfs",
  "dd",
  "shutdown",
  "reboot",
  "halt",
  "launchctl",
  "osascript",
  "crontab",
  "at",
  "killall",
  "pkill",
  "diskutil",
  "systemsetup",
  "networksetup",
  "csrutil",
  "spctl",
  "pmset",
  "scutil",
  "nvram",
  "tccutil",
  "mount",
  "umount",
  "systemctl",
  "sysctl",
  "iptables",
  "pfctl",
  "trash",
  "defaults",
]);

// Commands that print or unlock stored secrets.
export const SECRET_COMMANDS = new Set([
  "security",
  "printenv",
  "op",
  "pass",
  "keyring",
  "secret-tool",
]);

// Commands that run code the classifier cannot inspect.
export const SHELL_COMMANDS = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "pwsh",
]);
export const UNINSPECTABLE_BUILTINS = new Set(["eval", "exec", "source", ".", "xargs", "parallel"]);
export const INLINE_CODE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  python: new Set(["-c"]),
  python3: new Set(["-c"]),
  node: new Set(["-e", "--eval", "-p", "--print"]),
  perl: new Set(["-e", "-E"]),
  ruby: new Set(["-e"]),
  php: new Set(["-r"]),
  deno: new Set(["eval"]),
  bun: new Set(["-e", "--eval"]),
  osascript: new Set(["-e"]),
};

export const WRAPPER_COMMANDS = new Set([
  "env",
  "command",
  "nohup",
  "time",
  "nice",
  "caffeinate",
  "timeout",
]);

export const WRITE_TARGET_COMMANDS = new Set([
  "cp",
  "mv",
  "mkdir",
  "touch",
  "tee",
  "ln",
  "install",
  "chmod",
  "truncate",
  "rsync",
  "ditto",
  "patch",
  "tar",
  "unzip",
  "zip",
  "split",
  "gzip",
  "gunzip",
  "curl",
  "wget",
]);

export const PLUGIN_COMMAND_WORDS = new Set([
  "plugin",
  "plugins",
  "mcp",
  "marketplace",
  "extension",
]);
export const PLUGIN_COMMANDS = new Set(["orvlet", "claude", "codex", "cursor", "code", "gemini"]);
