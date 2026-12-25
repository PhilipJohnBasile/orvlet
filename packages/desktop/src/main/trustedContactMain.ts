// Trusted contact drafts (specs/trusted-contact.md, parity row 1514). Main opens a message the
// user reviewed in their own Mail (a mailto: draft) or Messages (a new conversation; the text goes
// on the clipboard). The contact and its state come from the stored settings, never from the
// request, so a renderer cannot redirect a message or prepare a check-in before the contact agreed.
// Nothing is ever sent by Orvlet. Logs carry no name, address or message text.
import {
  trustedContactDraftRefusal,
  trustedContactDraftRequestSchema,
  trustedContactDraftUrl,
  trustedContactSchema,
  type TrustedContactDraftResult,
} from "@orvlet/shared/trusted-contact";

export interface TrustedContactDraftDependencies {
  isTrustedWindowSender(event: unknown): boolean;
  /** The stored `trustedContact` setting (Main's settings service). */
  readTrustedContact(): Promise<unknown>;
  openExternal(url: string): Promise<void>;
  writeClipboard(text: string): void;
  warn(message: string): void;
}

export function createTrustedContactDraftHandler(
  dependencies: TrustedContactDraftDependencies,
): (event: unknown, payload: unknown) => Promise<TrustedContactDraftResult> {
  return async (event, payload) => {
    let trusted = false;
    try {
      trusted = dependencies.isTrustedWindowSender(event);
    } catch {
      // A failed sender check is a refusal.
    }
    if (!trusted) {
      dependencies.warn("[trusted-contact] refused a draft request from an untrusted sender");
      return { opened: false, copied: false, error: "This window cannot prepare messages." };
    }
    const request = trustedContactDraftRequestSchema.safeParse(payload);
    if (!request.success) {
      dependencies.warn("[trusted-contact] refused an invalid draft request");
      return { opened: false, copied: false, error: "Review the message and confirm that you will send it yourself." };
    }
    let stored: unknown;
    try {
      stored = await dependencies.readTrustedContact();
    } catch {
      dependencies.warn("[trusted-contact] settings could not be read");
      return { opened: false, copied: false, error: "Orvlet could not read your trusted contact." };
    }
    const contact = trustedContactSchema.safeParse(stored);
    const refusal = trustedContactDraftRefusal(contact.success ? contact.data : null, request.data.purpose);
    if (refusal || !contact.success) {
      dependencies.warn(`[trusted-contact] refused a ${request.data.purpose} draft for the stored contact state`);
      return { opened: false, copied: false, error: refusal ?? "No trusted contact is set up." };
    }
    const url = trustedContactDraftUrl(contact.data, request.data);
    let copied = false;
    if (contact.data.channel === "messages") {
      try {
        dependencies.writeClipboard(request.data.body);
        copied = true;
      } catch {
        dependencies.warn("[trusted-contact] the message could not be copied");
        return { opened: false, copied: false, error: "The message could not be copied for Messages." };
      }
    }
    try {
      await dependencies.openExternal(url);
    } catch {
      dependencies.warn(`[trusted-contact] the ${contact.data.channel} app could not be opened`);
      return { opened: false, copied, app: contact.data.channel === "email" ? "Mail" : "Messages", error: "Your mail or messages app could not be opened." };
    }
    return { opened: true, copied, app: contact.data.channel === "email" ? "Mail" : "Messages" };
  };
}
