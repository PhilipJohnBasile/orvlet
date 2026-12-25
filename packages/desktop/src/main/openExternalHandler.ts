export interface OpenExternalAcknowledgement {
  opened: boolean;
}

export interface OpenExternalHandlerDependencies {
  isTrustedWindowSender(event: unknown): boolean;
  isAllowedUrl(url: string): boolean;
  openExternal(url: string): Promise<void>;
  warn(message: string): void;
}

/** Main-side acknowledgment for one external URL request. Never logs request or error content. */
export function createOpenExternalHandler(
  dependencies: OpenExternalHandlerDependencies,
): (event: unknown, payload: unknown) => Promise<OpenExternalAcknowledgement> {
  return async (event, payload) => {
    let trustedSender = false;
    try {
      trustedSender = dependencies.isTrustedWindowSender(event);
    } catch {
      // A failed sender check is a refusal.
    }
    if (!trustedSender) {
      dependencies.warn("[open-external] refused untrusted sender");
      return { opened: false };
    }

    let allowed = false;
    try {
      allowed = typeof payload === "string" && dependencies.isAllowedUrl(payload);
    } catch {
      // A failed URL policy check is a refusal.
    }
    if (!allowed || typeof payload !== "string") {
      dependencies.warn("[open-external] blocked unsupported request");
      return { opened: false };
    }

    try {
      await dependencies.openExternal(payload);
      return { opened: true };
    } catch {
      dependencies.warn("[open-external] failed to open external URL");
      return { opened: false };
    }
  };
}
