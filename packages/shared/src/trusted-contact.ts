/**
 * Trusted contact (specs/trusted-contact.md, parity row 1514). The user may name one trusted
 * contact and, after that person agreed, have Orvlet prepare a short check-in message that the
 * user reviews and sends themselves from Mail or Messages. Orvlet never sends anything, never
 * contacts the person on its own and never includes conversation content. Pure: no I/O.
 */
import { z } from "zod";

export const TRUSTED_CONTACT_NAME_MAX = 80;
export const TRUSTED_CONTACT_SUBJECT_MAX = 120;
export const TRUSTED_CONTACT_BODY_MAX = 1000;
export const TRUSTED_CONTACT_CHANNELS = ["email", "messages"] as const;
export type TrustedContactChannel = (typeof TRUSTED_CONTACT_CHANNELS)[number];
export const TRUSTED_CONTACT_STATUSES = ["added", "invited", "accepted"] as const;
export type TrustedContactStatus = (typeof TRUSTED_CONTACT_STATUSES)[number];
export const TRUSTED_CONTACT_PURPOSES = ["invitation", "check-in"] as const;
export type TrustedContactPurpose = (typeof TRUSTED_CONTACT_PURPOSES)[number];

const EMAIL = /^[^\s@<>(),;:"\\[\]?&#%]+@[^\s@<>(),;:"\\[\]?&#%]+\.[^\s@<>(),;:"\\[\]?&#%.]{2,}$/u;
const PHONE = /^\+?[0-9][0-9 ().-]{5,24}$/u;

/** The address in the form Orvlet stores and opens, or the reason it is not valid. */
export function normalizeTrustedContactAddress(channel: TrustedContactChannel, raw: string): { address: string } | { error: string } {
  const text = raw.trim();
  if (!text) return { error: channel === "email" ? "Enter an email address." : "Enter a phone number or an iMessage email address." };
  if (text.length > 254) return { error: "The address is too long." };
  if (EMAIL.test(text)) return { address: text };
  if (channel === "messages" && PHONE.test(text)) {
    const digits = text.replace(/[^0-9]/gu, "");
    if (digits.length < 6 || digits.length > 15) return { error: "Enter a phone number with 6 to 15 digits." };
    return { address: `${text.startsWith("+") ? "+" : ""}${digits}` };
  }
  return { error: channel === "email" ? "Enter a valid email address." : "Enter a valid phone number or iMessage email address." };
}

export const trustedContactSchema = z
  .object({
    name: z.string().trim().min(1).max(TRUSTED_CONTACT_NAME_MAX),
    channel: z.enum(TRUSTED_CONTACT_CHANNELS),
    address: z.string().trim().min(1).max(254),
    status: z.enum(TRUSTED_CONTACT_STATUSES),
    addedAt: z.number().int().nonnegative(),
    invitedAt: z.number().int().nonnegative().optional(),
    acceptedAt: z.number().int().nonnegative().optional(),
    lastCheckInAt: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((value) => !("error" in normalizeTrustedContactAddress(value.channel, value.address)), { message: "invalid address", path: ["address"] });
export type TrustedContact = z.infer<typeof trustedContactSchema>;

/** Stored value: a contact, or null after the user removed it. A bad stored value reads as absent. */
export const trustedContactSettingSchema = trustedContactSchema.nullable();

export const trustedContactDraftRequestSchema = z
  .object({
    purpose: z.enum(TRUSTED_CONTACT_PURPOSES),
    subject: z.string().max(TRUSTED_CONTACT_SUBJECT_MAX).optional(),
    body: z.string().trim().min(1).max(TRUSTED_CONTACT_BODY_MAX),
    /** The user ticked "I reviewed this message and will send it myself". */
    reviewed: z.literal(true),
  })
  .strict();
export type TrustedContactDraftRequest = z.infer<typeof trustedContactDraftRequestSchema>;

export const trustedContactDraftResultSchema = z
  .object({
    opened: z.boolean(),
    /** Messages only: the text was put on the clipboard for the user to paste. */
    copied: z.boolean(),
    app: z.enum(["Mail", "Messages"]).optional(),
    error: z.string().optional(),
  })
  .strict();
export type TrustedContactDraftResult = z.infer<typeof trustedContactDraftResultSchema>;

export function trustedContactInvitationText(contactName: string): { subject: string; body: string } {
  const name = contactName.trim();
  return {
    subject: "Would you be my trusted contact?",
    body: [
      `Hi ${name},`,
      "",
      "I use an app called Orvlet on my Mac. I would like to be able to send you a short check-in message if I ever want some support.",
      "You would only ever get a message that I have read and sent myself, like this one. Orvlet never contacts you on its own and never shares my conversations.",
      "Would you be OK being my trusted contact? It is fine to say no, and you can ask me to remove you at any time.",
    ].join("\n"),
  };
}

export function trustedContactCheckInText(contactName: string): { subject: string; body: string } {
  const name = contactName.trim();
  return {
    subject: "Checking in",
    body: [`Hi ${name},`, "", "Could you check in with me when you have a moment? I would appreciate hearing from you."].join("\n"),
  };
}

/** The reason a draft may not be prepared for this contact now, or null when it may. */
export function trustedContactDraftRefusal(contact: TrustedContact | null | undefined, purpose: TrustedContactPurpose): string | null {
  if (!contact) return "No trusted contact is set up.";
  if (purpose === "check-in" && contact.status !== "accepted") {
    return `A check-in can be prepared only after ${contact.name} agreed to be your trusted contact.`;
  }
  return null;
}

/**
 * The URL that opens a draft in the user's own app. Mail gets subject and body; Messages opens a
 * new message to the handle and the text goes on the clipboard (Messages has no supported way to
 * prefill it).
 */
export function trustedContactDraftUrl(contact: Pick<TrustedContact, "channel" | "address">, draft: { subject?: string; body: string }): string {
  if (contact.channel === "email") {
    const query = [`subject=${encodeURIComponent(draft.subject ?? "")}`, `body=${encodeURIComponent(draft.body)}`].join("&");
    return `mailto:${contact.address}?${query}`;
  }
  return `sms:${contact.address}`;
}
