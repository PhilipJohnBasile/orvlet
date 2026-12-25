// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Host-page side of the embedded chat UI (specs/embedded-chat-ui.md, "Browser isolation"). It puts
// the chat UI in a sandboxed frame (opaque origin), hands it one end of a MessageChannel and relays
// its requests to the host's own backend through `transport`. Host-only events never enter the frame.

export interface ChatFrameEvent {
  event: string;
  data: Record<string, unknown>;
  /** "host" events (such as a host approval request) go to `onHostEvent`, never to the frame. */
  audience?: "embed" | "host";
}

export interface ChatFrameTransport {
  /** Sends one embed request to the backend's OrvletEmbedHost and returns its response. */
  request(message: unknown): Promise<unknown>;
  /** Delivers backend events; returns the unsubscribe function. */
  subscribe(onEvent: (event: ChatFrameEvent) => void): () => void;
}

export interface ChatFrameOptions {
  container: HTMLElement;
  /** URL of the frame document on the host's origin, served with EMBED_FRAME_CSP. */
  frameUrl: string;
  transport: ChatFrameTransport;
  onHostEvent?: (event: ChatFrameEvent) => void;
  title?: string;
}

export interface ChatFrame {
  frame: HTMLIFrameElement;
  destroy(): void;
}

function requestId(message: unknown): string | number | null {
  const id = (message as { id?: unknown } | null)?.id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

export function mountOrvletChatFrame(options: ChatFrameOptions): ChatFrame {
  const frame = document.createElement("iframe");
  // No allow-same-origin: the embed gets an opaque origin and cannot reach the host page.
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("allow", "");
  frame.title = options.title ?? "Agent conversation";
  frame.style.border = "0";
  frame.style.width = "100%";
  frame.style.height = "100%";
  let channel: MessageChannel | undefined;
  let unsubscribe: (() => void) | undefined;
  let loads = 0;
  let destroyed = false;

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    unsubscribe?.();
    channel?.port1.close();
    frame.remove();
  };

  frame.addEventListener("load", () => {
    loads += 1;
    if (loads > 1) {
      // The frame navigated away from the document we connected; stop relaying for it.
      unsubscribe?.();
      channel?.port1.close();
      channel = undefined;
      return;
    }
    channel = new MessageChannel();
    const port = channel.port1;
    port.onmessage = (event) => {
      const message = event.data as unknown;
      void options.transport.request(message).then(
        (response) => port.postMessage({ type: "response", ...(response as object) }),
        () => port.postMessage({ type: "response", id: requestId(message), ok: false, error: { code: "failed", message: "The host could not deliver the request." } }),
      );
    };
    port.start();
    unsubscribe = options.transport.subscribe((event) => {
      if (event.audience === "host") options.onHostEvent?.(event);
      else port.postMessage({ type: "event", event: event.event, data: event.data });
    });
    // The sandboxed document has an opaque origin, so the target origin cannot be narrower than "*";
    // only the port is sent, and only to this frame's window.
    frame.contentWindow?.postMessage({ type: "orvlet-embed-port", protocol: 1 }, "*", [channel.port2]);
  });
  frame.src = options.frameUrl;
  options.container.append(frame);
  return { frame, destroy };
}
