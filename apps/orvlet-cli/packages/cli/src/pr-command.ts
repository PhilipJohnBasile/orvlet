import { spawn } from "node:child_process";

export interface PrCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
}

export async function runPrCommand(context: PrCommandContext): Promise<number> {
  const args = [...context.argv];
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    context.stdout.write("Usage: orvlet pr [checkout] <number-or-url>\n\nCheck out a GitHub pull request branch.\n");
    return 0;
  }

  let prRef = args[0] as string;
  if (prRef === "checkout") {
    if (args.length < 2) {
      context.stderr.write("Error: Missing pull request number or URL.\nUsage: orvlet pr checkout <number-or-url>\n");
      return 1;
    }
    prRef = args[1] as string;
  }

  // Normalize reference: e.g. "#123" -> "123", or leave URLs/numbers as is
  const normalized = prRef.startsWith("#") ? prRef.slice(1) : prRef;
  const workingDir = context.cwd();

  return await new Promise<number>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("gh", ["pr", "checkout", "--", normalized], {
        cwd: workingDir,
        env: context.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      context.stderr.write(`Could not execute gh: ${err instanceof Error ? err.message : String(err)}\nChecking out a pull request requires GitHub CLI (gh) installed on PATH.\n`);
      resolve(1);
      return;
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      context.stdout.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      context.stderr.write(chunk);
    });

    child.on("error", (err) => {
      context.stderr.write(`GitHub CLI error: ${err.message}\nEnsure gh is installed and authenticated.\n`);
      resolve(1);
    });

    child.on("close", (code) => {
      if (code === 0) {
        context.stdout.write(`Successfully checked out PR ${normalized}.\n`);
      }
      resolve(code ?? 1);
    });
  });
}
