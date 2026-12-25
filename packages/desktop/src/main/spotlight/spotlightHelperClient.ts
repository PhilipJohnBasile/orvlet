// Runs the Spotlight helper (packages/desktop/native/spotlight) for one batch of index changes
// (specs/shortcuts-and-spotlight.md, "Helper"). Each call starts the helper, writes one JSON request
// line, reads one JSON answer line and waits for it to exit; a helper that does not answer within
// the timeout is killed. No helper process outlives the call. Electron-free.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { SpotlightContentScope } from "@orvlet/shared/shortcuts-spotlight";
import type { SpotlightIndexItem, SpotlightIndexTransport } from "./spotlightIndexController.js";

export const SPOTLIGHT_HELPER_TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 64 * 1024;

type HelperRequest = { scope?: SpotlightContentScope } & (
  | { op: "index"; optIn?: true; items: Array<SpotlightIndexItem & { expiresInDays: number }> }
  | { op: "delete"; ids: string[] }
  | { op: "deleteAll" }
);

export interface SpotlightHelperClientOptions {
  helperPath: string | null;
  /** Items expire unless indexed again (specs: 30 days). */
  lifetimeDays: number;
  /** Extra arguments; tests pass `--dry-run` so the real index is never touched. */
  args?: string[];
  timeoutMs?: number;
}

export class SpotlightHelperClient implements SpotlightIndexTransport {
  constructor(private readonly options: SpotlightHelperClientOptions) {}

  get available(): boolean {
    return Boolean(this.options.helperPath && existsSync(this.options.helperPath));
  }

  index(items: SpotlightIndexItem[], scope?: SpotlightContentScope): Promise<void> {
    return this.run({
      op: "index",
      ...(scope ? { scope, optIn: true } : {}),
      items: items.map((item) => ({ ...item, expiresInDays: this.options.lifetimeDays })),
    });
  }

  remove(ids: string[], scope?: SpotlightContentScope): Promise<void> {
    return this.run({ op: "delete", ids, ...(scope ? { scope } : {}) });
  }

  removeAll(scope?: SpotlightContentScope): Promise<void> {
    return this.run({ op: "deleteAll", ...(scope ? { scope } : {}) });
  }

  private run(request: HelperRequest): Promise<void> {
    const helperPath = this.options.helperPath;
    if (!helperPath || !this.available) return Promise.reject(new Error("The Spotlight helper is not installed."));
    return new Promise<void>((resolve, reject) => {
      const child = spawn(helperPath, this.options.args ?? [], { stdio: ["pipe", "pipe", "ignore"] });
      let output = "";
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error("The Spotlight helper did not answer."));
      }, this.options.timeoutMs ?? SPOTLIGHT_HELPER_TIMEOUT_MS);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        if (output.length > MAX_ANSWER_BYTES) child.kill("SIGKILL");
      });
      child.on("error", (error) => finish(new Error(`The Spotlight helper could not start: ${error.message}`)));
      child.on("close", () => {
        const line = output.split("\n").find((candidate) => candidate.trim().length > 0);
        try {
          const answer = line ? (JSON.parse(line) as { ok?: unknown; error?: unknown }) : null;
          if (answer?.ok === true) finish();
          else finish(new Error(typeof answer?.error === "string" ? answer.error.slice(0, 300) : "The Spotlight helper failed."));
        } catch {
          finish(new Error("The Spotlight helper gave an unreadable answer."));
        }
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(`${JSON.stringify(request)}\n`);
    });
  }
}
