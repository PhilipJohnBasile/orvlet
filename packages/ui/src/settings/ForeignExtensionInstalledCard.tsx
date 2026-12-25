/**
 * One installed extension in Settings → Extensions → VS Code extensions (sandboxed) (row 1611
 * class 2): Enable (pinned to the package hash), Disable, Remove, Run in sandbox on a project
 * file and the explicit Write to file of the result.
 */
import { useState } from "react";
import type { ForeignExtensionRunResult, ForeignExtensionView } from "@orvlet/shared/foreign-extension-contract";
import type { ForeignSelection } from "@orvlet/shared/foreign-extension-sandbox";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";
import { ForeignExtensionRunResult as RunResult, errorText, fieldClass, short, type ForeignExtensionService } from "@/settings/ForeignExtensionCards.js";

function relativeTo(workspacePath: string, path: string): string | null {
  const root = workspacePath.endsWith("/") ? workspacePath : `${workspacePath}/`;
  return path.startsWith(root) ? path.slice(root.length) : null;
}

export function ForeignExtensionInstalledCard({
  extension,
  busy,
  runAvailable,
  workspacePath,
  workspaceIdentity,
  service,
  pickFile,
  onError,
  onChanged,
}: {
  extension: ForeignExtensionView;
  busy: boolean;
  runAvailable: boolean;
  workspacePath: string | null;
  workspaceIdentity: string | null;
  service: ForeignExtensionService | null;
  pickFile: () => Promise<string | null>;
  onError: (message: string | null) => void;
  onChanged: () => Promise<void>;
}) {
  const [command, setCommand] = useState(extension.commands[0]?.command ?? "");
  const [relativePath, setRelativePath] = useState("");
  const [selectionMode, setSelectionMode] = useState<"whole" | "cursor">("whole");
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [result, setResult] = useState<ForeignExtensionRunResult | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const disabled = busy || working !== null;

  const run = async (label: string, action: () => Promise<void>) => {
    setWorking(label);
    onError(null);
    setNote(null);
    try {
      await action();
    } catch (error) {
      onError(errorText(error));
    } finally {
      setWorking(null);
    }
  };
  const selections = (): ForeignSelection[] | undefined => {
    if (selectionMode === "whole") return undefined;
    const position = { line: Math.max(0, cursor.line - 1), character: Math.max(0, cursor.column - 1) };
    return [{ anchor: position, active: position }];
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border p-2" data-testid="foreign-ext-row" data-foreign-ext-id={extension.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 text-ui-sm">
          <p className="font-medium text-foreground">
            {extension.displayName ?? extension.id}{" "}
            <span className="font-normal text-foreground-subtle">
              · {extension.id} {extension.version} · {extension.enabled ? "On" : "Off"}
            </span>
          </p>
          <p className="text-foreground-subtle">
            License: {extension.license.declared ?? "none stated"} (accepted) · Package hash {short(extension.treeSha256)}
          </p>
        </div>
        <div className="flex gap-2">
          {extension.enabled ? (
            <Button size="sm" variant="outline" disabled={disabled} data-testid="foreign-ext-disable"
              onClick={() => void run("disable", async () => {
                await service?.setForeignExtensionEnabled?.({ id: extension.id, enabled: false });
                await onChanged();
              })}
            >
              Disable
            </Button>
          ) : (
            <Button size="sm" disabled={disabled} data-testid="foreign-ext-enable"
              onClick={() => void run("enable", async () => {
                await service?.setForeignExtensionEnabled?.({ id: extension.id, enabled: true, treeSha256: extension.treeSha256 });
                await onChanged();
              })}
            >
              Enable
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={disabled} data-testid="foreign-ext-remove"
            onClick={() => void run("remove", async () => {
              await service?.removeForeignExtension?.({ id: extension.id });
              await onChanged();
            })}
          >
            Remove
          </Button>
        </div>
      </div>

      {extension.enabled && runAvailable ? (
        <div className="flex flex-col gap-1.5" data-testid="foreign-ext-run-form">
          {!workspacePath ? (
            <p className="text-ui-sm text-foreground-subtle">Open a project to run a command on one of its files.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Select value={toSelectValue(command)} onValueChange={(value) => setCommand(fromSelectValue(value))}>
                  <SelectTrigger className={fieldClass} aria-label="Command" data-testid="foreign-ext-command">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {extension.commands.map((entry) => (
                      <SelectItem key={entry.command} value={entry.command}>
                        {entry.category ? `${entry.category}: ` : ""}
                        {entry.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <input
                  className={`${fieldClass} flex-1`}
                  value={relativePath}
                  onChange={(event) => setRelativePath(event.target.value)}
                  placeholder="File in this project, e.g. src/notes.txt"
                  aria-label="File in this project"
                  data-testid="foreign-ext-file"
                />
                <Button size="sm" variant="outline" disabled={disabled}
                  onClick={() => void run("pick", async () => {
                    const path = await pickFile();
                    if (!path) return;
                    const relative = relativeTo(workspacePath, path);
                    if (relative === null) throw new Error("Choose a file inside this project.");
                    setRelativePath(relative);
                  })}
                >
                  Choose…
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground">
                <Select value={selectionMode} onValueChange={(value) => setSelectionMode(value as "whole" | "cursor")}>
                  <SelectTrigger className={fieldClass} aria-label="Selection" data-testid="foreign-ext-selection">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="whole">Whole file selected</SelectItem>
                    <SelectItem value="cursor">Cursor at line and column</SelectItem>
                  </SelectContent>
                </Select>
                {selectionMode === "cursor" ? (
                  <>
                    <input className={`${fieldClass} w-16`} type="number" min={1} value={cursor.line} aria-label="Line"
                      onChange={(event) => setCursor({ ...cursor, line: Number(event.target.value) || 1 })} />
                    <input className={`${fieldClass} w-16`} type="number" min={1} value={cursor.column} aria-label="Column"
                      onChange={(event) => setCursor({ ...cursor, column: Number(event.target.value) || 1 })} />
                  </>
                ) : null}
                <Button size="sm" disabled={disabled || !command || !relativePath.trim()} data-testid="foreign-ext-run"
                  onClick={() => void run("run", async () => {
                    if (!service?.runForeignExtensionCommand) return;
                    const chosen = selections();
                    setResult(
                      await service.runForeignExtensionCommand({
                        id: extension.id,
                        command,
                        workspacePath,
                        ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
                        relativePath: relativePath.trim(),
                        ...(chosen ? { selections: chosen } : {}),
                      }),
                    );
                  })}
                >
                  {working === "run" ? "Running…" : "Run in sandbox"}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {result ? (
        <RunResult
          result={result}
          disabled={disabled}
          note={note}
          onWrite={() =>
            void run("write", async () => {
              if (!service?.writeForeignExtensionResult || !workspacePath || result.resultText === undefined) return;
              await service.writeForeignExtensionResult({
                workspacePath,
                ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
                relativePath: result.relativePath,
                expectedOriginalSha256: result.originalSha256,
                text: result.resultText,
              });
              setResult(null);
              setNote(`Wrote ${result.relativePath}.`);
            })
          }
        />
      ) : note ? (
        <p className="text-ui-sm text-foreground" data-testid="foreign-ext-written">
          {note}
        </p>
      ) : null}
    </div>
  );
}

