// Transport between a host-side browser tab and the paired device that controls it (specs/environment-browser-tabs.md,
// row 3055). The tab bridge emits events for one device; this channel queues them for that device only, lets the device poll
// for them, answer a file picker with its own bytes and fetch a finished download once. It owns no tab state and never
// reads a file: the bridge behind `BrowserBridgePort` holds the page, the picker and the download bytes.
import { VersionedValue } from "./remoteControlVersioned.js";

export type RemoteBrowserEvent =
  | { seq: number; kind: "clipboard"; tabId: string; action: "copy" | "cut"; text: string }
  | { seq: number; kind: "file-picker"; tabId: string; requestId: string; multiple: boolean }
  | { seq: number; kind: "download"; tabId: string; downloadId: string; name: string; size: number }
  | { seq: number; kind: "download-revoked"; tabId: string; downloadId: string }
  | { seq: number; kind: "popup"; tabId: string; popupTabId: string };

type EventInput = RemoteBrowserEvent extends infer E ? (E extends { seq: number } ? Omit<E, "seq"> : never) : never;

export interface BrowserBridgePort {
  answerPicker(requestId: string, files: Array<{ name: string; mimeType: string; bytes: Uint8Array }> | null): Promise<boolean>;
  acceptDownload(downloadId: string): Promise<{ name: string; bytes: Uint8Array } | null>;
  declineDownload(downloadId: string): Promise<void>;
}

const MAX_QUEUED = 50;
const MAX_FILES = 10;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

export class RemoteBrowserChannel {
  private readonly queues = new Map<string, VersionedValue<RemoteBrowserEvent[]>>();
  /** Which device a picker or download belongs to: another device can never answer or take it. */
  private readonly owners = new Map<string, string>();
  private seq = 0;

  constructor(private readonly port: BrowserBridgePort) {}

  queueOf(deviceId: string): VersionedValue<RemoteBrowserEvent[]> {
    let queue = this.queues.get(deviceId);
    if (!queue) {
      queue = new VersionedValue<RemoteBrowserEvent[]>([]);
      this.queues.set(deviceId, queue);
    }
    return queue;
  }

  /** The tab bridge's `emit`: the event goes to that device's queue and nowhere else. */
  push(deviceId: string, event: EventInput): void {
    this.seq += 1;
    const queue = this.queueOf(deviceId);
    if (event.kind === "file-picker") this.owners.set(event.requestId, deviceId);
    if (event.kind === "download") this.owners.set(event.downloadId, deviceId);
    queue.set([...queue.get().value, { ...event, seq: this.seq } as RemoteBrowserEvent].slice(-MAX_QUEUED));
  }

  async answerPicker(deviceId: string, requestId: string, files: Array<{ name: string; mimeType: string; base64: string }> | null): Promise<boolean> {
    if (this.owners.get(requestId) !== deviceId) return false;
    if (files && (files.length > MAX_FILES || files.some((file) => file.base64.length > MAX_FILE_BYTES * 1.4))) throw new Error("Those files are too large for the page's picker.");
    this.owners.delete(requestId);
    return this.port.answerPicker(requestId, files ? files.map((file) => ({ name: file.name, mimeType: file.mimeType, bytes: new Uint8Array(Buffer.from(file.base64, "base64")) })) : null);
  }

  async takeDownload(deviceId: string, downloadId: string): Promise<{ name: string; bytes: Uint8Array } | null> {
    if (this.owners.get(downloadId) !== deviceId) return null;
    this.owners.delete(downloadId);
    return this.port.acceptDownload(downloadId);
  }

  async declineDownload(deviceId: string, downloadId: string): Promise<boolean> {
    if (this.owners.get(downloadId) !== deviceId) return false;
    this.owners.delete(downloadId);
    await this.port.declineDownload(downloadId);
    return true;
  }
}
