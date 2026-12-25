/**
 * Whether this launch registers Orvlet as the operating system's default `orvlet://` handler.
 *
 * Packaged builds register (the installed app should receive links). Development launches do not,
 * because each checkout or `electron .` run would otherwise take the links away from the installed
 * app; set ORVLET_REGISTER_PROTOCOL_HANDLER=1 to register a development launch on purpose.
 * Nothing is registered when this launch is already the default handler.
 */
export const DEV_PROTOCOL_HANDLER_OPT_IN_ENV = "ORVLET_REGISTER_PROTOCOL_HANDLER";

export type ProtocolClientRegistrationDecision =
  | { register: true; reason: "packaged" | "development-opt-in" }
  | { register: false; reason: "development" | "already-default" };

export function decideProtocolClientRegistration(input: {
  isPackaged: boolean;
  env: Readonly<Record<string, string | undefined>>;
  isAlreadyDefault: () => boolean;
}): ProtocolClientRegistrationDecision {
  const optIn = input.env[DEV_PROTOCOL_HANDLER_OPT_IN_ENV]?.trim() === "1";
  if (!input.isPackaged && !optIn) {
    return { register: false, reason: "development" };
  }
  if (input.isAlreadyDefault()) {
    return { register: false, reason: "already-default" };
  }
  return { register: true, reason: input.isPackaged ? "packaged" : "development-opt-in" };
}
