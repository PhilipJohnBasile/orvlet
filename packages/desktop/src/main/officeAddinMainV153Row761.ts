// Main owns setup and request admission; the existing window relay/Local Host owns every task.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mcpBridgeResultSchemas } from "@orvlet/shared/mcp-bridge";
import type { OfficeAppId } from "@orvlet/shared/office-apps";
import type { McpBridgeInstallation } from "./mcpBridge/mcpBridgeMain.js";
import {
  OfficeAddinHostV153Row761,
  type OfficeAddinHostOptionsV153Row761,
  type OfficeAddinWorkspaceV153Row761,
  type OfficeAddinAskOutcomeV153Row761,
} from "./officeAddinHostV153Row761.js";
import type { TrackedRevisionInput } from "@orvlet/shared/docx-tracked-revisions";
import { writeTrackedRevisionDocxFile, type TrackedRevisionExportResult } from "./docxTrackedRevisionExport.row1480.js";
import {
  ensureOfficeAddinCertificateV153Row761,
  readOfficeAddinCertificateV153Row761,
  installOfficeAddinManifestV153Row761,
  officeAddinManifestIsInstalledV153Row761,
} from "./officeAddinSetupV153Row761.js";

type SetupResult =
  | { ok: true; certificatePath: string; installedApps: string[] }
  | { ok: false; problem: string };
type WorkspaceOwner = OfficeAddinWorkspaceV153Row761 & { windowId: number };
type Host = Pick<OfficeAddinHostV153Row761, "start" | "stop">;

export interface OfficeAddinMainDepsV153Row761 {
  userDataDirectory: string;
  homeDirectory: string;
  assetDirectory: string;
  listInstalledApps(): Promise<OfficeAppId[]>;
  bridge: Pick<McpBridgeInstallation, "relay" | "confirmStart">;
  openTask(windowId: number, taskId: string): boolean;
  logger: { warn(...args: unknown[]): void };
  /** Adapter injection for source tests; does not qualify an actual listener or Office installation. */
  createHost?(options: OfficeAddinHostOptionsV153Row761): Host;
  confirmationTimeoutMs?: number;
}

export class OfficeAddinMainV153Row761 {
  private host: Host | null = null;
  private transition: Promise<unknown> = Promise.resolve();
  private closing = false;
  private confirming = false;
  private readonly requests = new Set<AbortController>();

  constructor(private readonly deps: OfficeAddinMainDepsV153Row761) {}

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.transition.then(operation);
    this.transition = result.catch(() => undefined);
    return result;
  }

  /** Startup only restores a previously installed manifest and existing certificate. */
  initialize(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closing) return;
      try {
        const manifest = await readFile(join(this.deps.assetDirectory, "manifest.xml"), "utf8");
        const appIds = await this.deps.listInstalledApps();
        if (
          !(await officeAddinManifestIsInstalledV153Row761({
            homeDirectory: this.deps.homeDirectory,
            appIds,
            manifest,
          }))
        )
          return;
        const certificate = await readOfficeAddinCertificateV153Row761(this.deps.userDataDirectory);
        if (!this.closing) await this.startHost(certificate);
      } catch {
        this.deps.logger.warn(
          "[office-addin] restore failed; use explicit setup to inspect the problem",
        );
      }
    });
  }

  setup(): Promise<SetupResult> {
    return this.enqueue(async () => {
      if (this.closing)
        return { ok: false, problem: "Orvlet is closing. Reopen it before setting up the add-in." };
      try {
        const appIds = await this.deps.listInstalledApps();
        if (appIds.length === 0)
          return {
            ok: false,
            problem: "Install Word, Excel, or PowerPoint before setting up the Orvlet add-in.",
          };
        const manifest = await readFile(join(this.deps.assetDirectory, "manifest.xml"), "utf8");
        const certificate = await ensureOfficeAddinCertificateV153Row761(
          this.deps.userDataDirectory,
        );
        if (this.closing) return { ok: false, problem: "Orvlet closed before setup finished." };
        const installed = await installOfficeAddinManifestV153Row761({
          homeDirectory: this.deps.homeDirectory,
          appIds,
          manifest,
        });
        if (!installed.ok) return installed;
        if (this.closing) return { ok: false, problem: "Orvlet closed before setup finished." };
        await this.startHost(certificate);
        if (this.closing) return { ok: false, problem: "Orvlet closed before setup finished." };
        return {
          ok: true,
          certificatePath: certificate.certificatePath,
          installedApps: appIds.map(
            (id) => ({ word: "Word", excel: "Excel", powerpoint: "PowerPoint" })[id],
          ),
        };
      } catch {
        return {
          ok: false,
          problem:
            "Orvlet could not start its Office add-in. Check the local certificate and whether port 47361 is already in use, then retry setup.",
        };
      }
    });
  }

  /**
   * Writes a tracked-revision `.docx` under `office-exports/` in the user-data directory
   * (specs/docx-tracked-revisions-row1480.md). Local only; "Open in Word" stays a plain handoff.
   */
  exportTrackedRevisionDocx(
    input: TrackedRevisionInput,
    fileName: string,
  ): Promise<{ ok: true; export: TrackedRevisionExportResult } | { ok: false; problem: string }> {
    return this.enqueue(async () => {
      if (this.closing) return { ok: false as const, problem: "Orvlet is closing. Reopen it before exporting a document." };
      const safeName = fileName
        .replace(/[/\\]/gu, "-")
        .replace(/\.docx$/iu, "")
        .trim()
        .slice(0, 120);
      if (!safeName) return { ok: false as const, problem: "Name the exported document." };
      try {
        const exported = await writeTrackedRevisionDocxFile(input, join(this.deps.userDataDirectory, "office-exports", `${safeName}.docx`));
        return { ok: true as const, export: exported };
      } catch {
        return { ok: false as const, problem: "Orvlet could not write that tracked-revision document. Check the revisions and try again." };
      }
    });
  }

  private async startHost(certificate: { key: string; cert: string }): Promise<void> {
    if (this.host || this.closing) return;
    const options: OfficeAddinHostOptionsV153Row761 = {
      ...certificate,
      assetDirectory: this.deps.assetDirectory,
      listWorkspaces: () => this.listWorkspaces(),
      ask: (workspace, prompt, signal) => this.ask(workspace, prompt, signal),
    };
    const host = this.deps.createHost?.(options) ?? new OfficeAddinHostV153Row761(options);
    try {
      await host.start();
      if (this.closing) await host.stop();
      else this.host = host;
    } catch (error) {
      await host.stop().catch(() => undefined);
      throw error;
    }
  }

  private requestSignal(parent: AbortSignal | undefined, duration: number) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (parent?.aborted || this.closing) abort();
    else parent?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, duration);
    this.requests.add(controller);
    return {
      signal: controller.signal,
      dispose: () => {
        clearTimeout(timer);
        parent?.removeEventListener("abort", abort);
        this.requests.delete(controller);
        controller.abort();
      },
    };
  }

  private async discover(signal: AbortSignal): Promise<WorkspaceOwner[]> {
    if (signal.aborted || this.closing) return [];
    const windows = this.deps.bridge.relay.windows();
    const responses = await Promise.allSettled(
      windows.map((id) =>
        this.deps.bridge.relay.ask(
          id,
          "workspaces.list",
          {},
          signal,
          "shortcut",
          Date.now() + 5_000,
        ),
      ),
    );
    if (signal.aborted || this.closing) return [];
    const owners: WorkspaceOwner[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < responses.length; index++) {
      const response = responses[index]!;
      if (response.status !== "fulfilled" || !response.value.ok) continue;
      const parsed = mcpBridgeResultSchemas["workspaces.list"].safeParse(response.value.result);
      if (!parsed.success) continue;
      for (const workspace of parsed.data.workspaces) {
        if (workspace.noProject || seen.has(workspace.workspace)) continue;
        seen.add(workspace.workspace);
        owners.push({
          windowId: windows[index]!,
          workspace: workspace.workspace,
          name: workspace.name,
        });
      }
    }
    return owners;
  }

  async listWorkspaces(): Promise<OfficeAddinWorkspaceV153Row761[]> {
    const request = this.requestSignal(undefined, 5_000);
    try {
      return (await this.discover(request.signal)).map(({ workspace, name }) => ({
        workspace,
        name,
      }));
    } finally {
      request.dispose();
    }
  }

  async ask(
    workspace: string,
    prompt: string,
    parent: AbortSignal,
  ): Promise<OfficeAddinAskOutcomeV153Row761> {
    const refuse = (problem: string): OfficeAddinAskOutcomeV153Row761 => ({
      status: "refused",
      problem,
    });
    if (this.confirming)
      return refuse("Another Office request is already waiting for confirmation in Orvlet.");
    this.confirming = true;
    const request = this.requestSignal(parent, this.deps.confirmationTimeoutMs ?? 120_000);
    try {
      const owner = (await this.discover(request.signal)).find(
        (item) => item.workspace === workspace,
      );
      if (!owner || request.signal.aborted)
        return refuse("That workspace is no longer available. Refresh the Office pane.");
      const confirmed = await this.deps.bridge.confirmStart(
        owner.windowId,
        {
          client: { name: "Orvlet Office add-in", version: "1" },
          requesterLabel: "Office add-in",
          projectName: owner.name,
          workspace,
          mode: "ask",
          prompt,
        },
        request.signal,
      );
      if (!confirmed || request.signal.aborted || this.closing)
        return refuse("The Office task was not started.");
      const current = (await this.discover(request.signal)).find(
        (item) => item.workspace === workspace,
      );
      if (!current || current.windowId !== owner.windowId || request.signal.aborted || this.closing)
        return refuse(
          "The workspace owner changed before the task started. Refresh the Office pane.",
        );
      const response = await this.deps.bridge.relay.ask(
        owner.windowId,
        "tasks.start",
        { workspace, prompt, mode: "ask" },
        request.signal,
        "shortcut",
      );
      if (request.signal.aborted || this.closing)
        return refuse("The request was cancelled. Check Orvlet for a task already admitted.");
      if (!response.ok) return refuse(response.error.message);
      const parsed = mcpBridgeResultSchemas["tasks.start"].safeParse(response.result);
      if (!parsed.success || parsed.data.workspace !== workspace)
        return refuse("Orvlet returned a task for an invalid workspace.");
      if (!this.deps.openTask(owner.windowId, parsed.data.taskId))
        return refuse(
          "The task started, but its workspace window closed. Check Orvlet for the admitted task.",
        );
      return { status: "started", taskId: parsed.data.taskId };
    } catch {
      return refuse(
        "Orvlet could not complete the Office request. Refresh the pane and try again.",
      );
    } finally {
      this.confirming = false;
      request.dispose();
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    for (const request of this.requests) request.abort();
    const host = this.host;
    this.host = null;
    await host?.stop();
    await this.transition;
  }
}
