import type { OrvletSshLink } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { requestOpenSshLink } from "@/lib/sshLinkEvents.js";
import { Exact, Field, SourceField, UntrustedNotice } from "@/sharing/orvletLinkSheetParts.js";

/**
 * Review of an `orvlet://ssh/open` link (specs/orvlet-links.md, "SSH session link"). Connect only
 * opens the connection form for this host; the user signs in there, and the prompt becomes a draft.
 */
export function SshLinkReview({ link, url, onClose }: { link: OrvletSshLink; url: string; onClose: () => void }) {
  const connect = () => {
    requestOpenSshLink({
      host: link.host,
      ...(link.username ? { username: link.username } : {}),
      ...(link.port ? { port: link.port } : {}),
      ...(link.folder ? { folder: link.folder } : {}),
      ...(link.prompt ? { prompt: link.prompt } : {}),
    });
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Open an SSH session from a link?</DialogTitle>
        <DialogDescription>Review the host. Connecting only opens the connection form; nothing is sent.</DialogDescription>
      </DialogHeader>
      <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
        <UntrustedNotice action="Connect" />
        <Field label="Host" testId="orvlet-link-ssh-host">
          {link.host}
        </Field>
        <Field label="User" testId="orvlet-link-ssh-user">
          {link.username ?? "Not set"}
        </Field>
        <Field label="Port" testId="orvlet-link-ssh-port">
          {link.port ?? 22}
        </Field>
        {link.folder ? (
          <Field label="Folder" testId="orvlet-link-ssh-folder">
            <Exact value={link.folder} />
          </Field>
        ) : null}
        {link.prompt ? (
          <Field label="Prompt (put into the new session's draft, never sent)">
            <Exact value={link.prompt} testId="orvlet-link-ssh-prompt" />
          </Field>
        ) : null}
        {link.notices.map((notice) => (
          <p key={notice} className="text-ui-sm text-foreground-subtle">
            {notice}
          </p>
        ))}
        <SourceField url={url} />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" onClick={connect} data-testid="orvlet-link-ssh-connect">
          Connect
        </Button>
      </DialogFooter>
    </>
  );
}
