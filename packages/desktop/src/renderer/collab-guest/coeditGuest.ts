// The guest's co-editing page script (specs/collab-coediting.md, "Guest page /coedit"): binds a
// textarea to the Yjs replica. Typing becomes one Y.Text replacement of the changed range; remote
// changes rewrite the textarea and keep the guest's selection through Yjs relative positions. The
// guest token comes from the task page's session storage and is sent only in the Authorization header.
import { Y, coeditTextChange, type CoeditPeer } from "@orvlet/shared/collab-coedit-peer";
import { CoeditGuestClient, type CoeditTransport } from "./coeditClient.js";

const TOKEN_KEY = "orvlet-collab-token";
const GUEST_COLOR = "#175cd3";

function readToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function transport(token: string): CoeditTransport {
  const headers = { Authorization: `Bearer ${token}` };
  const call = async (path: string, init: RequestInit) => {
    const response = await fetch(`/api/v1/${path}`, { ...init, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    const body = (await response.json().catch(() => ({}))) as unknown;
    return { status: response.status, body };
  };
  return {
    get: (path, signal) => call(path, { method: "GET", headers, signal }),
    post: (path, body) => call(path, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  };
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let at = 0; at < index && at < text.length; at += 1) if (text.charCodeAt(at) === 10) line += 1;
  return line;
}

function start(): void {
  const area = document.getElementById("coedit-text") as HTMLTextAreaElement | null;
  const status = document.getElementById("coedit-status");
  const peers = document.getElementById("coedit-peers");
  const title = document.getElementById("coedit-name");
  const token = readToken();
  if (!area || !status || !peers || !title) return;
  if (!token) {
    status.textContent = "Join the session on the task page first.";
    return;
  }
  const local = { local: true };
  let peer: CoeditPeer | null = null;
  let shown = "";
  let selection: { anchor: Y.RelativePosition; head: Y.RelativePosition } | null = null;

  const rememberSelection = () => {
    if (!peer) return;
    const anchor = Y.createRelativePositionFromTypeIndex(peer.text, area.selectionStart);
    const head = Y.createRelativePositionFromTypeIndex(peer.text, area.selectionEnd);
    selection = { anchor, head };
    peer.awareness.setLocalStateField("cursor", { anchor: Y.relativePositionToJSON(anchor), head: Y.relativePositionToJSON(head) });
  };

  const showPeers = () => {
    if (!peer) return;
    const text = peer.text.toString();
    const parts: string[] = [];
    peer.awareness.getStates().forEach((state, clientId) => {
      if (clientId === peer!.awareness.clientID) return;
      const user = (state as { user?: { name?: string } }).user;
      const cursor = (state as { cursor?: { head?: unknown } }).cursor;
      let where = "";
      if (cursor?.head) {
        const absolute = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor.head), peer!.doc);
        if (absolute) where = ` is on line ${lineOf(text, absolute.index)}`;
      }
      parts.push(`${user?.name ?? "Someone"}${where || " is here"}`);
    });
    peers.textContent = parts.join(" · ");
  };

  const render = () => {
    if (!peer) return;
    const next = peer.text.toString();
    if (next !== area.value) {
      area.value = next;
      if (selection) {
        const anchor = Y.createAbsolutePositionFromRelativePosition(selection.anchor, peer.doc);
        const head = Y.createAbsolutePositionFromRelativePosition(selection.head, peer.doc);
        if (anchor && head) area.setSelectionRange(Math.min(anchor.index, head.index), Math.max(anchor.index, head.index));
      }
    }
    shown = next;
    showPeers();
  };

  const client = new CoeditGuestClient(transport(token), { name: "Guest", color: GUEST_COLOR }, {
    onPeer: (next, doc) => {
      peer = next;
      title.textContent = doc.name;
      area.disabled = false;
      area.value = "";
      shown = "";
      selection = null;
      status.textContent = "Co-editing with the host and any other guests. Your changes appear for everyone as you type; the host saves the file.";
      next.text.observe(() => render());
      next.awareness.on("change", showPeers);
    },
    onEnded: (reason) => {
      peer = null;
      area.disabled = true;
      status.textContent = reason ?? "The host is not co-editing a file right now.";
      peers.textContent = "";
    },
    onStatus: (text) => {
      status.textContent = text;
    },
  });

  area.addEventListener("input", () => {
    if (!peer) return;
    const change = coeditTextChange(shown, area.value);
    if (change) {
      peer.doc.transact(() => {
        if (change.remove > 0) peer!.text.delete(change.from, change.remove);
        if (change.insert) peer!.text.insert(change.from, change.insert);
      }, local);
      shown = peer.text.toString();
    }
    rememberSelection();
  });
  for (const type of ["select", "keyup", "click", "focus"]) area.addEventListener(type, rememberSelection);
  void client.run(new AbortController().signal);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
