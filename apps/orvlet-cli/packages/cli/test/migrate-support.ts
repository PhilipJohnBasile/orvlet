// Shared setup of the `orvlet migrate` tests (specs/multi-repo-migration-pipeline.md): scratch Git
// repositories in a scratch home, a scripted model on 127.0.0.1, and a runner that drives the built
// CLI through a pseudo-terminal (`/usr/bin/script`) to answer the check's confirmation. The tests'
// own setup uses plain Git; everything Orvlet runs goes through hardened Git.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CLI_BUNDLE, createIsolatedHome, startFakeModel, type ModelStep } from "./headless-harness.ts";

export function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const GITCONFIG = "[user]\n\tname = Migration Test\n\temail = migration@example.invalid\n[init]\n\tdefaultBranch = main\n";

/** A scratch home with Git identity, and a committed repository with the given files. */
export async function scratchRepository(home: string, env: NodeJS.ProcessEnv, name: string, files: Record<string, string>): Promise<string> {
  if (!existsSync(join(home, ".gitconfig"))) await writeFile(join(home, ".gitconfig"), GITCONFIG);
  const repo = join(home, name);
  await mkdir(repo, { recursive: true });
  git(repo, env, "init", "-q");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  git(repo, env, "add", "-A");
  git(repo, env, "commit", "-q", "-m", "initial");
  return repo;
}

/** A hook that records when it runs: Orvlet's commits must never run it. */
export async function plantHook(repo: string, marker: string): Promise<void> {
  const hook = join(repo, ".git", "hooks", "pre-commit");
  await writeFile(hook, `#!/bin/sh\ntouch "${marker}"\n`);
  await chmod(hook, 0o755);
}

export interface PtyRun {
  code: number | null;
  /** stdout and stderr together, as the terminal showed them (with \r\n). */
  output: string;
  /** The questions answered. */
  questions: string[];
}

/**
 * Runs the built CLI on a pseudo-terminal and answers every "[y/N]" question with `answer`. Its
 * stdin is a terminal, so `--approvals ask` can ask.
 */
export async function runCliOnTerminal(
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; answer: "y" | "n"; timeoutMs?: number },
): Promise<PtyRun> {
  // `script` needs a real pipe for its input (not the socket Node uses), hence the `cat`.
  const inner = [process.execPath, CLI_BUNDLE, ...args].map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
  const child = spawn("/bin/sh", ["-c", `cat | /usr/bin/script -q /dev/null /bin/sh -c "$0"`, `${inner}; echo "__EXIT:$?"`], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  const questions: string[] = [];
  let code: number | null = null;
  const done = new Promise<void>((resolve) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const asked = output.split("[y/N]").length - 1;
      while (questions.length < asked) {
        questions.push(plain(output.split("[y/N]")[questions.length]!).slice(-600));
        child.stdin.write(`${options.answer}\n`);
      }
      const exit = /__EXIT:(\d+)/u.exec(output);
      if (exit) {
        code = Number(exit[1]);
        child.stdin.end();
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", () => resolve());
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 150_000);
  await done;
  clearTimeout(timer);
  if (child.exitCode === null) child.stdin.end();
  return { code, output, questions };
}

/** A scripted model whose agent writes `file` with `content(name)` in the repository its prompt names. */
export function writeFileResponder(repos: Record<string, string>, file: string, content: (name: string) => string) {
  return (body: Record<string, unknown>): ModelStep => {
    const messages = body.messages as { role: string; content: unknown }[];
    const text = JSON.stringify(messages.filter((message) => message.role === "user").map((message) => message.content));
    const name = /You are migrating the repository \\"([a-z-]+)\\"/u.exec(text)?.[1];
    if (!name || !repos[name]) return { text: "No repository named." };
    const target = join(repos[name]!, file);
    const toolResults = messages.filter((message) => message.role === "tool").length;
    // A file left by an earlier attempt is read before it is overwritten, as the Write tool requires.
    if (toolResults === 0 && existsSync(target)) return { toolCall: { name: "Read", arguments: { file_path: target } } };
    const wrote = messages.some((message) => message.role === "assistant" && JSON.stringify(message).includes('"Write"'));
    if (wrote) return { text: "Done." };
    return { toolCall: { name: "Write", arguments: { file_path: target, content: content(name) } } };
  };
}

export async function migrationHome(responder: Parameters<typeof startFakeModel>[0]) {
  const model = await startFakeModel(responder);
  const home = await createIsolatedHome(model.port);
  await writeFile(join(home.home, ".gitconfig"), GITCONFIG);
  const env = { ...home.env, GIT_CONFIG_NOSYSTEM: "1" };
  return { model, home, env };
}

/** The pty shows `\r\n`; state lines are matched on the text with carriage returns removed. */
export function plain(text: string): string {
  return text.replaceAll("\r", "");
}
