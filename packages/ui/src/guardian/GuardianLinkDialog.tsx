// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The learner's guardian link (specs/guardian-learner-profiles.md, row 1513). The learner creates the
// link, sees exactly what a guardian may change and never sees, gives the guardian a pinned
// invitation, sees the policy that applies in plain words, and can end the link. The Local Host owns
// the link; the guardian acts from their own device through the LAN member relay.
import { useCallback, useEffect, useState } from "react";
import type { GuardianStateView, IGuardianService } from "@orvlet/services";
import type { GuardianUnlinkNotice } from "@orvlet/shared/guardian-policy";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { invalidateGuardianPolicy } from "@/guardian/useGuardianPolicy.js";
import { LanRelayListenerPanel, useLanRelaySession } from "@/lan-relay/LanRelayListenerPanel.js";
import { useLanRelayStore } from "@/lan-relay/lanRelayStore.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

const STATUS_LABEL = { invited: "Waiting for your guardian to accept", linked: "Linked", unlinked: "Ended" } as const;
const DELIVERY_LABEL = { pending: "Your guardian has not seen this yet", delivered: "Your guardian saw this", learnerOnly: "Only on this Mac" } as const;

export function GuardianLinkDialog({ onClose }: { onClose: () => void }) {
  const service: IGuardianService | null = useOptionalBaseWorkspaceServices()?.guardianService ?? null;
  const platform = useOptionalPlatform();
  const activity = useLanRelayStore((store) => store.activity.guardian);
  const session = useLanRelaySession("guardian");
  const [view, setView] = useState<GuardianStateView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [learnerName, setLearnerName] = useState("");
  const [guardianName, setGuardianName] = useState("");
  const [unlinkNotice, setUnlinkNotice] = useState<GuardianUnlinkNotice>("notify");
  const [invitation, setInvitation] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setView(await service.getState());
      invalidateGuardianPolicy();
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service]);
  useEffect(() => {
    void refresh();
  }, [refresh, activity]);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await refresh();
    } catch (runError) {
      setError(errorText(runError));
    } finally {
      setBusy(false);
    }
  };

  const enrollment = view?.enrollment ?? null;
  const open = enrollment && enrollment.status !== "unlinked";
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto" data-testid="guardian-link-dialog">
        <DialogHeader>
          <DialogTitle>Guardian link</DialogTitle>
          <DialogDescription>
            A guardian you choose can set a few controls for you on this Mac. It starts only when you create it and they accept it, and you can end it at any time.
          </DialogDescription>
        </DialogHeader>
        {!service ? <p className="text-ui-sm text-muted-foreground">The guardian link is available on this Mac's own window.</p> : null}
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        {view ? (
          <section className="flex flex-col gap-1 text-ui-sm" data-testid="guardian-scope">
            <h3 className="text-ui-md font-medium">What a guardian can change</h3>
            <ul className="list-disc pl-5">
              {view.scope.canChange.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <h3 className="text-ui-md font-medium">What a guardian never sees</h3>
            <ul className="list-disc pl-5">
              {view.scope.neverSees.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </section>
        ) : null}
        {view && !open ? (
          <section className="flex flex-col gap-2 text-ui-sm" data-testid="guardian-create">
            <label className="flex flex-col gap-1">
              Your name
              <Input data-testid="guardian-learner-name" value={learnerName} onChange={(event) => setLearnerName(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1">
              Your guardian's name
              <Input data-testid="guardian-guardian-name" value={guardianName} onChange={(event) => setGuardianName(event.target.value)} />
            </label>
            <fieldset className="flex flex-col gap-1">
              <legend>If the link ends</legend>
              <label className="flex items-center gap-2">
                <input type="radio" name="guardian-unlink" checked={unlinkNotice === "notify"} onChange={() => setUnlinkNotice("notify")} data-testid="guardian-unlink-notify" />
                Tell my guardian
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="guardian-unlink" checked={unlinkNotice === "silent"} onChange={() => setUnlinkNotice("silent")} data-testid="guardian-unlink-silent" />
                Do not tell my guardian
              </label>
            </fieldset>
            <div>
              <Button
                size="sm"
                data-testid="guardian-create-link"
                disabled={busy || !learnerName.trim() || !guardianName.trim()}
                onClick={() => void run(async () => setView(await service!.createLink({ learnerName, guardianName, unlinkNotice })))}
              >
                Create guardian link
              </Button>
            </div>
          </section>
        ) : null}
        {view && enrollment && open ? (
          <section className="flex flex-col gap-2 text-ui-sm" data-testid="guardian-link" data-status={enrollment.status}>
            <div className="flex items-center gap-2">
              <span>
                {enrollment.learnerName} and {enrollment.guardianName}
              </span>
              <Badge variant="secondary" data-testid="guardian-status">
                {STATUS_LABEL[enrollment.status]}
              </Badge>
            </div>
            <p className="text-muted-foreground">
              {enrollment.unlinkNotice === "notify" ? "If the link ends, your guardian is told." : "If the link ends, your guardian is not told."}
            </p>
            <h3 className="text-ui-md font-medium">Controls that apply now</h3>
            {view.active ? (
              <ul className="list-disc pl-5" data-testid="guardian-policy">
                {view.lines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : (
              <p data-testid="guardian-policy-inactive">None yet: controls start when your guardian accepts.</p>
            )}
            <LanRelayListenerPanel feature="guardian" label="Let your guardian connect on" />
            {session?.ownedHere && view.guardianRef ? (
              <div className="flex flex-col gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="guardian-new-code"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const issued = await platform!.issueLanRelayCode!({ feature: "guardian", ref: view.guardianRef!, label: enrollment.guardianName });
                      setInvitation(issued.invitation);
                    })
                  }
                >
                  {enrollment.status === "invited" ? "Create the invitation" : "New code to reconnect"}
                </Button>
                {invitation ? (
                  <code className="break-all rounded bg-muted p-2 text-ui-xs" data-testid="guardian-invitation">
                    {invitation}
                  </code>
                ) : null}
              </div>
            ) : null}
            <div>
              <Button
                size="sm"
                variant="destructive"
                data-testid="guardian-unlink"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const ended = await service!.unlink();
                    if (ended.notify.length) platform?.notifyLanRelayMembers?.({ feature: "guardian", refs: ended.notify });
                    if (ended.revoke.length) await platform?.revokeLanRelayMembers?.({ feature: "guardian", refs: ended.revoke });
                    toast("The guardian link ended. The controls no longer apply.");
                  })
                }
              >
                End the guardian link
              </Button>
            </div>
          </section>
        ) : null}
        {view?.notices.length ? (
          <section className="flex flex-col gap-1 text-ui-sm" data-testid="guardian-notices">
            <h3 className="text-ui-md font-medium">History</h3>
            <ul className="flex flex-col gap-1">
              {[...view.notices].reverse().map((notice) => (
                <li key={notice.id} data-testid="guardian-notice" data-kind={notice.kind} data-delivery={notice.delivery}>
                  <span>{notice.text}</span> <span className="text-muted-foreground">({DELIVERY_LABEL[notice.delivery]})</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
