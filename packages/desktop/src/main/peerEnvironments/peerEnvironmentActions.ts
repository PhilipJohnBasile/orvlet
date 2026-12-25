// Pure helpers of the saved-environment actions (row 3064): route add/move/remove, pairing request,
// watch-target gating and link revocation. Split from peerEnvironmentService.ts so the service stays under the file-size limit.
import {
  addRoute,
  linkState,
  moveRoute,
  parseEnvironmentAddress,
  removeRoute,
  type EnvironmentRoute,
  type LinkAccessMode,
  type PeerEnvironmentsAction,
} from "@orvlet/shared/peer-environments";
import type { EncryptionPort, StoredEnvironment } from "./peerEnvironmentStore.js";
import type { LiveEnvironment } from "./peerEnvironmentView.js";
import { normalizeFingerprint, type PinnedRequestInput, type PinnedResponse, type pinnedJsonRequest } from "./peerRoutes.js";

export interface Live extends LiveEnvironment {
  token: string;
}

/** True while at least one paired peer environment (or enabled active peer link) needs route watching. */
export function hasActiveWatchTargets(
  environments: Iterable<Live>,
  linksEnabled: boolean,
  now: number,
): boolean {
  for (const live of environments) {
    if (!live.stored.link) return true;
    if (linksEnabled && linkState(live.stored.link, now) === "active") return true;
  }
  return false;
}

/** Validates and pairs with another Orvlet host over a pinned HTTPS request. */
export async function pairWithHost(
  action: Extract<PeerEnvironmentsAction, { type: "add" }>,
  options: {
    savedCount: number;
    linksEnabled: boolean;
    machineName: string;
    request: (input: PinnedRequestInput) => Promise<PinnedResponse>;
  },
): Promise<{ host: string; port: number; fingerprint: string; token: string; linkAccess?: LinkAccessMode; linkExpiresAt?: number; linkMaxExpiresAt?: number }> {
  const address = parseEnvironmentAddress(action.address);
  if ("error" in address) throw new Error(address.error);
  const fingerprint = normalizeFingerprint(action.fingerprint ?? address.fingerprint ?? "");
  if (!/^[0-9a-f]{64}$/u.test(fingerprint)) {
    throw new Error("Paste the link the other Mac shows (it carries the certificate fingerprint), or enter the fingerprint.");
  }
  if (options.savedCount >= 32) throw new Error("At most 32 environments can be saved.");
  if (action.linkAccess && !options.linksEnabled) {
    throw new Error("Environment links are off on this machine. Turn them on in Settings → Experimental first.");
  }
  const paired = await options.request({
    host: address.host,
    port: address.port,
    fingerprint,
    timeoutMs: 8000,
    method: "POST",
    path: "/api/v1/pair",
    body: {
      code: action.code,
      deviceName: `Orvlet on ${options.machineName}`.slice(0, 40),
      ...(action.linkAccess ? { link: { access: action.linkAccess, machine: options.machineName } } : {}),
    },
  });
  if (!paired.ok) throw new Error(paired.error);
  const body = paired.body as { token?: unknown; error?: unknown; link?: { access?: unknown; expiresAt?: unknown; maxExpiresAt?: unknown }; session?: { expiresAt?: unknown; maxExpiresAt?: unknown } } | null;
  if (paired.status !== 200 || typeof body?.token !== "string") {
    throw new Error(typeof body?.error === "string" ? body.error : "The other Mac did not accept the pairing code.");
  }
  const grantedAccess = action.linkAccess ? ((body.link?.access as LinkAccessMode | undefined) ?? action.linkAccess) : undefined;
  const linkExpiresAt =
    typeof body.link?.expiresAt === "number"
      ? body.link.expiresAt
      : typeof body.session?.expiresAt === "number"
        ? body.session.expiresAt
        : undefined;
  const linkMaxExpiresAt =
    typeof body.link?.maxExpiresAt === "number"
      ? body.link.maxExpiresAt
      : typeof body.session?.maxExpiresAt === "number"
        ? body.session.maxExpiresAt
        : undefined;
  return {
    host: address.host,
    port: address.port,
    fingerprint,
    token: body.token,
    ...(grantedAccess ? { linkAccess: grantedAccess } : {}),
    ...(linkExpiresAt !== undefined ? { linkExpiresAt } : {}),
    ...(linkMaxExpiresAt !== undefined ? { linkMaxExpiresAt } : {}),
  };
}

/** The saved routes after one add, move or remove action, or why it cannot be done. */
export function routeChange(
  routes: ReturnType<Live["manager"]["getRoutes"]>,
  action: Extract<PeerEnvironmentsAction, { type: "addRoute" | "moveRoute" | "removeRoute" }>,
  newId: () => string,
) {
  if (action.type === "moveRoute") return moveRoute(routes, action.routeId, action.direction);
  if (action.type === "removeRoute") return removeRoute(routes, action.routeId);
  const address = parseEnvironmentAddress(action.address);
  if ("error" in address) throw new Error(address.error);
  return addRoute(routes, { id: newId(), kind: action.kind, host: address.host, port: address.port, source: "manual" });
}

/** Revokes a link: tells the other machine (best effort) and stops using it here. Throws when there is no live link. */
export async function revokeLinkOn(
  live: Live,
  request: typeof pinnedJsonRequest,
  now: number,
): Promise<void> {
  const link = live.stored.link;
  if (!link || link.revokedAt !== undefined) throw new Error("This environment is not linked.");
  // Either way this machine stops using the link now.
  const active = live.manager.getActive();
  const route = active ? live.manager.getRoutes().find((candidate) => candidate.id === active.routeId) : undefined;
  if (route) {
    await request({ host: route.host, port: route.port, fingerprint: live.stored.fingerprint, timeoutMs: 5000, method: "POST", path: "/api/v1/signout", token: live.token, body: {} });
  }
  live.stored = { ...live.stored, link: { ...link, revokedAt: now } };
}

/** Syncs manager routes onto `live.stored` and marks a link revoked if every route reports unpaired. */
export function syncAfterManagerChange(live: Live, now: number): boolean {
  live.stored = { ...live.stored, routes: live.manager.getRoutes() };
  const link = live.stored.link;
  if (
    link &&
    link.revokedAt === undefined &&
    !live.manager.getActive() &&
    live.stored.routes.every((route) => route.lastError?.startsWith("This device is not paired"))
  ) {
    live.stored = { ...live.stored, link: { ...link, revokedAt: now } };
    live.error = "The other machine revoked this link.";
    return true;
  }
  return false;
}

/** Applies a completed pairing to an existing environment (replacing token/grant) or creates a new stored record. */
export async function buildPairedEnvironmentUpdate(
  action: Extract<PeerEnvironmentsAction, { type: "add" }>,
  paired: Awaited<ReturnType<typeof pairWithHost>>,
  options: { existing?: Live; encryption: EncryptionPort; newId: () => string; now: number },
): Promise<{ kind: "updated"; live: Live } | { kind: "created"; stored: StoredEnvironment }> {
  const sealedToken = await options.encryption.encrypt(paired.token);
  const linkField = paired.linkAccess
    ? {
        link: {
          access: paired.linkAccess,
          createdAt: options.now,
          ...(paired.linkExpiresAt !== undefined ? { expiresAt: paired.linkExpiresAt } : {}),
          ...(paired.linkMaxExpiresAt !== undefined ? { maxExpiresAt: paired.linkMaxExpiresAt } : {}),
        },
      }
    : {};
  if (options.existing) {
    options.existing.token = paired.token;
    const routes = options.existing.manager.getRoutes();
    const added = addRoute(routes, { id: options.newId(), kind: action.kind ?? "lan", host: paired.host, port: paired.port, source: "manual" });
    const nextRoutes = added.ok ? added.routes : routes;
    options.existing.manager.setRoutes(nextRoutes);
    options.existing.stored = { ...options.existing.stored, routes: nextRoutes, sealedToken, ...linkField };
    return { kind: "updated", live: options.existing };
  }
  const route: EnvironmentRoute = { id: options.newId(), kind: action.kind ?? "lan", host: paired.host, port: paired.port, source: "manual" };
  return {
    kind: "created",
    stored: {
      id: options.newId(),
      name: action.name ?? `${paired.host}`,
      fingerprint: paired.fingerprint,
      pairedAt: options.now,
      routes: [route],
      sealedToken,
      placement: "normal",
      sourceControl: "off",
      ...linkField,
    },
  };
}
