// Commands that wrappers run (specs/tool-approvals.md, "What deny and ask rules see"). Called by
// bash-command-reach.ts for every command it finds; command strings and wrapped commands go back to
// the walker through `hooks`, so neither module imports the other at run time.

export interface WrapperHooks {
  /** Follows a command string (`sh -c`, `eval`, `watch`, `script -c`, …). */
  line(text: string, depth: number): void;
  /** Records and follows a wrapped command's words. */
  command(argv: readonly string[], depth: number): void;
  /** The wrapper's command cannot be determined. */
  fail(reason: string): void;
}

interface OptionSpec {
  /** Options that take a value (`-u`, `--user`). */
  values?: readonly string[];
  /** Short letters that take a value inside a cluster (`-iu root`, `-uroot`). */
  letters?: string;
}

const SPECS: Readonly<Record<string, OptionSpec>> = {
  env: { values: ["-C", "-S", "-u", "--argv0", "--chdir", "--split-string", "--unset"], letters: "CSu" },
  nice: { values: ["-n", "--adjustment"], letters: "n" },
  nohup: {},
  timeout: { values: ["-s", "-k", "--signal", "--kill-after"], letters: "sk" },
  sudo: {
    values: ["--askpass", "--chdir", "--chroot", "--close-from", "--group", "--host", "--prompt", "--role", "--type", "--user", "--other-user", "--command-timeout"],
    letters: "CDRTaceghpruUt",
  },
  doas: { values: ["-u", "-C"], letters: "uC" },
  command: {},
  builtin: {},
  exec: { values: ["-a"], letters: "a" },
  time: { values: ["-f", "-o", "--format", "--output"], letters: "fo" },
  stdbuf: { values: ["-i", "-o", "-e", "--input", "--output", "--error"], letters: "ioe" },
  ionice: { values: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"], letters: "cnpPu" },
  setsid: {},
  unshare: { values: ["-S", "-G", "--setuid", "--setgid", "--root", "--wd"], letters: "SG" },
  caffeinate: { values: ["-t", "-w"], letters: "tw" },
  xargs: {
    values: ["-I", "-L", "-n", "-P", "-s", "-E", "-e", "-d", "-a", "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-lines", "--max-chars", "--replace", "--eof"],
    letters: "ILnPsEda",
  },
};

/** Wrappers that run nothing (print, or keep the machine awake) when no command is given. */
const NO_COMMAND_IS_HARMLESS = new Set(["env", "nice", "xargs", "time", "command", "builtin", "exec", "ionice", "caffeinate"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ksh93", "mksh", "ash", "fish", "csh", "tcsh"]);
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Index of the first word after the options, or `argv.length` when there is none. */
export function skipOptions(argv: readonly string[], start: number, spec: OptionSpec, dashIsOption = false): number {
  const values = new Set(spec.values ?? []);
  const letters = spec.letters ?? "";
  let index = start;
  while (index < argv.length) {
    const word = argv[index]!;
    if (word === "--") return index + 1;
    if (word === "-" && dashIsOption) {
      index += 1;
      continue;
    }
    if (!word.startsWith("-") || word === "-") break;
    if (word.startsWith("--")) {
      index += !word.includes("=") && values.has(word) ? 2 : 1;
      continue;
    }
    if (values.has(word)) {
      index += 2;
      continue;
    }
    // A short cluster: the first letter that takes a value ends it, with the value attached or next.
    let consumed = 1;
    for (let at = 1; at < word.length; at += 1) {
      if (letters.includes(word[at]!)) {
        consumed = at === word.length - 1 ? 2 : 1;
        break;
      }
    }
    index += consumed;
  }
  return index;
}

function followRest(name: string, argv: readonly string[], index: number, depth: number, hooks: WrapperHooks): void {
  if (index >= argv.length) {
    if (!NO_COMMAND_IS_HARMLESS.has(name)) hooks.fail(`${name} without a command`);
    return;
  }
  hooks.command(argv.slice(index), depth + 1);
}

function shellCommand(argv: readonly string[], depth: number, hooks: WrapperHooks): void {
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index]!;
    if (word === "--") break;
    if (word.startsWith("--")) continue; // --norc, --login, --posix, …
    if (word === "-o" || word === "-O" || word === "+o" || word === "+O") {
      index += 1;
      continue;
    }
    if (/^[-+][A-Za-z]+$/u.test(word)) {
      if (word.startsWith("-") && word.includes("c")) {
        let script = index + 1;
        if (argv[script] === "--") script += 1;
        const text = argv[script];
        if (text === undefined) hooks.fail("a shell -c without a command string");
        else hooks.line(text, depth + 1);
        return;
      }
      if (word.startsWith("-") && word.includes("s")) {
        hooks.fail("a shell reads commands from standard input");
        return;
      }
      continue;
    }
    hooks.fail("a shell runs a script file");
    return;
  }
  // No -c: with only options such as --version nothing is read; otherwise standard input is.
  const onlyInfo = argv.length > 1 && argv.slice(1).every((word) => word.startsWith("--") && word !== "--");
  if (!onlyInfo) hooks.fail("a shell reads commands from standard input or a file");
}

function valueOf(argv: readonly string[], index: number, option: string): string | undefined {
  const word = argv[index]!;
  if (word.startsWith(`${option}=`)) return word.slice(option.length + 1);
  if (word.length > option.length && !option.startsWith("--")) return word.slice(option.length);
  return argv[index + 1];
}

/** Follows `argv` (name already normalized) when its command is a wrapper. */
export function expandWrapper(argv: readonly string[], depth: number, hooks: WrapperHooks): void {
  const name = argv[0]!;
  if (name === "alias" || name === "trap" || name === "source" || name === ".") {
    hooks.fail(`${name} changes what later words run`);
    return;
  }
  if (name === "shopt" && argv.includes("expand_aliases")) {
    hooks.fail("aliases are expanded");
    return;
  }
  if (SHELLS.has(name)) return shellCommand(argv, depth, hooks);
  switch (name) {
    case "eval": {
      if (argv.length > 1) hooks.line(argv.slice(1).join(" "), depth + 1);
      return;
    }
    case "find":
      for (let index = 1; index < argv.length; index += 1) {
        if (!FIND_EXEC.has(argv[index]!)) continue;
        const end = argv.findIndex((word, at) => at > index && (word === ";" || word === "\\;" || word === "+"));
        const command = argv.slice(index + 1, end < 0 ? undefined : end);
        if (command.length === 0) hooks.fail("find -exec without a command");
        else hooks.command(command, depth + 1);
        if (end < 0) break;
        index = end;
      }
      return;
    case "env": {
      const split = argv.findIndex((word, at) => at > 0 && (word === "-S" || word.startsWith("-S") || word.startsWith("--split-string")));
      if (split > 0) {
        const text = argv[split]!.startsWith("--") ? valueOf(argv, split, "--split-string") : valueOf(argv, split, "-S");
        if (text === undefined) hooks.fail("env -S without a string");
        else hooks.line(text, depth + 1);
        return;
      }
      let index = skipOptions(argv, 1, SPECS.env!, true);
      while (index < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(argv[index]!)) index += 1;
      return followRest(name, argv, index, depth, hooks);
    }
    case "timeout": {
      const index = skipOptions(argv, 1, SPECS.timeout!);
      if (index >= argv.length) return hooks.fail("timeout without a duration");
      return followRest(name, argv, index + 1, depth, hooks);
    }
    case "command":
      if (argv.slice(1).some((word) => /^-[A-Za-z]*[vV]/u.test(word))) return; // only looks a command up
      return followRest(name, argv, skipOptions(argv, 1, {}), depth, hooks);
    case "ionice":
      if (argv.some((word) => word === "-p" || word === "-P" || word.startsWith("--pid") || word.startsWith("--pgid"))) return;
      return followRest(name, argv, skipOptions(argv, 1, SPECS.ionice!), depth, hooks);
    case "su":
    case "flock":
    case "script": {
      const commandOption = argv.findIndex(
        (word, at) => at > 0 && (word === "-c" || word === "--command" || word.startsWith("--command=") || /^-[A-Za-z]*c$/u.test(word)),
      );
      if (commandOption > 0) {
        const text = argv[commandOption]!.startsWith("--command=") ? argv[commandOption]!.slice("--command=".length) : argv[commandOption + 1];
        if (text === undefined) hooks.fail(`${name} -c without a command`);
        else hooks.line(text, depth + 1);
        return;
      }
      if (name === "su") return hooks.fail("su without -c runs a shell");
      const values = name === "flock" ? ["-w", "-E", "--timeout", "--conflict-exit-code"] : ["-T", "-t", "-I", "-O", "-B", "--log-in", "--log-out", "--log-io", "--log-timing", "--logging-format"];
      const index = skipOptions(argv, 1, { values, letters: name === "flock" ? "wE" : "tTIOB" });
      // flock <file> <command…>; script [-q] <file> <command…>.
      if (index + 1 >= argv.length) {
        if (name === "script") hooks.fail("script without a command runs a shell");
        return;
      }
      return hooks.command(argv.slice(index + 1), depth + 1);
    }
    case "parallel": {
      const index = skipOptions(argv, 1, { values: ["-j", "-S", "--jobs", "--sshlogin", "-a", "--arg-file", "--colsep"], letters: "jSa" });
      const end = argv.findIndex((word, at) => at >= index && (word === ":::" || word === "::::" || word === ":::+"));
      const command = argv.slice(index, end < 0 ? undefined : end);
      if (command.length === 0) return hooks.fail("parallel reads its commands from standard input");
      return hooks.command(command, depth + 1);
    }
    case "watch": {
      const index = skipOptions(argv, 1, { values: ["-n", "--interval", "-q", "--equexit"], letters: "nq" });
      if (index >= argv.length) return hooks.fail("watch without a command");
      return hooks.line(argv.slice(index).join(" "), depth + 1);
    }
    case "busybox":
      if (argv.length > 1 && !argv[1]!.startsWith("-")) hooks.command(argv.slice(1), depth + 1);
      return;
    case "chroot": {
      const index = skipOptions(argv, 1, { values: ["--userspec", "--groups"] });
      if (index + 1 >= argv.length) return hooks.fail("chroot without a command runs a shell");
      return hooks.command(argv.slice(index + 1), depth + 1);
    }
    case "taskset": {
      if (argv.some((word) => /^-[A-Za-z]*p/u.test(word) || word === "--pid")) return;
      const index = skipOptions(argv, 1, {});
      return followRest(name, argv, index + 1, depth, hooks);
    }
    case "arch": {
      let index = 1;
      while (index < argv.length && argv[index]!.startsWith("-")) index += argv[index] === "-e" ? 2 : 1;
      if (index >= argv.length) return;
      return hooks.command(argv.slice(index), depth + 1);
    }
    default: {
      const spec = SPECS[name];
      if (!spec) return;
      const index = skipOptions(argv, 1, spec);
      if ((name === "sudo" || name === "doas") && index >= argv.length) {
        return hooks.fail(`${name} without a command runs a shell or nothing`);
      }
      return followRest(name, argv, index, depth, hooks);
    }
  }
}
