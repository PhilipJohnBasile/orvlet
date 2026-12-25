/**
 * A confirmed `orvlet://ssh/open` link (specs/orvlet-links.md, "SSH session link"): the sheet asks
 * Root to open the connection dialog for this host. The link never carries a credential; the prompt
 * only becomes a new-session draft after the user has connected and the workspace is open.
 */
export interface OpenSshLinkRequest {
  host: string;
  username?: string;
  port?: number;
  folder?: string;
  prompt?: string;
}

const EVENT = "orvlet:open-ssh-link";

export function requestOpenSshLink(request: OpenSshLinkRequest): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: request }));
}

export function addOpenSshLinkListener(listener: (request: OpenSshLinkRequest) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail as Partial<OpenSshLinkRequest> | null;
    if (!detail || typeof detail.host !== "string" || !detail.host.trim()) return;
    listener({
      host: detail.host,
      ...(typeof detail.username === "string" && detail.username ? { username: detail.username } : {}),
      ...(typeof detail.port === "number" ? { port: detail.port } : {}),
      ...(typeof detail.folder === "string" && detail.folder ? { folder: detail.folder } : {}),
      ...(typeof detail.prompt === "string" && detail.prompt.trim() ? { prompt: detail.prompt } : {}),
    });
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
