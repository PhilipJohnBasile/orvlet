// Orvlet's own chrome around an MCP App (specs/mcp-apps.md): the header that names the server, the
// sandbox, what the app may do and what it asked for but did not get; the Exit full screen control;
// the list of refusals and unsupported requests; and a suggested follow-up message.
import { AppWindowIcon, CopyIcon, Minimize2Icon, Redo2Icon, ShieldCheckIcon, SquarePenIcon, Undo2Icon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import type { McpAppBlockedOrigins } from "./mcpAppHostCapabilities.js";

export function McpAppFrameHeader({
  label,
  resourceUri,
  approvalText,
  capabilitySentence,
  cspNote,
  permissionsNote,
  blocked,
  fullscreen,
  onExitFullscreen,
}: {
  label: string;
  resourceUri: string;
  approvalText: string;
  capabilitySentence: string | null;
  cspNote: string | null;
  permissionsNote: string | null;
  blocked: McpAppBlockedOrigins;
  fullscreen: boolean;
  onExitFullscreen: () => void;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 border-b border-border px-3 py-2",
        // In full screen the header sits at the top of the window: clear of the macOS window controls.
        fullscreen && "platform-mac-desktop:pl-20 platform-mac-desktop:pt-3",
      )}
    >
      <AppWindowIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="text-ui-sm font-medium text-foreground">{label}</p>
        <p className="truncate text-ui-xs text-muted-foreground" title={resourceUri}>
          {resourceUri}
        </p>
        <p className="flex items-center gap-1 text-ui-xs text-muted-foreground">
          <ShieldCheckIcon className="size-3" />
          {approvalText}
        </p>
        {capabilitySentence ? (
          <p className="text-ui-xs text-muted-foreground" data-testid="mcp-app-capabilities">
            {capabilitySentence}
          </p>
        ) : null}
        {cspNote ? (
          <p className="text-ui-xs text-muted-foreground">
            The app asked for network access to {cspNote}; Orvlet does not grant it.
          </p>
        ) : null}
        {permissionsNote ? (
          <p className="text-ui-xs text-muted-foreground">The app asked for {permissionsNote}; Orvlet does not grant it.</p>
        ) : null}
        {blocked.recent.length > 0 ? (
          <p
            className="text-ui-xs text-muted-foreground"
            data-testid="mcp-app-blocked"
            title="Reported in the app's console, which the app can also write; it never means access was granted."
          >
            Blocked by the sandbox: {blocked.recent.join(", ")}
            {blocked.reports > blocked.recent.length
              ? ` (${blocked.reports} refusals reported; the most recent are listed)`
              : ""}
          </p>
        ) : null}
      </div>
      {fullscreen ? (
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0 [app-region:no-drag]"
          data-testid="mcp-app-exit-fullscreen"
          onClick={onExitFullscreen}
        >
          <Minimize2Icon className="size-3.5" /> Exit full screen
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The user's own shared undo/redo for the bound document (row 1621): one step reverses the last
 * saved change whoever made it, through the document owner's history.
 */
export function McpAppDocumentBar({
  path,
  busy,
  onUndo,
  onRedo,
}: {
  path: string;
  busy: boolean;
  onUndo: () => void;
  onRedo: () => void;
}) {
  return (
    <div className="flex items-center gap-2 border-b border-border px-3 py-1.5" data-testid="mcp-app-document-bar">
      <p className="min-w-0 flex-1 truncate text-ui-xs text-muted-foreground" title={path}>
        Co-editing {path}
      </p>
      <Button size="sm" variant="ghost" disabled={busy} data-testid="mcp-app-document-undo" onClick={onUndo}>
        <Undo2Icon className="size-3.5" /> Undo
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} data-testid="mcp-app-document-redo" onClick={onRedo}>
        <Redo2Icon className="size-3.5" /> Redo
      </Button>
    </div>
  );
}

/**
 * A panel restored after a relaunch (row 1621, "Panel retention across a relaunch"): its page has
 * not run since the restart and starts only when the user presses Reopen app.
 */
export function McpAppRestoredPanel({
  serverName,
  resourceUri,
  documentPath,
  onReopen,
}: {
  serverName: string;
  resourceUri: string;
  documentPath: string | null;
  onReopen: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="mcp-app-restored">
      <div className="flex items-start gap-2 border-b border-border px-3 py-2">
        <AppWindowIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="text-ui-sm font-medium text-foreground">App from MCP server {serverName}</p>
          <p className="truncate text-ui-xs text-muted-foreground" title={resourceUri}>
            {resourceUri}
          </p>
        </div>
      </div>
      <div className="space-y-2 p-4">
        <p className="text-ui-sm text-muted-foreground">
          This panel was open before Orvlet restarted. Its page has not run since then and keeps no state from before.
          {documentPath ? ` Reopening it reads ${documentPath} from the workspace again.` : ""}
        </p>
        <Button size="sm" variant="outline" data-testid="mcp-app-reopen" onClick={onReopen}>
          <AppWindowIcon className="size-3.5" /> Reopen app
        </Button>
      </div>
    </div>
  );
}

export function McpAppFrameNotices({ notices, onDismiss }: { notices: readonly string[]; onDismiss: () => void }) {
  if (notices.length === 0) return null;
  return (
    <div className="flex items-start gap-2 border-b border-border bg-muted/40 px-3 py-2" data-testid="mcp-app-notices">
      <ul className="min-w-0 flex-1 list-none space-y-0.5 text-ui-xs text-muted-foreground">
        {notices.map((notice) => (
          <li key={notice}>{notice}</li>
        ))}
      </ul>
      <Button size="sm" variant="ghost" aria-label="Dismiss notices" onClick={onDismiss}>
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}

export function McpAppSuggestionBar({
  suggestion,
  startTaskDraft,
  onDismiss,
}: {
  suggestion: string | null;
  /** Plugin surfaces: opens a new task draft with the message; false when none could be opened. */
  startTaskDraft?: (text: string) => boolean;
  onDismiss: () => void;
}) {
  if (!suggestion) return null;
  return (
    <div className="flex items-start gap-2 border-b border-border bg-muted/40 px-3 py-2" data-testid="mcp-app-suggestion">
      <p className="min-w-0 flex-1 whitespace-pre-wrap text-ui-sm">
        <span className="font-medium">Suggested message: </span>
        {suggestion}
      </p>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          void navigator.clipboard.writeText(suggestion).then(() => toast("Message copied"));
        }}
      >
        <CopyIcon className="size-3.5" /> Copy message
      </Button>
      {startTaskDraft ? (
        <Button
          size="sm"
          variant="ghost"
          data-testid="mcp-app-suggestion-draft"
          onClick={() => {
            if (startTaskDraft(suggestion)) onDismiss();
            else toast("Could not open a new task draft.");
          }}
        >
          <SquarePenIcon className="size-3.5" /> Open as task draft
        </Button>
      ) : null}
      <Button size="sm" variant="ghost" aria-label="Dismiss" onClick={onDismiss}>
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}
