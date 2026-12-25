// Per-server command sandbox of a stdio MCP server (specs/mcp-sandbox.md): mode, network and the
// folders the server may write.
import { Switch } from "@/components/ui/switch.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import type { FormState } from "./mcpSettingsShared.js";

export function McpServerSandboxFields({
  form,
  update,
}: {
  form: FormState;
  update: (patch: Partial<FormState>) => void;
}) {
  const sandboxed = form.sandboxMode !== "";
  return (
    <div className="space-y-3" data-testid="mcp-server-sandbox">
      <div className="space-y-1.5">
        <div className="text-ui-sm font-medium text-foreground">Command sandbox</div>
        <Select
          value={form.sandboxMode || "off"}
          onValueChange={(value) =>
            update({ sandboxMode: value === "off" ? "" : (value as FormState["sandboxMode"]) })
          }
        >
          <SelectTrigger size="lg" className="w-56" aria-label="Command sandbox" data-testid="mcp-server-sandbox-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="off">Off (no sandbox)</SelectItem>
            <SelectItem value="read-only">Read only</SelectItem>
            <SelectItem value="workspace-write">Workspace write</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-ui-sm text-foreground-subtle">
          {sandboxed
            ? "The server and everything it starts run in the command sandbox. It can read files, write only to temporary folders (and the project in Workspace write) plus the folders below, and reach the network only when allowed."
            : "The server runs with your full access, like a program you start yourself."}
        </p>
      </div>
      {sandboxed ? (
        <>
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            <Switch
              checked={form.sandboxNetwork}
              onCheckedChange={(checked) => update({ sandboxNetwork: checked })}
              aria-label="Allow network"
              data-testid="mcp-server-sandbox-network"
            />
            Allow network
          </label>
          <div className="space-y-1.5">
            <div className="text-ui-sm font-medium text-foreground">Writable folders (one absolute path per line)</div>
            <SettingsFormTextarea
              rows={3}
              className="font-mono text-ui-base"
              placeholder="/Users/me/notes"
              value={form.sandboxFolders}
              onChange={(event) => update({ sandboxFolders: event.target.value })}
              data-testid="mcp-server-sandbox-folders"
            />
          </div>
        </>
      ) : null}
    </div>
  );
}
