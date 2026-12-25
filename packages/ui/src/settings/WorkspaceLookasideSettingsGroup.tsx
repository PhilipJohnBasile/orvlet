import { isApprovedLookasideText } from "@orvlet/shared/workspace-lookaside-settings";
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useState } from "react";
import { useSettings } from "@/hooks/useSettingService.js";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export function WorkspaceLookasideSettingsGroup(props: { workspacePath?: string | null; workspaceIdentity?: string | null; remote: boolean }) {
  const { settings, update } = useSettings();
  const [text, setText] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const path = props.workspacePath;
  const identity = props.workspaceIdentity?.trim() || path;
  const grant = identity ? settings?.workspaceLookaside?.[identity] : undefined;
  const acceptable = isApprovedLookasideText(text);
  const available = !!path && !!identity && !props.remote && !identity.startsWith("remote:");
  async function save(enabled: boolean) {
    if (!available || !path || !identity) return;
    setSaving(true); setError(undefined);
    try {
      await update({ workspaceLookaside: { [identity]: { workspacePath: path, enabled,
        consentEpoch: grant?.consentEpoch ?? "", approvedText: enabled ? [text] : [] } } });
      setText(""); setConfirmed(false);
    } catch { setError("Could not save workspace approval. Reload settings and try again."); }
    finally { setSaving(false); }
  }
  return <SettingsSubsection title="Workspace lookaside drafts" description="Optionally let the built-in local Engine reuse approved text as speculative drafts. The model verifies every token. Conversation messages and tool results are never added automatically. Live prompt-prefill progress pauses for opted-in local drafts. Models with active presence, repetition or frequency penalties keep ordinary decoding.">
    <div className="space-y-3 p-4 text-ui-sm">
      <p>{available ? `Local workspace: ${path}` : "Select a local workspace to manage its approval."}</p>
      <p role="status">{grant?.enabled && available ? "Enabled for this workspace." : "Disabled."}</p>
      {available && <>
        <label className="block space-y-2"><span>Text approved for local drafting (up to 65,536 characters)</span>
          <Textarea value={text} maxLength={65_536} disabled={saving || !settings} onChange={(event) => { setText(event.target.value); setConfirmed(false); }} aria-label="Approved lookaside text" />
        </label>
        <label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} disabled={saving} onChange={(event) => setConfirmed(event.target.checked)} />
          <span>I approve this text for this workspace and confirm it contains no credentials, secrets or private state. This replaces the prior approval.</span></label>
        {text.trim() && !acceptable && <p role="alert">Remove credentials, secrets or personal identifiers before approving this text.</p>}
        <div className="flex gap-2">
          <Button disabled={saving || !settings || !confirmed || !acceptable} onClick={() => void save(true)}>Approve text and enable</Button>
          <Button variant="outline" disabled={saving || !settings || !grant?.enabled} onClick={() => void save(false)}>Revoke approval</Button>
        </div>
      </>}
      <p className="text-foreground-subtle">Approval stays on this Mac. Revoking stops new lookaside use; it does not delete the existing local cache.</p>
      {error && <p role="alert">{error}</p>}
    </div>
  </SettingsSubsection>;
}
