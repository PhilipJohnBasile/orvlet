// The project's pre-commit security hook from the desktop (specs/security-gate.md, "Pre-commit hook",
// desktop). The bundled `orvlet security hook show|install|remove` command stays the single owner of
// the hook file and its rules (marker, foreign hook refused unless replaced on purpose, backup kept
// and restored); this Host service only runs it in the project folder and reads its answer. Install
// and remove run only on the user's click; nothing runs at startup.
import { execFile } from "node:child_process";
import {
  parseSecurityHookShow,
  securityHookInstallRequestSchema,
  securityHookRequestSchema,
  type SecurityHookChange,
  type SecurityHookStatus,
} from "@orvlet/shared/security-hook";

export interface SecurityHookCliCommand {
  file: string;
  /** Arguments before the subcommand (the CLI bundle path for the Electron runtime). */
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
}

export interface SecurityHookDependencies {
  resolveCliCommand(workspacePath: string): Promise<SecurityHookCliCommand>;
  env?: NodeJS.ProcessEnv;
  /** Test seam. */
  run?: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface ISecurityHookService {
  getSecurityHookStatus(request: unknown): Promise<SecurityHookStatus>;
  installSecurityHook(request: unknown): Promise<SecurityHookChange>;
  removeSecurityHook(request: unknown): Promise<SecurityHookChange>;
}

const TIMEOUT_MS = 30_000;

function defaultRun(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(file, args, { cwd: options.cwd, env: options.env, timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const lastLine = (text: string) => text.trim().split("\n").filter(Boolean).at(-1) ?? "";

export function createSecurityHookService(deps: SecurityHookDependencies): ISecurityHookService {
  const run = deps.run ?? defaultRun;
  let queue: Promise<unknown> = Promise.resolve();
  /** One hook change at a time on this Host. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const hook = async (workspacePath: string, action: string[]) => {
    const command = await deps.resolveCliCommand(workspacePath);
    const env: NodeJS.ProcessEnv = { ...(deps.env ?? process.env), ...command.env, NO_COLOR: "1" };
    return run(command.file, [...command.args, "security", "hook", ...action], { cwd: workspacePath, env });
  };

  const status = async (workspacePath: string): Promise<SecurityHookStatus> => {
    const result = await hook(workspacePath, ["show"]);
    if (result.code !== 0) throw new Error(lastLine(result.stderr) || "The security hook status could not be read.");
    return parseSecurityHookShow(result.stdout);
  };

  return {
    async getSecurityHookStatus(raw) {
      const request = securityHookRequestSchema.parse(raw);
      return status(request.workspacePath);
    },
    installSecurityHook(raw) {
      const request = securityHookInstallRequestSchema.parse(raw);
      return serial(async () => {
        // The click in Settings is the confirmation the CLI otherwise asks for.
        const result = await hook(request.workspacePath, ["install", "--yes", ...(request.replaceForeign ? ["--force"] : [])]);
        if (result.code !== 0) throw new Error(lastLine(result.stderr) || "The hook was not installed.");
        return { status: await status(request.workspacePath), message: lastLine(result.stdout) };
      });
    },
    removeSecurityHook(raw) {
      const request = securityHookRequestSchema.parse(raw);
      return serial(async () => {
        const result = await hook(request.workspacePath, ["remove"]);
        if (result.code !== 0) throw new Error(lastLine(result.stderr) || "The hook was not removed.");
        return {
          status: await status(request.workspacePath),
          message: lastLine(result.stdout) || lastLine(result.stderr) || "No pre-commit hook is installed.",
        };
      });
    },
  };
}
