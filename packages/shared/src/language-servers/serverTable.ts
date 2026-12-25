// Built-in language server table (specs/lsp.md, "Server table"), shared by the agent runtime's
// pool and the Local Host's editor pool. Detection only: nothing here installs anything. The install
// and update commands are fixed argv lists that run only when the user presses Install or Update in
// Settings → Language servers (specs/lsp.md, "Language server manager").

export interface LanguageServerInstallCommand {
  /** Executable looked up on PATH (never a shell). */
  program: string;
  args: readonly string[];
}

export interface BuiltinLspServer {
  name: string;
  /** Tried in order; the first executable found is used. */
  binaries: readonly string[];
  args: readonly string[];
  extensionToLanguage: Readonly<Record<string, string>>;
  initializationOptions?: unknown;
  installHint: string;
  /** Absent when the server comes with a toolchain the user installs another way. */
  install?: LanguageServerInstallCommand;
  update?: LanguageServerInstallCommand;
}

const TYPESCRIPT_EXTENSIONS = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
} as const;

export const BUILTIN_LSP_SERVERS: readonly BuiltinLspServer[] = [
  {
    name: "typescript-language-server",
    binaries: ["typescript-language-server"],
    args: ["--stdio"],
    extensionToLanguage: TYPESCRIPT_EXTENSIONS,
    installHint:
      "Install typescript-language-server (for example `npm install -g typescript-language-server typescript`)",
    install: { program: "npm", args: ["install", "-g", "typescript-language-server", "typescript"] },
    update: { program: "npm", args: ["install", "-g", "typescript-language-server@latest", "typescript@latest"] },
  },
  {
    name: "pyright",
    binaries: ["basedpyright-langserver", "pyright-langserver"],
    args: ["--stdio"],
    extensionToLanguage: { ".py": "python", ".pyi": "python" },
    installHint:
      "Install basedpyright or pyright (for example `pip install basedpyright` or `npm install -g pyright`)",
    install: { program: "npm", args: ["install", "-g", "pyright"] },
    update: { program: "npm", args: ["install", "-g", "pyright@latest"] },
  },
  {
    name: "rust-analyzer",
    binaries: ["rust-analyzer"],
    args: [],
    extensionToLanguage: { ".rs": "rust" },
    // Build scripts and proc macros execute project code; a user entry may re-enable them.
    initializationOptions: {
      cargo: { buildScripts: { enable: false } },
      procMacro: { enable: false },
      checkOnSave: false,
    },
    installHint: "Install rust-analyzer (for example `rustup component add rust-analyzer`)",
    install: { program: "rustup", args: ["component", "add", "rust-analyzer"] },
    update: { program: "rustup", args: ["update"] },
  },
  {
    name: "gopls",
    binaries: ["gopls"],
    args: [],
    extensionToLanguage: { ".go": "go" },
    installHint: "Install gopls (for example `go install golang.org/x/tools/gopls@latest`)",
    install: { program: "go", args: ["install", "golang.org/x/tools/gopls@latest"] },
    update: { program: "go", args: ["install", "golang.org/x/tools/gopls@latest"] },
  },
  {
    name: "sourcekit-lsp",
    binaries: ["sourcekit-lsp"],
    args: [],
    extensionToLanguage: { ".swift": "swift" },
    installHint: "Install Xcode or a Swift toolchain, which include sourcekit-lsp",
  },
  {
    name: "clangd",
    binaries: ["clangd"],
    args: [],
    extensionToLanguage: {
      ".c": "c",
      ".h": "c",
      ".cc": "cpp",
      ".cpp": "cpp",
      ".cxx": "cpp",
      ".hpp": "cpp",
      ".hh": "cpp",
      ".m": "objective-c",
      ".mm": "objective-cpp",
    },
    installHint: "Install clangd (Xcode Command Line Tools or LLVM include it)",
  },
];

/** The built-in server that would handle an extension (lower-case, with the dot). */
export function builtinServerForExtension(extension: string): BuiltinLspServer | undefined {
  return BUILTIN_LSP_SERVERS.find((entry) => Object.hasOwn(entry.extensionToLanguage, extension));
}

/** Install hint for an extension that a built-in server would handle. */
export function builtinInstallHint(extension: string): string | undefined {
  const server = builtinServerForExtension(extension);
  return server ? `${server.installHint} and make sure it is on PATH` : undefined;
}

/** A command as the user sees it in the settings page (display only; it is never run through a shell). */
export function formatInstallCommand(command: LanguageServerInstallCommand): string {
  return [command.program, ...command.args].join(" ");
}
