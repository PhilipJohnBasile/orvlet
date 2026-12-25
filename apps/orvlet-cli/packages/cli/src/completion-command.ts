import type { Writable } from "node:stream";

const USAGE = "Usage: orvlet completion <bash|zsh|fish>\n";

const SCRIPTS: Record<string, string> = {
  bash: `# Bash completion for Orvlet. Add this file to your Bash startup setup.
_orvlet() {
  local cur prev cmd candidates global_options
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]-}"
  global_options="-h --help -v --version -p --prompt --memory-bench --browser-use --surface --browser-executable --attach --cwd --disallowed-tools --disallowedTools --force-mcs --locale --model --agent-profile --mode --config --enable --disable --output-format --output-schema -o --output-last-message --approval-policy --resume --target --target-replace -c --continue -f --force -a --all -s --scope --sparse --available --keep-data --stdio --prepare-storage --json --no-color --no-browser --verbose"

  case "$prev" in
    --mode)
      if [[ "$cmd" == sandbox ]]; then candidates='read-only workspace-write';
      else candidates='build edit plan yolo'; fi
      COMPREPLY=( $(compgen -W "$candidates" -- "$cur") ); return ;;
    --enable|--disable) COMPREPLY=( $(compgen -W 'mcp subagent memory skill compact rewind' -- "$cur") ); return ;;
    --network) COMPREPLY=( $(compgen -W 'off on' -- "$cur") ); return ;;
    --locale) COMPREPLY=( $(compgen -W 'en-US auto' -- "$cur") ); return ;;
    --surface) COMPREPLY=( $(compgen -W 'terminal desktop' -- "$cur") ); return ;;
    --output-format) COMPREPLY=( $(compgen -W 'text json stream-json' -- "$cur") ); return ;;
    --browser-use) COMPREPLY=( $(compgen -W 'headless' -- "$cur") ); return ;;
    --approval-policy) COMPREPLY=( $(compgen -W 'deny' -- "$cur") ); return ;;
    --scope) COMPREPLY=( $(compgen -W 'user project' -- "$cur") ); return ;;
    --transport) COMPREPLY=( $(compgen -W 'http sse' -- "$cur") ); return ;;
    --cwd|--attach|--browser-executable|--output-schema|--output-last-message|-o) COMPREPLY=( $(compgen -f -- "$cur") ); return ;;
  esac

  case "$cmd" in
    completion) candidates='bash zsh fish' ;;
    sandbox) candidates='--cwd --mode --network --private-tmp --hide -- --help' ;;
    execpolicy)
      if [[ "$COMP_CWORD" -eq 2 ]]; then candidates='check --help';
      else candidates='--cwd -- --help'; fi ;;
    mcp)
      if [[ "$COMP_CWORD" -eq 2 ]]; then candidates='add remove list get login serve --help';
      else candidates='--scope --env --header --url --transport --json --no-browser --help'; fi ;;
    plugins|plugin) candidates='list install uninstall enable disable update validate create marketplace --help' ;;
    skills) candidates='list --help' ;;
    engine)
      if [[ "$COMP_CWORD" -eq 2 ]]; then candidates='logs --help';
      else candidates='--follow --stats --help'; fi ;;
    review) candidates="$global_options --uncommitted --staged --base --commit --json --help" ;;
    exec) candidates="$global_options" ;;
    *)
      if [[ "$cur" == -* ]]; then candidates="$global_options";
      elif [[ "$COMP_CWORD" -eq 1 ]]; then candidates='acp agent api app-server attach commands completion audit execpolicy doctor engine env environment eval exec git mcp migrate plugins plugin proxy review routines rpc runner sandbox send serve service skills tui uninstall update version --help --version';
      else candidates="$global_options"; fi ;;
  esac
  COMPREPLY=( $(compgen -W "$candidates" -- "$cur") )
}
complete -F _orvlet orvlet
`,
  zsh: `#compdef orvlet

_orvlet() {
  local cur prev cmd candidates global_options
  cur="\${words[CURRENT]}"
  prev="\${words[CURRENT-1]}"
  cmd="\${words[2]}"
  global_options='-h --help -v --version -p --prompt --memory-bench --browser-use --surface --browser-executable --attach --cwd --disallowed-tools --disallowedTools --force-mcs --locale --model --agent-profile --mode --config --enable --disable --output-format --output-schema -o --output-last-message --approval-policy --resume --target --target-replace -c --continue -f --force -a --all -s --scope --sparse --available --keep-data --stdio --prepare-storage --json --no-color --no-browser --verbose'

  case "$prev" in
    --mode)
      if [[ "$cmd" == sandbox ]]; then compadd -- read-only workspace-write;
      else compadd -- build edit plan yolo; fi; return ;;
    --enable|--disable) compadd -- mcp subagent memory skill compact rewind; return ;;
    --network) compadd -- off on; return ;;
    --locale) compadd -- en-US auto; return ;;
    --surface) compadd -- terminal desktop; return ;;
    --output-format) compadd -- text json stream-json; return ;;
    --browser-use) compadd -- headless; return ;;
    --approval-policy) compadd -- deny; return ;;
    --scope) compadd -- user project; return ;;
    --transport) compadd -- http sse; return ;;
    --cwd|--attach|--browser-executable|--output-schema|--output-last-message|-o) _files; return ;;
  esac

  case "$cmd" in
    completion) candidates='bash zsh fish' ;;
    sandbox) candidates='--cwd --mode --network --private-tmp --hide -- --help' ;;
    execpolicy)
      if (( CURRENT == 3 )); then candidates='check --help';
      else candidates='--cwd -- --help'; fi ;;
    mcp) candidates='add remove list get login serve --scope --env --header --url --transport --json --no-browser --help' ;;
    plugins|plugin) candidates='list install uninstall enable disable update validate create marketplace --help' ;;
    skills) candidates='list --help' ;;
    engine)
      if (( CURRENT == 3 )); then candidates='logs --help';
      else candidates='--follow --stats --help'; fi ;;
    review) candidates='--uncommitted --staged --base --commit --json --help' ;;
    exec) candidates="$global_options" ;;
    *)
      if [[ "$cur" == -* ]]; then candidates="$global_options";
      elif (( CURRENT == 2 )); then candidates='acp agent api app-server attach commands completion audit execpolicy doctor engine env environment eval exec git mcp migrate plugins plugin proxy review routines rpc runner sandbox send serve service skills tui uninstall update version --help --version';
      else candidates="$global_options"; fi ;;
  esac
  compadd -- \${=candidates}
}
compdef _orvlet orvlet
`,
  fish: `# Fish completion for Orvlet. Save as ~/.config/fish/completions/orvlet.fish.
complete -c orvlet -s h -l help -d 'Show help'
complete -c orvlet -s v -l version -d 'Show version'
complete -c orvlet -s p -l prompt -r -d 'Run one prompt'
complete -c orvlet -l config -r -d 'Per-run key=JSON configuration'
complete -c orvlet -l enable -r -a 'mcp subagent memory skill compact rewind'
complete -c orvlet -l disable -r -a 'mcp subagent memory skill compact rewind'
complete -c orvlet -l memory-bench -d 'Enable Memory extraction for a prompt'
complete -c orvlet -l browser-use -r -a 'headless'
complete -c orvlet -l surface -r -a 'terminal desktop'
complete -c orvlet -l browser-executable -r
complete -c orvlet -l attach -r
complete -c orvlet -l cwd -r
complete -c orvlet -l disallowed-tools -r
complete -c orvlet -l disallowedTools -r
complete -c orvlet -l force-mcs
complete -c orvlet -l locale -r -a 'en-US auto'
complete -c orvlet -l model -r
complete -c orvlet -l agent-profile -r
complete -c orvlet -n 'not __fish_seen_subcommand_from sandbox' -l mode -r -a 'build edit plan yolo'
complete -c orvlet -l output-format -r -a 'text json stream-json'
complete -c orvlet -l output-schema -r
complete -c orvlet -s o -l output-last-message -r
complete -c orvlet -l approval-policy -r -a 'deny'
complete -c orvlet -l resume -r
complete -c orvlet -l target -r
complete -c orvlet -l target-replace
complete -c orvlet -s c -l continue
complete -c orvlet -s f -l force
complete -c orvlet -s a -l all
complete -c orvlet -s s -l scope -r -a 'user project'
complete -c orvlet -l sparse -r
complete -c orvlet -l available
complete -c orvlet -l keep-data
complete -c orvlet -l stdio
complete -c orvlet -l prepare-storage
complete -c orvlet -l json
complete -c orvlet -l no-color
complete -c orvlet -l no-browser
complete -c orvlet -l verbose
complete -c orvlet -n '__fish_use_subcommand' -a 'acp agent api app-server attach commands completion audit execpolicy doctor engine env environment eval exec git mcp migrate plugins plugin proxy review routines rpc runner sandbox send serve service skills tui update version'
complete -c orvlet -n '__fish_seen_subcommand_from sandbox' -l mode -r -a 'read-only workspace-write'
complete -c orvlet -n '__fish_seen_subcommand_from sandbox' -l network -r -a 'off on'
complete -c orvlet -n '__fish_seen_subcommand_from sandbox' -l private-tmp -r
complete -c orvlet -n '__fish_seen_subcommand_from sandbox' -l hide -r
complete -c orvlet -n '__fish_seen_subcommand_from sandbox' -a '--'
complete -c orvlet -n '__fish_seen_subcommand_from execpolicy; and not __fish_seen_subcommand_from check' -a 'check'
complete -c orvlet -n '__fish_seen_subcommand_from execpolicy; and __fish_seen_subcommand_from check' -l cwd -r
complete -c orvlet -n '__fish_seen_subcommand_from execpolicy; and __fish_seen_subcommand_from check' -a '--'
complete -c orvlet -n '__fish_seen_subcommand_from completion' -a 'bash zsh fish'
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -a 'add remove list get login serve'
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -l scope -r -a 'user project'
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -l env -r
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -l header -r
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -l url -r
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -l transport -r -a 'http sse'
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -l json
complete -c orvlet -n '__fish_seen_subcommand_from mcp' -l no-browser
complete -c orvlet -n '__fish_seen_subcommand_from plugins plugin' -a 'list install uninstall enable disable update validate create marketplace'
complete -c orvlet -n '__fish_seen_subcommand_from skills' -a 'list'
complete -c orvlet -n '__fish_seen_subcommand_from engine' -a 'logs'
complete -c orvlet -n '__fish_seen_subcommand_from engine; and __fish_seen_subcommand_from logs' -l follow
complete -c orvlet -n '__fish_seen_subcommand_from engine; and __fish_seen_subcommand_from logs' -l stats
complete -c orvlet -n '__fish_seen_subcommand_from review' -l uncommitted
complete -c orvlet -n '__fish_seen_subcommand_from review' -l staged
complete -c orvlet -n '__fish_seen_subcommand_from review' -l base -r
complete -c orvlet -n '__fish_seen_subcommand_from review' -l commit -r
complete -c orvlet -n '__fish_seen_subcommand_from review' -l json
`,
};

export interface CompletionCommandContext {
  argv: readonly string[];
  stdout: Pick<Writable, "write">;
  stderr: Pick<Writable, "write">;
}

export function runCompletionCommand(context: CompletionCommandContext): number {
  const shell = context.argv[0];
  if (context.argv.length === 1 && (shell === "--help" || shell === "-h")) {
    context.stdout.write(USAGE);
    return 0;
  }
  if (context.argv.length === 0) {
    context.stderr.write(`A shell name is required.\n${USAGE}`);
    return 1;
  }
  if (context.argv.length !== 1) {
    context.stderr.write(`Expected one shell name.\n${USAGE}`);
    return 1;
  }
  if (!shell || !SCRIPTS[shell]) {
    context.stderr.write(
      `Unsupported shell: ${shell}. Supported shells: bash, zsh, fish.\n${USAGE}`,
    );
    return 1;
  }
  context.stdout.write(SCRIPTS[shell]);
  return 0;
}
