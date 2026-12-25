// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Argument handling for `orvlet launch exec`, `orvlet exec pi|opencode` and `orvlet launch pi|opencode`
// (rows 2270, 2272, 2282; specs/harness-install.md). Everything after the harness id in exec mode is
// passed to the harness unchanged; `--yes` (consumed only before the id's arguments) approves the pinned download.
import { createInterface } from "node:readline/promises";
import { isHarnessId, runHarnessExec, runHarnessSession } from "./harness-run.js";

export interface HarnessCliContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  mode: "exec" | "session";
  /** Test hook: replaces the interactive question. */
  approve?: (question: string) => Promise<boolean>;
}

async function askOnTerminal(question: string, stdout: NodeJS.WritableStream): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: stdout as NodeJS.WriteStream });
  try {
    return /^y(es)?$/iu.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

export async function runHarnessCliCommand(context: HarnessCliContext): Promise<number> {
  let rest = [...context.argv];
  let yes = false;
  while (rest[0] === "--yes") {
    yes = true;
    rest = rest.slice(1);
  }
  const id = rest[0];
  if (!isHarnessId(id)) {
    context.stderr.write("Choose pi or opencode.\n");
    return 2;
  }
  rest = rest.slice(1);
  const approve = context.approve ?? (yes ? async () => true : (question: string) => askOnTerminal(question, context.stdout));
  const deps = { env: context.env, stdout: context.stdout, stderr: context.stderr, approve, log: (line: string) => context.stdout.write(`${line}\n`) };
  if (context.mode === "exec") return await runHarnessExec(id, rest, deps);
  const options: Record<string, string> = {};
  const passthrough: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--") {
      passthrough.push(...rest.slice(i + 1));
      break;
    }
    if ((arg === "--url" || arg === "--model" || arg === "--key-env") && rest[i + 1] !== undefined) {
      options[arg.slice(2)] = rest[i + 1]!;
      i += 1;
    } else {
      context.stderr.write(`Unknown option ${arg}. Use --url, --model, --key-env or -- to pass arguments to the harness.\n`);
      return 2;
    }
  }
  const key = options["key-env"] ? context.env[options["key-env"]] : undefined;
  return await runHarnessSession(id, { url: options.url ?? "http://127.0.0.1:11500/v1", model: options.model ?? "flint", ...(key ? { key } : {}), args: passthrough }, deps);
}
