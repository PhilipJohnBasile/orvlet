/**
 * Shell integration for the integrated terminal (specs/terminal-workbench.md, "Shell integration"):
 * the zsh and bash scripts the Local Host writes, and the parsing of the marks they print
 * (OSC 133 prompt/command marks and OSC 633 command line and folder). Pure.
 */

export type ShellIntegrationShell = "zsh" | "bash";

export interface TerminalShellIntegrationInfo {
  shell: ShellIntegrationShell;
  /** Random per terminal; `633;E` marks carrying it come from the shell's own hook. */
  nonce: string;
}

/** Files under the integration folder, relative paths → content. */
export type ShellIntegrationFiles = Record<string, string>;

export const SHELL_INTEGRATION_NONCE_ENV = "ORVLET_SHELL_INTEGRATION_NONCE";
export const SHELL_INTEGRATION_USER_ZDOTDIR_ENV = "ORVLET_USER_ZDOTDIR";
/** Set when the user's environment had its own ZDOTDIR, so it is restored rather than unset. */
export const SHELL_INTEGRATION_USER_ZDOTDIR_SET_ENV = "ORVLET_USER_ZDOTDIR_SET";

/**
 * Orvlet's hooks end every mark with the terminal's nonce: `133;A;<nonce>`, `133;C;<nonce>`,
 * `133;D;<code>;<nonce>`, `633;E;<line>;<nonce>`, `633;P;Cwd=<folder>;<nonce>`. A mark without
 * it (or from another shell integration) has `nonce: null`.
 */
export type ShellIntegrationMark = { nonce: string | null } & (
  | { kind: "promptStart" }
  | { kind: "promptEnd" }
  | { kind: "commandStart" }
  | { kind: "commandFinished"; exitCode: number | null }
  | { kind: "commandLine"; commandLine: string }
  | { kind: "cwd"; cwd: string }
);

/** `\` → `\\`, `;` → `\x3b`, characters below U+0020 and DEL → `\xHH`. */
export function escapeShellIntegrationValue(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\") out += "\\\\";
    else if (char === ";") out += "\\x3b";
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else out += char;
  }
  return out;
}

export function unescapeShellIntegrationValue(value: string): string {
  return value.replace(/\\(\\|x([0-9a-fA-F]{2}))/g, (_match, escaped: string, hex: string | undefined) =>
    hex ? String.fromCharCode(Number.parseInt(hex, 16)) : escaped,
  );
}

/**
 * Parses the payload of an OSC 133 or 633 sequence (the text after `133;` / `633;`). Unknown or
 * malformed payloads return null; they are data a program printed, never errors.
 */
export function parseShellIntegrationMark(ident: 133 | 633, payload: string): ShellIntegrationMark | null {
  if (payload.length > 65_536) return null;
  const separator = payload.indexOf(";");
  const code = separator < 0 ? payload : payload.slice(0, separator);
  const rest = separator < 0 ? "" : payload.slice(separator + 1);
  if (ident === 133) {
    const nonce = rest.split(";").at(-1) || null;
    if (code === "A") return { kind: "promptStart", nonce };
    if (code === "B") return { kind: "promptEnd", nonce };
    if (code === "C") return { kind: "commandStart", nonce };
    if (code === "D") {
      const fields = rest.split(";");
      const raw = fields[0] ?? "";
      const exitCode = /^-?\d{1,10}$/.test(raw) ? Number.parseInt(raw, 10) : null;
      return { kind: "commandFinished", exitCode, nonce: fields.length > 1 ? fields.at(-1) || null : null };
    }
    return null;
  }
  // Values are escaped, so the last `;` separates the nonce.
  const nonceSeparator = rest.lastIndexOf(";");
  const value = nonceSeparator < 0 ? rest : rest.slice(0, nonceSeparator);
  const nonce = nonceSeparator < 0 ? null : rest.slice(nonceSeparator + 1) || null;
  if (code === "E") return { kind: "commandLine", commandLine: unescapeShellIntegrationValue(value), nonce };
  if (code === "P" && value.startsWith("Cwd=")) {
    return { kind: "cwd", cwd: unescapeShellIntegrationValue(value.slice("Cwd=".length)), nonce };
  }
  return null;
}

/** The shell integration applies to this shell executable (by its file name). */
export function shellIntegrationShellFor(shellPath: string): ShellIntegrationShell | null {
  const name = shellPath.split("/").pop()?.toLowerCase() ?? "";
  if (name === "zsh" || name === "-zsh") return "zsh";
  if (name === "bash" || name === "-bash") return "bash";
  return null;
}

const HEADER = "# Orvlet shell integration (specs/terminal-workbench.md). Written by Orvlet; changes are replaced.";

/**
 * Sources the user's own zsh startup file of the same name with the user's ZDOTDIR. Every
 * variable is read with `${name-}` so a user's `setopt nounset` cannot break startup.
 */
function zshSourceUserFile(name: string): string {
  return [
    `ZDOTDIR="$\{${SHELL_INTEGRATION_USER_ZDOTDIR_ENV}-}"`,
    `if [[ -f "$\{ZDOTDIR-}/${name}" ]]; then`,
    `  source "$\{ZDOTDIR-}/${name}"`,
    "fi",
    // A user file that sets ZDOTDIR (typically ~/.zshenv) keeps it after startup.
    `if [[ "$\{ZDOTDIR-}" != "$\{${SHELL_INTEGRATION_USER_ZDOTDIR_ENV}-}" ]]; then`,
    `  ${SHELL_INTEGRATION_USER_ZDOTDIR_SET_ENV}=1`,
    "fi",
    `${SHELL_INTEGRATION_USER_ZDOTDIR_ENV}="$\{ZDOTDIR-}"`,
  ].join("\n");
}

/** Puts ZDOTDIR back to what the user had once startup is over. */
const ZSH_RESTORE_USER_ZDOTDIR = [
  `if [[ -n "$\{${SHELL_INTEGRATION_USER_ZDOTDIR_SET_ENV}-}" ]]; then`,
  `  export ZDOTDIR="$\{${SHELL_INTEGRATION_USER_ZDOTDIR_ENV}-}"`,
  "else",
  "  unset ZDOTDIR",
  "fi",
  `unset ${SHELL_INTEGRATION_USER_ZDOTDIR_ENV} ${SHELL_INTEGRATION_USER_ZDOTDIR_SET_ENV} __orvlet_integration_zdotdir`,
].join("\n");

/** `${D}{` in the shell text below; template literals would read `${` as JavaScript. */
const D = "$";

// zsh: the first precmd hook records the status and ends the block (so output of the user's own
// hooks is not part of it) and returns the status for them; the last one prints the prompt marks.
const ZSH_HOOKS = String.raw`if [[ -z "${D}{__orvlet_hooks_installed-}" ]]; then
  typeset -g __orvlet_hooks_installed=1
  typeset -g __orvlet_nonce="${D}{ORVLET_SHELL_INTEGRATION_NONCE-}"
  unset ORVLET_SHELL_INTEGRATION_NONCE
  typeset -g __orvlet_status=0
  typeset -g __orvlet_running=0
  typeset -ga precmd_functions preexec_functions
  __orvlet_escape() {
    local v="$1"
    v="${D}{v//\\/\\\\}"
    v="${D}{v//;/\\x3b}"
    v="${D}{v//$'\n'/\\x0a}"
    v="${D}{v//$'\r'/\\x0d}"
    v="${D}{v//$'\t'/\\x09}"
    v="${D}{v//$'\e'/\\x1b}"
    v="${D}{v//$'\a'/\\x07}"
    print -rn -- "$v"
  }
  __orvlet_finish() {
    __orvlet_status=$?
    if (( __orvlet_running )); then
      builtin printf '\e]133;D;%s;%s\a' "$__orvlet_status" "$__orvlet_nonce"
      __orvlet_running=0
    fi
    return $__orvlet_status
  }
  __orvlet_precmd() {
    builtin printf '\e]633;P;Cwd=%s;%s\a' "$(__orvlet_escape "$PWD")" "$__orvlet_nonce"
    builtin printf '\e]133;A;%s\a' "$__orvlet_nonce"
    if [[ "${D}{PS1-}" != *$'\e]133;B'* ]]; then
      PS1="${D}{PS1-}%{"$'\e]133;B;'"$__orvlet_nonce"$'\a'"%}"
    fi
    return $__orvlet_status
  }
  __orvlet_preexec() {
    builtin printf '\e]633;E;%s;%s\a' "$(__orvlet_escape "${D}{1-}")" "$__orvlet_nonce"
    builtin printf '\e]133;C;%s\a' "$__orvlet_nonce"
    __orvlet_running=1
  }
  precmd_functions=(__orvlet_finish $precmd_functions __orvlet_precmd)
  preexec_functions+=(__orvlet_preexec)
fi`;

const BASH_SCRIPT = String.raw`${HEADER}
if [ -z "${D}{__orvlet_hooks_installed-}" ]; then
  if [ -f "${D}{HOME-}/.bashrc" ]; then
    . "${D}{HOME-}/.bashrc"
  fi
  __orvlet_hooks_installed=1
  __orvlet_nonce="${D}{ORVLET_SHELL_INTEGRATION_NONCE-}"
  unset ORVLET_SHELL_INTEGRATION_NONCE
  __orvlet_status=0
  __orvlet_running=0
  __orvlet_in_prompt=0
  __orvlet_last_history=""
  __orvlet_escape() {
    local v="$1"
    v="${D}{v//\\/\\\\}"
    v="${D}{v//;/\\x3b}"
    v="${D}{v//$'\n'/\\x0a}"
    v="${D}{v//$'\r'/\\x0d}"
    v="${D}{v//$'\t'/\\x09}"
    v="${D}{v//$'\e'/\\x1b}"
    v="${D}{v//$'\a'/\\x07}"
    builtin printf '%s' "$v"
  }
  # The number of the newest history entry (empty when history is empty or off).
  __orvlet_history_number() {
    local entry
    entry="$(HISTTIMEFORMAT= builtin history 1 2>/dev/null)"
    [[ "$entry" =~ ^\ *([0-9]+) ]] && builtin printf '%s' "${D}{BASH_REMATCH[1]}"
  }
  __orvlet_preexec() {
    [ "${D}{__orvlet_in_prompt-}" = 1 ] || return 0
    __orvlet_in_prompt=0
    local entry number
    entry="$(HISTTIMEFORMAT= builtin history 1 2>/dev/null)"
    # The command line is reported only when history recorded this very command (a new entry);
    # with history off, HISTCONTROL or HISTIGNORE the block reads it from the screen instead.
    if [[ "$entry" =~ ^\ *([0-9]+)\*?\ +(.*)$ ]]; then
      number="${D}{BASH_REMATCH[1]}"
      if [ "$number" != "${D}{__orvlet_last_history-}" ]; then
        builtin printf '\e]633;E;%s;%s\a' "$(__orvlet_escape "${D}{BASH_REMATCH[2]}")" "$__orvlet_nonce"
      fi
    fi
    builtin printf '\e]133;C;%s\a' "$__orvlet_nonce"
    __orvlet_running=1
  }
  # First in PROMPT_COMMAND: ends the block before the user's prompt commands print anything and
  # hands them the command's exit status in $?.
  __orvlet_finish() {
    __orvlet_status=$?
    if [ "$__orvlet_running" = 1 ]; then
      builtin printf '\e]133;D;%s;%s\a' "$__orvlet_status" "$__orvlet_nonce"
      __orvlet_running=0
    fi
    return "$__orvlet_status"
  }
  __orvlet_precmd() {
    builtin printf '\e]633;P;Cwd=%s;%s\a' "$(__orvlet_escape "$PWD")" "$__orvlet_nonce"
    builtin printf '\e]133;A;%s\a' "$__orvlet_nonce"
    case "${D}{PS1-}" in
      *$'\e]133;B'*) ;;
      *) PS1="${D}{PS1-}"'\['$'\e]133;B;'"$__orvlet_nonce"$'\a''\]' ;;
    esac
    __orvlet_last_history="$(__orvlet_history_number)"
    __orvlet_in_prompt=1
    return "$__orvlet_status"
  }
  # bash 5.1+ runs every element of an array PROMPT_COMMAND; older bash runs only the first, so
  # there it is treated as a string.
  if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )) &&
    [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
    PROMPT_COMMAND=(__orvlet_finish "${D}{PROMPT_COMMAND[@]+"${D}{PROMPT_COMMAND[@]}"}" __orvlet_precmd)
  elif [ -n "${D}{PROMPT_COMMAND-}" ]; then
    PROMPT_COMMAND="__orvlet_finish; ${D}{PROMPT_COMMAND}
__orvlet_precmd"
  else
    PROMPT_COMMAND='__orvlet_finish; __orvlet_precmd'
  fi
  if [ -z "$(trap -p DEBUG)" ]; then
    trap '__orvlet_preexec' DEBUG
  fi
fi
`;

/**
 * The integration folder's files. zsh reads `$ZDOTDIR/.zshenv`, `.zprofile` (login), `.zshrc`
 * (interactive) and `.zlogin` (login); each sources the user's own file with the user's ZDOTDIR.
 */
export function buildShellIntegrationFiles(): ShellIntegrationFiles {
  const zshenv = [
    HEADER,
    'typeset -g __orvlet_integration_zdotdir="${ZDOTDIR-}"',
    zshSourceUserFile(".zshenv"),
    'ZDOTDIR="${__orvlet_integration_zdotdir-}"',
    // Apple's /etc/zshrc would derive a per-session HISTFILE under $ZDOTDIR/.zsh_sessions —
    // the integration folder until the .zshrc wrapper restores the user's. Disabling shell
    // sessions for integrated terminals keeps history in the user's own file, as /etc/zshrc
    // runs between this .zshenv and the .zshrc fixup below.
    "export SHELL_SESSIONS_DISABLE=1",
    "",
  ].join("\n");
  const zprofile = [HEADER, zshSourceUserFile(".zprofile"), 'ZDOTDIR="${__orvlet_integration_zdotdir-}"', ""].join("\n");
  const zshrc = [
    HEADER,
    // /etc/zshrc derives HISTFILE from ZDOTDIR; history belongs in the user's folder.
    'if [[ "${HISTFILE-}" == "${__orvlet_integration_zdotdir-}/.zsh_history" ]]; then',
    `  HISTFILE="$\{${SHELL_INTEGRATION_USER_ZDOTDIR_ENV}-}/.zsh_history"`,
    "fi",
    zshSourceUserFile(".zshrc"),
    ZSH_HOOKS,
    "if [[ -o login ]]; then",
    '  ZDOTDIR="${__orvlet_integration_zdotdir-}"',
    "else",
    ZSH_RESTORE_USER_ZDOTDIR.replace(/^/gm, "  "),
    "fi",
    "",
  ].join("\n");
  const zlogin = [HEADER, zshSourceUserFile(".zlogin"), ZSH_RESTORE_USER_ZDOTDIR, ""].join("\n");
  return {
    "zsh/.zshenv": zshenv,
    "zsh/.zprofile": zprofile,
    "zsh/.zshrc": zshrc,
    "zsh/.zlogin": zlogin,
    "bash/orvlet.bash": BASH_SCRIPT,
  };
}

/**
 * How to start a shell with integration: extra environment and arguments. `userZdotdir` is the
 * environment's ZDOTDIR (or undefined), `home` the environment's HOME.
 */
export function shellIntegrationLaunch(params: {
  shell: ShellIntegrationShell;
  dir: string;
  env: Readonly<Record<string, string | undefined>>;
  nonce: string;
  /** Background terminals start shells without arguments, so bash cannot be integrated there. */
  allowArgs: boolean;
}): { env: Record<string, string>; args: string[] } | null {
  const { shell, dir, env, nonce } = params;
  if (shell === "zsh") {
    const userZdotdir = env.ZDOTDIR?.trim();
    return {
      env: {
        ZDOTDIR: `${dir}/zsh`,
        [SHELL_INTEGRATION_USER_ZDOTDIR_ENV]: userZdotdir || env.HOME || "",
        ...(userZdotdir ? { [SHELL_INTEGRATION_USER_ZDOTDIR_SET_ENV]: "1" } : {}),
        [SHELL_INTEGRATION_NONCE_ENV]: nonce,
      },
      args: [],
    };
  }
  if (!params.allowArgs) return null;
  return { env: { [SHELL_INTEGRATION_NONCE_ENV]: nonce }, args: ["--init-file", `${dir}/bash/orvlet.bash`] };
}
