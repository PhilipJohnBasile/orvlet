/**
 * Document-bound MessagePort bridge for MCP App iframes (specs/mcp-apps.md, row #3290).
 * Pure DOM/MessagePort logic with zero Electron import so it can be unit-tested directly.
 */
export const MCP_APP_DOCUMENT_LINK_MARKER = "orvlet-mcp-app-document";
const MAX_UNCONFIRMED_MESSAGES = 256;

export interface McpAppFrameLike {
  readonly contentWindow: { postMessage(message: unknown, targetOrigin: string): void } | null;
}

export interface McpAppPortLike {
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  postMessage(message: unknown): void;
}

export interface McpAppMessageEventLike {
  readonly source: unknown;
  readonly data: unknown;
  readonly ports?: readonly McpAppPortLike[];
}

interface DocumentLinkState {
  link: McpAppPortLike | "window" | null;
  nextProbe: number;
  deliver: (data: unknown) => void;
  readonly unconfirmed: Map<number, unknown>;
}

const documentLinks = new WeakMap<object, DocumentLinkState>();

function isBootstrapMessage(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { orvletMcpAppDocument?: unknown }).orvletMcpAppDocument === MCP_APP_DOCUMENT_LINK_MARKER
  );
}

/**
 * Ties the MCP App bridge to the iframe's first document via its bootstrap `MessagePort`.
 * Once bound to a port, every inbound `app -> host` message is queued until the first document
 * replies to an `{ alive }` probe on that port, and every `host -> app` message travels over that
 * port. If the iframe navigates away, the original port is dead and messages from the navigated
 * document are dropped.
 */
export function attachMcpAppDocumentBridge(
  frame: McpAppFrameLike,
  deliver: (data: unknown) => void,
  hostOrigin: string,
): { receive: (event: McpAppMessageEventLike) => void; post: (message: unknown) => void } {
  let state = documentLinks.get(frame);
  if (state === undefined) {
    state = { link: null, nextProbe: 0, deliver, unconfirmed: new Map() };
    documentLinks.set(frame, state);
  }
  const current = state;
  current.deliver = deliver;

  return {
    receive(event) {
      const appWindow = frame.contentWindow;
      if (!appWindow || event.source !== appWindow) return;

      if (current.link === null) {
        const port = isBootstrapMessage(event.data) ? (event.ports?.[0] ?? null) : null;
        if (port !== null) {
          current.link = port;
          port.onmessage = (reply) => {
            const probe =
              typeof reply.data === "object" && reply.data !== null
                ? (reply.data as { alive?: unknown }).alive
                : undefined;
            if (typeof probe !== "number" || !current.unconfirmed.has(probe)) return;
            const payload = current.unconfirmed.get(probe);
            current.unconfirmed.delete(probe);
            current.deliver(payload);
          };
          return;
        }
        current.link = "window";
      }

      // Reject late bootstrap handshakes from a navigated second document.
      if (isBootstrapMessage(event.data)) return;

      if (current.link === "window") {
        current.deliver(event.data);
        return;
      }

      if (current.unconfirmed.size >= MAX_UNCONFIRMED_MESSAGES) return;
      const probeId = current.nextProbe;
      current.nextProbe += 1;
      current.unconfirmed.set(probeId, event.data);
      current.link.postMessage({ alive: probeId });
    },

    post(message) {
      if (current.link === "window") {
        frame.contentWindow?.postMessage(message, "*");
      } else if (current.link !== null) {
        current.link.postMessage({ message, origin: hostOrigin });
      }
    },
  };
}
