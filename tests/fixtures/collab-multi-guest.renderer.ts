// The sharing window of the multi-guest co-editing acceptance (specs/collab-coediting-multi-guest-row1247.md).
// It runs the real HostCoeditSession against the real preload bridge (`window.orvlet`), the way the
// file editor's co-edit glue does, and exposes a small handle for the fixture's Main to drive.
import type { CollabDocMessages, CollabState, IPlatformService } from "@orvlet/shared";
import { HostCoeditSession } from "../../packages/ui/src/collab/coedit/hostCoeditSession.js";

const platform = (window as unknown as { orvlet: Required<IPlatformService> }).orvlet;
let state: CollabState | null = null;
let session: HostCoeditSession | null = null;
const ended: string[] = [];

platform.onCollabStateChanged((next: CollabState) => {
  state = next;
  if (!session) return;
  const shared = next.session;
  if (!shared || shared.doc?.docId !== session.docId) {
    session.endedByMain(shared?.docEnded ?? next.endedReason ?? "Sharing ended.");
    return;
  }
  session.retainGuests(shared.guests.map((guest) => guest.id));
});
platform.onCollabDocFromGuest((payload: CollabDocMessages) => session?.receive(payload));

const host = {
  async start(port: number) {
    state = await platform.startCollab({ taskId: "task-coedit", title: "Multi-guest co-edit", address: "127.0.0.1", port });
    return state.session ? { sessionId: state.session.sessionId, fingerprint: state.session.fingerprint, url: state.session.url } : { error: state.error };
  },
  code: () => state?.session?.pairing?.code ?? null,
  async renewCode() {
    state = await platform.renewCollabCode();
    return state.session?.pairing?.code ?? null;
  },
  guests: () => state?.session?.guests ?? [],
  async openDoc(text: string) {
    const sessionId = state!.session!.sessionId;
    session = new HostCoeditSession(
      {
        openCollabDoc: platform.openCollabDoc,
        closeCollabDoc: platform.closeCollabDoc,
        sendCollabDocMessages: platform.sendCollabDocMessages,
      },
      sessionId,
      "doc-multi-guest-electron",
      "shared.ts",
      text,
      (guestId) => state?.session?.guests.find((guest) => guest.id === guestId)?.name ?? "Guest",
      (reason) => ended.push(reason),
    );
    return session.start();
  },
  text: () => session?.peer.text.toString() ?? null,
  insert(at: number, text: string) {
    const peer = session!.peer;
    peer.text.insert(Math.min(at, peer.text.length), text);
  },
  awarenessNames: () =>
    [...(session?.peer.awareness.getStates().entries() ?? [])]
      .filter(([id]) => id !== session?.peer.doc.clientID)
      .map(([, value]) => (value as { user?: { name?: string } }).user?.name ?? "")
      .sort(),
  async removeGuest(guestId: string) {
    state = await platform.removeCollabGuest(guestId);
    return state.session?.guests.map((guest) => guest.name) ?? [];
  },
  docOpen: () => state?.session?.doc ?? null,
  ended: () => [...ended],
  async stop() {
    session?.stop();
    state = await platform.stopCollab();
  },
};
(window as unknown as { collabHost: typeof host }).collabHost = host;
document.body.dataset.ready = "true";
