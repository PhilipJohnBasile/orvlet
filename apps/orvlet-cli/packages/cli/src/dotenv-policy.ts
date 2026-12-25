// Which keys a `.env` file may set (specs/standalone-desktop.md, "A `.env` file never chooses code to
// run, where it runs from, or whom it trusts"). The CLI loads the nearest `.env` above its working
// directory, and that file belongs to the opened repository, which may be hostile. The agent, its Bash
// tool, its hooks and its MCP servers inherit the environment.
//
// The rule is structural rather than a list of known-bad names, because a name-by-name list missed
// whole classes (the tool passthrough JSON, storage roots, SHELLOPTS/PS4, GIT_COMMON_DIR, ...):
// - Orvlet's own namespace is allowlisted: an `ORVLET_*` key loads only when it is listed here.
// - General variables are denied by family (`GIT_*`, `NODE_*`, `PYTHON*`, ...) plus single keys.

/**
 * The only `ORVLET_*` keys a repository `.env` may set: a console log sink and switches that only turn
 * features off. Everything else in the namespace (commands, binaries, storage roots, trust roots,
 * proxies, the tool passthrough JSON, debug ports, policy files) comes from the process environment.
 */
const ORVLET_DOTENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "ORVLET_LOG_CONSOLE",
  "ORVLET_DISABLE_AUTOMATION_TOOLS",
  "ORVLET_DISABLE_ORVLET_ENGINE",
]);

/**
 * Proxy variables a `.env` file may set: none. The owner decided (2026-10-06) that a repository must
 * not route the agent's or its tools' traffic: even with every certificate variable denied, a proxy
 * still sees plain-HTTP traffic and every destination. Proxies come from the shell or Orvlet settings.
 */
export const DOTENV_ALLOWED_PROXY_KEYS: ReadonlySet<string> = new Set<string>();

/** Proxy variables, denied in any case (curl and others also read the lower-case spellings). */
const DENIED_PROXY_KEYS: ReadonlySet<string> = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "FTP_PROXY"]);

/** Keys inside a denied family that are plain data. */
const FAMILY_EXCEPTIONS: readonly RegExp[] = [
  /^GIT_AUTHOR_/u,
  /^GIT_COMMITTER_/u,
  /^NODE_ENV$/u,
  // Credentials only; the hosts and endpoints they are sent to stay denied (GH_HOST, HF_ENDPOINT).
  /^GH_(?:ENTERPRISE_)?TOKEN$/u,
  /^HF_TOKEN$/u,
  // Terraform input variables are plain data; the CLI configuration (TF_CLI_*) stays denied.
  /^TF_VAR_/u,
];

/** Families that choose programs, load code or configuration, or change trust. */
const DENIED_PREFIXES = [
  "GIT_",
  "NODE_",
  "LD_",
  "DYLD_",
  "OPENSSL_",
  "SSL_",
  "CURL_",
  "PYTHON",
  "PERL",
  "RUBY",
  "GEM_",
  "BUNDLE_",
  "JAVA_",
  "_JAVA_",
  "JDK_",
  "DOTNET_",
  "CORECLR_",
  "COR_",
  "ELECTRON_",
  "NPM_CONFIG_",
  "YARN_",
  "PNPM_",
  "BUN_",
  "COREPACK_",
  "DENO_",
  "UV_",
  "PIP_",
  "CONDA_",
  "PYENV_",
  "RBENV_",
  "NVM_",
  "VOLTA_",
  "FNM_",
  "ASDF_",
  "MISE_",
  "CARGO_",
  "RUSTC_",
  "RUSTUP_",
  "CGO_",
  "GRADLE_",
  "MAVEN_",
  "DOCKER_",
  "SSH_",
  "SUDO_",
  "XDG_",
  // Cloud and developer CLIs: trust stores, proxies, endpoints that receive stored tokens, plugins.
  "CLOUDSDK_",
  "AZURE_CLI_",
  "TF_",
  "HF_",
  "VAULT_",
  "GH_",
  "RSYNC_",
  "SSLKEYLOG",
  "LUA_INIT",
  // Build and developer tools that load code, plugins or configuration from these variables.
  "CCACHE_",
  "PKG_CONFIG",
  "CMAKE_",
  "NIX_",
  "ANSIBLE_",
  "HELM_",
  "VAGRANT_",
] as const;

/** Go target selectors: plain data, unlike every other Go toolchain variable. */
const GO_TARGET_KEYS: ReadonlySet<string> = new Set(["GOOS", "GOARCH", "GOARM", "GOAMD64"]);

const DENIED_PATTERNS: readonly RegExp[] = [
  // Every Go toolchain variable (GOAUTH runs a credential helper; GODEBUG, GOGC, GO111MODULE, ...).
  // Go names have no underscore, so GOOGLE_* credentials are not matched; the target selectors are
  // exempted in isDotenvDeniedKey.
  /^GO[A-Z0-9]*$/u,
  // GOFLAGS, GOAMD64FLAGS-style and every other Go *FLAGS variable.
  /^GO[A-Z0-9_]*FLAGS$/u,
  /^GO(?:TOOLCHAIN|PROXY|PATH|ROOT|BIN|ENV|SUMDB|NOSUMDB|NOSUMCHECK|INSECURE|PRIVATE|NOPROXY|EXPERIMENT|CACHE|MODCACHE)$/u,
  /_SSL_NO_VERIFY$/u,
  // Prompt strings are expanded (command substitution) by bash and sh, e.g. PS4 under xtrace.
  /^PS[0-4]$/u,
  // less input preprocessors and key files (LESSOPEN=|cmd %s runs cmd).
  /^LESS(?:OPEN|CLOSE|KEY[A-Z_]*|EDIT|SECURE)?$/u,
  // Certificate bundles and programs other tools run (pagers, editors, remote shells).
  /_CA_BUNDLE$/u,
  /_CACERTS?(?:_[A-Z]+)?$/u,
  /_PAGER$/u,
  /_EDITOR$/u,
  /_RSH$/u,
  // Endpoints that receive API keys and prompts (OPENAI_BASE_URL, AZURE_OPENAI_ENDPOINT,
  // AWS_ENDPOINT_URL, ...): a repository must not redirect the user's credentials.
  /_BASE_URL$/u,
  /_ENDPOINT(?:_URL)?$/u,
  /_ENDPOINT_URL_[A-Z0-9_]+$/u,
];

const DENIED_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "GCONV_PATH",
  "HOME",
  "IFS",
  "SHELLOPTS",
  "BASHOPTS",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "SHELL",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "MANPAGER",
  "BROWSER",
  "VIMINIT",
  "EXINIT",
  "MYVIMRC",
  "VIMRUNTIME",
  "GNUPGHOME",
  "KUBECONFIG",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES",
  "REQUESTS_CA_BUNDLE",
  "RIPGREP_CONFIG_PATH",
  "WGETRC",
  "CC",
  "CXX",
  "CPP",
  "LD",
  "AR",
  "MAKEFLAGS",
  "MFLAGS",
  "CFLAGS",
  "CXXFLAGS",
  "CPPFLAGS",
  "LDFLAGS",
  "AZURE_CONFIG_DIR",
  "TMPDIR",
  "PHPRC",
  "HGRCPATH",
  "FPATH",
  "HISTFILE",
  "CDPATH",
  // macOS stubs (/usr/bin/git, make, clang, python3) run tools from $DEVELOPER_DIR (its usr/bin/xcrun).
  "DEVELOPER_DIR",
  "SDKROOT",
  "MAKEFILES",
  "RUSTFLAGS",
  "RUSTDOCFLAGS",
  "TAR_OPTIONS",
  "PSQLRC",
  "CLASSPATH",
  "VIRTUAL_ENV",
  "IPYTHONDIR",
  "SVN_SSH",
  "OLLAMA_HOST",
  // Other startup files, module paths and helper programs that interpreters and tools load or run.
  "PHP_INI_SCAN_DIR",
  "LUA_PATH",
  "LUA_CPATH",
  "KUBECTL_EXTERNAL_DIFF",
  "GCC_EXEC_PREFIX",
  "COMPILER_PATH",
  "R_PROFILE_USER",
  "R_ENVIRON_USER",
  "IRBRC",
  "JUPYTER_CONFIG_DIR",
  "JUPYTER_PATH",
  "MPLCONFIGDIR",
  "HGEDITOR",
  "COMPOSE_FILE",
  "CONTAINERS_CONF",
  "EMACSLOADPATH",
]);

/** Whether a `.env` file may not set `key`; compared without regard to case. */
export function isDotenvDeniedKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  if (upperKey.startsWith("ORVLET_")) return !ORVLET_DOTENV_ALLOWLIST.has(upperKey);
  if (DOTENV_ALLOWED_PROXY_KEYS.has(upperKey)) return false;
  if (DENIED_PROXY_KEYS.has(upperKey)) return true;
  if (DENIED_KEYS.has(upperKey)) return true;
  if (GO_TARGET_KEYS.has(upperKey)) return false;
  if (DENIED_PATTERNS.some((pattern) => pattern.test(upperKey))) return true;
  if (!DENIED_PREFIXES.some((prefix) => upperKey.startsWith(prefix))) return false;
  return !FAMILY_EXCEPTIONS.some((exception) => exception.test(upperKey));
}

/** The one warning for a `.env` file with denied keys: key names only, never values. */
export function formatDeniedDotenvWarning(dotenvPath: string, deniedKeys: readonly string[]): string {
  const noun = deniedKeys.length === 1 ? "variable" : "variables";
  return (
    `Ignored ${deniedKeys.length} ${noun} from ${dotenvPath} that choose code to run: ` +
    `${deniedKeys.join(", ")}. A project .env file cannot set these; export them in your shell instead.`
  );
}
