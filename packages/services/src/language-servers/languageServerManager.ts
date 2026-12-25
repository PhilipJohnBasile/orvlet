// Settings → Language servers (specs/lsp.md, "Language server manager"): listing, explicit
// install/update of built-in servers, version checks and enabling/disabling in the user file.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { withFileLock } from "@orvlet/shared/node";
import { dirname, join, basename } from "node:path";
import {
  BUILTIN_LSP_SERVERS,
  formatInstallCommand,
  isJsonRecord,
  type LanguageServerEntry,
  type LanguageServerInstallResult,
  type LanguageServerListing,
  type LanguageServerVersionResult,
} from "@orvlet/shared/language-servers";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { buildEditorServerEnv } from "./editorServerConnection.js";
import type { EditorServerPool } from "./editorServerPool.js";
import { withProgramDirectoryOnPath } from "./programPath.js";
import type { EditorServerTable } from "./languageServerConfig.js";

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const INSTALL_OUTPUT_CHARS = 16 * 1024;
const VERSION_TIMEOUT_MS = 5_000;
const VERSION_OUTPUT_CHARS = 1024;

interface RunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

/** Runs `file args` in its own process group behind the watchdog, keeping the last `limit` characters. */
function runBounded(file: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number, limit: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const launch = wrapWithParentDeathWatchdog(file, args, { platform: process.platform });
    const child = spawn(launch.file, [...launch.args], {
      env,
      stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    });
    attachParentDeathWatchdog(child);
    let output = "";
    let timedOut = false;
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-limit);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: null, output: `${output}\n${error.message}`.slice(-limit), timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, output, timedOut });
    });
  });
}

export class LanguageServerManager {
  private installing = false;

  constructor(
    private readonly table: EditorServerTable,
    private readonly pool: EditorServerPool,
    private readonly userConfigPath: () => string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  async list(workspacePath?: string): Promise<LanguageServerListing> {
    const resolved = await this.table.resolve(workspacePath);
    const running = this.pool.runningByServer();
    const entries = new Map<string, LanguageServerEntry>();
    for (const builtin of BUILTIN_LSP_SERVERS) {
      const configured = resolved.merged.servers.find((spec) => spec.name === builtin.name);
      entries.set(builtin.name, {
        name: builtin.name,
        source: configured?.source ?? "builtin",
        extensions: Object.keys(configured?.extensionToLanguage ?? builtin.extensionToLanguage),
        executable: configured?.command ?? resolved.detected.get(builtin.name) ?? null,
        disabled: resolved.disabledByUser.has(builtin.name),
        running: running.get(builtin.name) ?? 0,
        blocked: this.pool.isBlocked(builtin.name),
        ...(this.pool.lastError(builtin.name) ? { lastError: this.pool.lastError(builtin.name) } : {}),
        ...(builtin.install ? { installCommand: formatInstallCommand(builtin.install) } : {}),
        ...(builtin.update ? { updateCommand: formatInstallCommand(builtin.update) } : {}),
        installHint: builtin.installHint,
      });
    }
    for (const spec of resolved.merged.servers) {
      if (entries.has(spec.name)) continue;
      entries.set(spec.name, {
        name: spec.name,
        source: spec.source,
        extensions: Object.keys(spec.extensionToLanguage),
        executable: spec.command,
        disabled: false,
        running: running.get(spec.name) ?? 0,
        blocked: this.pool.isBlocked(spec.name),
        ...(this.pool.lastError(spec.name) ? { lastError: this.pool.lastError(spec.name) } : {}),
      });
    }
    for (const name of resolved.disabledByUser) {
      if (entries.has(name)) continue;
      entries.set(name, { name, source: "user", extensions: [], executable: null, disabled: true, running: 0, blocked: false });
    }
    return { servers: [...entries.values()], warnings: resolved.merged.warnings.slice(0, 200), userConfigPath: this.userConfigPath() };
  }

  async install(name: string, action: "install" | "update"): Promise<LanguageServerInstallResult> {
    const builtin = BUILTIN_LSP_SERVERS.find((entry) => entry.name === name);
    const command = action === "install" ? builtin?.install : builtin?.update;
    if (!builtin || !command) {
      return {
        ok: false,
        command: "",
        exitCode: null,
        output: "",
        message: builtin ? `${builtin.installHint}.` : "Only built-in language servers can be installed from Orvlet.",
      };
    }
    const display = formatInstallCommand(command);
    if (this.installing) return { ok: false, command: display, exitCode: null, output: "", message: "Another installation is running." };
    const program = await this.table.locator.find(command.program);
    if (!program) {
      return { ok: false, command: display, exitCode: null, output: "", message: `${command.program} was not found on PATH.` };
    }
    this.installing = true;
    try {
      const result = await runBounded(program, command.args, withProgramDirectoryOnPath(this.env, program), INSTALL_TIMEOUT_MS, INSTALL_OUTPUT_CHARS);
      this.table.locator.clear();
      const ok = result.exitCode === 0 && !result.timedOut;
      return {
        ok,
        command: display,
        exitCode: result.exitCode,
        output: result.output,
        ...(result.timedOut ? { message: "The installation took longer than 10 minutes and was stopped." } : {}),
        ...(!ok && !result.timedOut ? { message: `${display} failed.` } : {}),
      };
    } finally {
      this.installing = false;
    }
  }

  async checkVersion(name: string): Promise<LanguageServerVersionResult> {
    const listing = await this.list();
    const executable = listing.servers.find((entry) => entry.name === name)?.executable;
    if (!executable) return { message: `${name} is not installed.` };
    const result = await runBounded(
      executable,
      ["--version"],
      buildEditorServerEnv(this.env, executable, undefined, undefined),
      VERSION_TIMEOUT_MS,
      VERSION_OUTPUT_CHARS,
    );
    const line = result.output.split(/\r?\n/u).map((text) => text.trim()).find(Boolean);
    if (result.timedOut) return { message: `${name} --version did not answer within 5 s.` };
    return line ? { version: line.slice(0, 1024) } : { message: `${name} --version printed nothing.` };
  }

  /**
   * Sets or clears `disabled` in the user file, preserving everything else. Runs under the file's
   * lock; a symbolic link is followed so the link stays a link, and the file keeps its mode.
   */
  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const configured = this.userConfigPath();
    let target = configured;
    try {
      target = await realpath(configured);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await withFileLock(target, async () => {
      let document: Record<string, unknown> = { servers: {} };
      let mode = 0o600;
      try {
        const [text, info] = await Promise.all([readFile(target, "utf8"), stat(target)]);
        mode = info.mode & 0o777;
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          throw new Error(`${configured} is not valid JSON, so Orvlet did not change it: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!isJsonRecord(parsed)) throw new Error(`${configured} is not a JSON object, so Orvlet did not change it.`);
        document = parsed;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // Both shapes of the file are kept: `{ servers: {...} }` or a flat map of servers.
      const wrapped = isJsonRecord(document.servers) || Object.keys(document).length === 0;
      const servers = wrapped ? ((document.servers as Record<string, unknown> | undefined) ?? {}) : document;
      const current = isJsonRecord(servers[name]) ? { ...(servers[name] as Record<string, unknown>) } : {};
      if (enabled) delete current.disabled;
      else current.disabled = true;
      if (Object.keys(current).length === 0) delete servers[name];
      else servers[name] = current;
      if (wrapped) document.servers = servers;
      await mkdir(dirname(target), { recursive: true });
      const temporary = join(dirname(target), `.${basename(target)}.orvlet-${randomBytes(6).toString("hex")}.tmp`);
      try {
        await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx", mode });
        await chmod(temporary, mode);
        await rename(temporary, target);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    });
    if (!enabled) await this.pool.stopServer(name);
  }
}
