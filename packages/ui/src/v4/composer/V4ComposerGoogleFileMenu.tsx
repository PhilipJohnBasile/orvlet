/**
 * Google file for this message (specs/google-workspace-in-place-edit.md, "In-task file and
 * selection"): paste a Docs, Sheets or Slides link or pick a file with Google's Picker, set the
 * selection (paragraphs, an A1 range or slides), check that Orvlet may open it, and add a one-line
 * reference to the composer. Nothing is sent by the menu; the agent's tools read and edit the file.
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { FileTextIcon } from "lucide-react";
import { GOOGLE_FILE_KIND_LABEL, googleFileLink, isRemoteWorkspaceIdentity, tryParseGoogleFileReference, type GoogleWorkspaceFileAccess, type GoogleWorkspaceState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import { buildGoogleFileReference } from "@/google-workspace/googleFileSelection.js";

const POLL_MS = 1_000;

function V4ComposerGoogleFileMenuImpl({
  workspaceIdentity,
  disabled,
  onInsertText,
}: {
  workspaceIdentity?: string;
  disabled?: boolean;
  onInsertText: (text: string) => void;
}) {
  const service = useOptionalServices()?.googleWorkspaceService ?? null;
  const platform = useOptionalPlatform();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<GoogleWorkspaceState | null>(null);
  const [link, setLink] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [range, setRange] = useState("");
  const [access, setAccess] = useState<GoogleWorkspaceFileAccess | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pickedBefore = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const next = await service.getState();
      setState(next);
      // A pick that just finished selects the newest picked file.
      const newest = next.pickedFiles?.[0];
      if (!next.filePickPending && pickedBefore.current !== null && newest && `${newest.fileId}:${newest.pickedAt}` !== pickedBefore.current) {
        pickedBefore.current = null;
        setLink(googleFileLink({ kind: newest.kind, fileId: newest.fileId }));
        setAccess({ ok: true, fileId: newest.fileId, kind: newest.kind, name: newest.name });
        setMessage(`Picked "${newest.name}". Orvlet can open it now.`);
      } else if (!next.filePickPending && pickedBefore.current !== null) {
        pickedBefore.current = null;
        setMessage(next.lastError ?? "Nothing was picked.");
      }
    } catch (error) {
      logger.warn("[google-file] status failed", error);
    }
  }, [service]);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);
  // Follows a pick in the browser; nothing polls otherwise.
  useEffect(() => {
    if (!open || !state?.filePickPending) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [open, refresh, state?.filePickPending]);

  if (!service || (workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity))) return null;

  const reference = tryParseGoogleFileReference(link);
  const connected = state?.signedIn === true;
  const pickerReady = Boolean(state?.pickerAppId) && state?.hasPickerKey === true;

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await operation();
    } catch (error) {
      setMessage(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const check = () =>
    run(async () => {
      const result = await service.checkFileAccess({ file: link });
      setAccess(result);
    });

  const pick = () =>
    run(async () => {
      const newest = state?.pickedFiles?.[0];
      pickedBefore.current = newest ? `${newest.fileId}:${newest.pickedAt}` : "";
      const start = await service.beginFilePick();
      if (!start.followed) await platform?.openExternal(start.pickUrl);
      await refresh();
    });

  const insert = () => {
    const name = access?.ok && reference && access.fileId === reference.fileId ? access.name : undefined;
    const built = buildGoogleFileReference({ link, from, to, range }, name);
    if (!built.ok) {
      setMessage(built.message);
      return;
    }
    onInsertText(built.text);
    setOpen(false);
  };

  const unit = reference?.kind === "presentation" ? "Slides" : "Paragraphs";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ControlHintTooltip title="Add a Google Docs, Sheets or Slides file for the agent to read or edit">
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="default" aria-label="Google file" data-testid="v4-composer-google-file" disabled={disabled}>
            <FileTextIcon />
          </Button>
        </PopoverTrigger>
      </ControlHintTooltip>
      <PopoverContent align="start" className="w-96 space-y-2 p-3" data-testid="v4-composer-google-file-menu">
        <p className="text-ui-sm text-foreground-subtle">
          The agent can read a selection and propose changes; every change is shown to you before Google is changed.
        </p>
        {state && !connected ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="google-file-not-connected">
            Connect Google under Settings &gt; Connectors &gt; Google Docs and Slides first.
          </p>
        ) : null}
        <Input
          value={link}
          placeholder="https://docs.google.com/document/d/…"
          aria-label="Google file link"
          data-testid="google-file-link"
          className="font-mono"
          onChange={(event) => {
            setLink(event.currentTarget.value);
            setAccess(null);
          }}
        />
        <p className="text-ui-xs text-foreground-subtlest" data-testid="google-file-kind">
          {reference ? GOOGLE_FILE_KIND_LABEL[reference.kind] : link.trim() ? "Not a Google Docs, Sheets or Slides link." : "Paste a link or pick a file."}
        </p>
        {state?.pickedFiles?.length ? (
          <div className="space-y-1">
            <p className="text-ui-xs text-foreground-subtlest">Picked with Orvlet</p>
            <ul className="flex max-h-28 flex-col gap-0.5 overflow-auto">
              {state.pickedFiles.map((file) => (
                <li key={file.fileId}>
                  <button
                    type="button"
                    className="w-full truncate rounded-md px-1 py-0.5 text-left text-ui-sm text-foreground hover:bg-surface"
                    data-testid={`google-file-picked-${file.fileId}`}
                    onClick={() => {
                      setLink(googleFileLink({ kind: file.kind, fileId: file.fileId }));
                      setAccess({ ok: true, fileId: file.fileId, kind: file.kind, name: file.name });
                    }}
                  >
                    {GOOGLE_FILE_KIND_LABEL[file.kind]}: {file.name || file.fileId}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {reference?.kind === "spreadsheet" ? (
          <Input value={range} placeholder="Sheet1!A1:C10" aria-label="A1 range" data-testid="google-file-range" className="font-mono" onChange={(event) => setRange(event.currentTarget.value)} />
        ) : reference ? (
          <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
            <span>{unit}</span>
            <Input value={from} inputMode="numeric" placeholder="from" aria-label={`${unit} from`} data-testid="google-file-from" className="w-20" onChange={(event) => setFrom(event.currentTarget.value)} />
            <span>to</span>
            <Input value={to} inputMode="numeric" placeholder="to" aria-label={`${unit} to`} data-testid="google-file-to" className="w-20" onChange={(event) => setTo(event.currentTarget.value)} />
            <span className="text-ui-xs text-foreground-subtlest">empty: all</span>
          </div>
        ) : null}
        {access ? (
          <p className={access.ok ? "text-ui-sm text-foreground" : "text-ui-sm text-destructive"} data-testid="google-file-access">
            {access.ok ? `Orvlet can open "${access.name}".` : access.message}
          </p>
        ) : null}
        {message ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="google-file-message">
            {message}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="secondary" disabled={!reference || !connected || busy} data-testid="google-file-check" onClick={() => void check()}>
            Check access
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!connected || !pickerReady || busy || state?.filePickPending === true}
            title={pickerReady ? undefined : "Save your project number and browser API key under Settings > Connectors first."}
            data-testid="google-file-pick"
            onClick={() => void pick()}
          >
            {state?.filePickPending ? "Waiting for the picker…" : "Pick from Google Drive"}
          </Button>
          {state?.filePickPending && (
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void run(async () => {
              setState(await service.cancelFilePick());
              pickedBefore.current = null;
              setMessage("Picker cancelled.");
            })}>Cancel picker</Button>
          )}
          <Button type="button" size="sm" disabled={!reference || busy} data-testid="google-file-insert" onClick={insert}>
            Add to message
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export const V4ComposerGoogleFileMenu = memo(V4ComposerGoogleFileMenuImpl);
