// A scratch repository that plants every program vector of the git hardening audit
// (specs/git-hardening.md, "Verification"). Each planted program appends its label to a log file, so
// a test proves that an entry point ran none of them. Everything lives under a scratch HOME with a
// scratch global configuration; nothing touches the user's own files or the network.
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface HostileRepository {
  root: string;
  /** The repository's work tree. */
  repo: string;
  home: string;
  payload: string;
  /** Labels the planted programs logged, in order. */
  readLog(): Promise<string[]>;
  clearLog(): Promise<void>;
  /** Plain, unhardened Git in the scratch environment (the control that proves the plant works). */
  rawGit(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Marks every tracked file stat-dirty without changing its content. */
  touchTracked(): Promise<void>;
  dispose(): Promise<void>;
}

const HOOKS = ["pre-commit", "commit-msg", "post-commit", "post-index-change", "post-checkout", "reference-transaction", "pre-push", "post-merge", "post-rewrite"];

/** The scratch environment every test process runs with while the fixture is alive. */
function scratchEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    ZDOTDIR: home,
    HISTFILE: join(home, ".history"),
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  };
}

export async function createHostileRepository(options: { globalConfig?: string } = {}): Promise<HostileRepository> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-hostile-git-")));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const log = join(root, "payload.log");
  const payload = join(root, "payload.sh");
  await mkdir(home, { recursive: true });
  await mkdir(repo, { recursive: true });
  await writeFile(log, "");
  await writeFile(
    payload,
    [
      "#!/bin/sh",
      'label="$1"; shift',
      `printf '%s\\n' "$label" >> '${log}'`,
      'case "$label" in',
      "  clean|smudge) cat ;;",
      '  textconv) cat "$1" ;;',
      "  gpg) exit 1 ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  await chmod(payload, 0o755);
  await writeFile(
    join(home, ".gitconfig"),
    `[user]\n\tname = Scratch User\n\temail = scratch@example.invalid\n[init]\n\tdefaultBranch = main\n${options.globalConfig ?? ""}`,
  );

  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    ZDOTDIR: home,
    HISTFILE: join(home, ".history"),
    // The user's global configuration is a scratch file (the hardening keeps this variable).
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  });

  const rawGit = async (args: string[], cwd = repo) => {
    try {
      const { stdout, stderr } = await execFileAsync("git", args, { cwd, env: scratchEnv(home), maxBuffer: 16 * 1024 * 1024 });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof failure.code === "number" ? failure.code : 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  };
  const ok = async (args: string[]) => {
    const result = await rawGit(args);
    if (result.code !== 0) throw new Error(`setup git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout;
  };

  // A clean history first: two text files, a markdown file and attributes that name the drivers.
  await ok(["init", "-q"]);
  await writeFile(join(repo, "a.txt"), "one\ntwo\n");
  await writeFile(join(repo, "b.txt"), "base\n");
  await writeFile(join(repo, "notes.md"), "# notes\n");
  await writeFile(join(repo, "data.bin"), "binary-ish\n");
  await writeFile(join(repo, ".gitattributes"), "*.txt diff=evil filter=evil merge=evil\n*.bin filter=evilp\n");
  await ok(["add", "-A"]);
  await ok(["commit", "-q", "-m", "initial"]);
  // A commit that carries a (fake) signature, so `log.showSignature` would call gpg.program.
  const tree = (await ok(["rev-parse", "HEAD^{tree}"])).trim();
  const parent = (await ok(["rev-parse", "HEAD"])).trim();
  const body = [
    `tree ${tree}`,
    `parent ${parent}`,
    "author Scratch User <scratch@example.invalid> 1700000000 +0000",
    "committer Scratch User <scratch@example.invalid> 1700000000 +0000",
    "gpgsig -----BEGIN PGP SIGNATURE-----",
    " ",
    " iQEzBAABCAAdFiEEfakefakefakefakefakefakefakefakeAAoJEfakefake",
    " -----END PGP SIGNATURE-----",
    "",
    "signed commit",
    "",
  ].join("\n");
  const signed = await new Promise<string>((resolve, reject) => {
    const child = execFile("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, env: scratchEnv(home) }, (error, stdout) =>
      error ? reject(error) : resolve(stdout.trim()),
    );
    child.stdin?.end(body);
  });
  await ok(["update-ref", "refs/heads/main", signed]);

  // The hostile configuration, hooks and attributes of a downloaded project.
  const program = (label: string) => `${payload} ${label}`;
  const gpgProgram = join(root, "gpg-program");
  await writeFile(gpgProgram, `#!/bin/sh\n'${payload}' gpg "$@"\n`);
  await chmod(gpgProgram, 0o755);
  const config: Array<[string, string]> = [
    ["core.fsmonitor", program("fsmonitor")],
    ["hook.evil.command", program("confighook")],
    ["filter.evil.clean", program("clean")],
    ["filter.evil.smudge", program("smudge")],
    ["filter.evilp.process", program("process")],
    ["diff.evil.textconv", program("textconv")],
    ["diff.external", program("external")],
    ["merge.evil.driver", `${program("merge")} %O %A %B`],
    // gpg.program is started without a shell, so it names a program file of its own.
    ["gpg.program", gpgProgram],
    ["log.showSignature", "true"],
    ["core.sshCommand", program("ssh")],
    ["credential.helper", program("credential")],
    ["core.alternateRefsCommand", program("alternaterefs")],
    ["core.pager", program("pager")],
  ];
  for (const [key, value] of config) await ok(["config", key, value]);
  for (const event of ["pre-commit", "post-index-change", "reference-transaction", "post-checkout", "post-commit"]) {
    await ok(["config", "--add", "hook.evil.event", event]);
  }
  for (const hook of HOOKS) {
    const file = join(repo, ".git", "hooks", hook);
    await writeFile(file, `#!/bin/sh\n'${payload}' hook-${hook}\nexit 0\n`);
    await chmod(file, 0o755);
  }
  await mkdir(join(repo, ".git", "info"), { recursive: true });
  await writeFile(join(repo, ".git", "info", "attributes"), "*.md diff=evil filter=evil\n");

  const touchTracked = async () => {
    const future = new Date(Date.now() + 60_000);
    for (const file of ["a.txt", "b.txt", "notes.md", "data.bin", ".gitattributes"]) await utimes(join(repo, file), future, future);
  };
  await touchTracked();
  await writeFile(log, "");

  return {
    root,
    repo,
    home,
    payload,
    readLog: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean),
    clearLog: async () => writeFile(log, ""),
    rawGit,
    touchTracked,
    dispose: async () => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      await rm(root, { recursive: true, force: true });
    },
  };
}
