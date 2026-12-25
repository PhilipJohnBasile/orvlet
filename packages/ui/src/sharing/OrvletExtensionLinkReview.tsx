import { useMemo, useState } from "react";
import {
  buildMcpServerConfigFromLink,
  mcpServerAllowlistCandidate,
  type OrvletExtensionLink,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useExtensionAllowlist } from "@/hooks/useExtensionAllowlist.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useMcpStore } from "@/store/mcpStore.js";
import { persistCliMcpToUserDirectory } from "@/store/mcpStoreDesktop.js";
import { Exact, Field, SourceField, UntrustedNotice, errorText } from "@/sharing/orvletLinkSheetParts.js";

/**
 * Review of an `orvlet://extension/install` link (specs/orvlet-links.md): the exact command,
 * arguments, environment variable names or URL, the allowlist decision, and an entry that starts
 * turned off unless the user turns it on.
 */
export function ExtensionLinkReview({ link, url, onClose }: { link: OrvletExtensionLink; url: string; onClose: () => void }) {
  const platform = useOptionalPlatform();
  const services = useOptionalBaseWorkspaceServices();
  const allowlist = useExtensionAllowlist();
  const servers = useMcpStore((state) => state.servers);
  const existingNames = useMemo(() => servers.map((item) => item.name), [servers]);
  const [envValues, setEnvValues] = useState<Record<string, string>>({});
  const [turnOn, setTurnOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const server = link.server;
  const config = useMemo(() => buildMcpServerConfigFromLink(link, envValues, turnOn), [envValues, link, turnOn]);
  const decision = allowlist.evaluate(mcpServerAllowlistCandidate(link.serverName, config));
  const nameTaken = existingNames.includes(link.serverName);

  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      // The local MCP writer checks the allowlist again before writing (specs/extension-allowlist.md).
      const persisted = await persistCliMcpToUserDirectory(
        platform,
        { action: "upsert", source: "orvletagentmcp", name: link.serverName, config },
        platform?.saveMcpToUserDirectory ? null : (services?.mcpSyncService ?? null),
      );
      if (!persisted) throw new Error("Adding MCP servers is not available here.");
      await useMcpStore.getState().loadMcpFromUserDirectory();
      toast(
        turnOn
          ? `Added the MCP server ${link.serverName}. New tasks can use it.`
          : `Added the MCP server ${link.serverName}, turned off. Turn it on in Settings → MCP.`,
      );
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add MCP server from a link?</DialogTitle>
        <DialogDescription>
          Review exactly what would run. Adding saves a user MCP server entry; it does not start anything now.
        </DialogDescription>
      </DialogHeader>
      <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
        <UntrustedNotice action="Add server" />
        <Field label="Name" testId="orvlet-link-extension-name">
          {link.displayName}
        </Field>
        {link.description ? <Field label="Description">{link.description}</Field> : null}
        <Field label="Server name">
          <span className="font-mono">{link.serverName}</span>
        </Field>
        {server.transport === "stdio" ? (
          <>
            <Field label="Command">
              <Exact value={server.command} testId="orvlet-link-extension-command" />
            </Field>
            <Field label={`Arguments (${server.args.length})`}>
              {server.args.length ? (
                <ol className="space-y-1" data-testid="orvlet-link-extension-args">
                  {server.args.map((arg, index) => (
                    // eslint-disable-next-line react/no-array-index-key -- arguments may repeat; the position is the identity.
                    <li key={index}>
                      <Exact value={arg} />
                    </li>
                  ))}
                </ol>
              ) : (
                <span className="text-foreground-subtle">None</span>
              )}
            </Field>
            <Field label={`Environment variables (${server.envKeys.length})`}>
              {server.envKeys.length ? (
                <div className="space-y-2" data-testid="orvlet-link-extension-env">
                  <p className="text-ui-sm text-foreground-subtle">
                    The link names these variables but never carries their values. Values you type are stored in
                    your MCP configuration file.
                  </p>
                  {server.envKeys.map((key) => (
                    <div key={key.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] items-center gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-ui-sm">{key.name}</div>
                        {key.description ? (
                          <div className="text-ui-sm text-foreground-subtle">{key.description}</div>
                        ) : null}
                      </div>
                      <Input
                        type="password"
                        aria-label={`Value of ${key.name}`}
                        placeholder="Optional value"
                        value={envValues[key.name] ?? ""}
                        onChange={(event) => setEnvValues((current) => ({ ...current, [key.name]: event.target.value }))}
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <span className="text-foreground-subtle">None</span>
              )}
            </Field>
          </>
        ) : (
          <Field label={`Server URL (${server.transport})`}>
            <Exact value={server.url} testId="orvlet-link-extension-url" />
          </Field>
        )}
        {link.notices.length ? (
          <ul className="list-disc space-y-1 pl-5 text-ui-sm text-foreground">
            {link.notices.map((notice) => (
              <li key={notice}>{notice}</li>
            ))}
          </ul>
        ) : null}
        <SourceField url={url} />
        <label className="flex items-center justify-between gap-3">
          <span className="text-ui-base text-foreground">Turn on after adding</span>
          <Switch aria-label="Turn on after adding" checked={turnOn} onCheckedChange={setTurnOn} />
        </label>
        {!decision.allowed ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="orvlet-link-allowlist-blocked">
            {decision.reason}
          </p>
        ) : null}
        {nameTaken ? (
          <p className="text-ui-sm text-destructive" role="alert">
            An MCP server named {link.serverName} already exists. Remove or rename it first.
          </p>
        ) : null}
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          data-testid="orvlet-link-confirm"
          disabled={busy || !decision.allowed || nameTaken}
          onClick={() => void install()}
        >
          Add server
        </Button>
      </DialogFooter>
    </>
  );
}
