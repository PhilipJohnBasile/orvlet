/**
 * Credential broker of the command sandbox's network proxy (specs/credential-broker.md): a
 * sandboxed command calls a broker URL on the loopback proxy, and the proxy forwards the request
 * to the configured service with the secret added. The command only ever sees the broker URL.
 * Pure: safe in every environment.
 */
import { z } from "zod";

/** Credential store key of a broker's secret: `broker:<name>`. */
export const CREDENTIAL_BROKER_CREDENTIAL_PREFIX = "broker:";
/** Path prefix of broker requests on the proxy: `/__orvlet_broker/<name>/<path>`. */
export const CREDENTIAL_BROKER_PATH_PREFIX = "/__orvlet_broker/";
/** The plain CLI's fallback source of a secret (the agent's own environment, never the command's). */
export const CREDENTIAL_BROKER_SECRET_ENV_PREFIX = "ORVLET_BROKER_SECRET_";

export const credentialBrokerRuleSchema = z
  .object({
    /** Lower-case letters, digits, `-` and `_`; names the environment variable and the secret. */
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/u),
    /** Base URL of the service: http(s), host and optional port and path; no user name, query or fragment. */
    url: z
      .string()
      .max(2048)
      .refine((value) => {
        try {
          const url = new URL(value);
          return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !url.search && !url.hash;
        } catch {
          return false;
        }
      }, "must be an http(s) URL without credentials, query or fragment"),
    /** Header the secret goes into. */
    header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/u).default("Authorization"),
    /** Header value; `{secret}` is replaced by the secret. */
    format: z.string().max(200).refine((value) => value.includes("{secret}"), "must contain {secret}").default("Bearer {secret}"),
  })
  .strict();
export type CredentialBrokerRule = z.infer<typeof credentialBrokerRuleSchema>;

/** The environment variable a command reads its broker URL from: `ORVLET_BROKER_<NAME>_URL`. */
export function credentialBrokerEnvName(name: string): string {
  return `ORVLET_BROKER_${name.toUpperCase().replace(/-/gu, "_")}_URL`;
}

// `interaction/requestBrokerCredential` (agent → its own Host, over the private stdio pipe).
export const brokerCredentialRequestParamsSchema = z
  .object({ requestId: z.string().min(1).max(200), name: credentialBrokerRuleSchema.shape.name })
  .strict();
export const brokerCredentialResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), secret: z.string().min(1).max(16_384) }).strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type BrokerCredentialResponse = z.infer<typeof brokerCredentialResponseSchema>;
