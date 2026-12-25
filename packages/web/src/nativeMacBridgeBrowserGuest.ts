export const BROWSER_GUEST_BRIDGE_METHODS = ["browserGuestCreate", "browserGuestNavigate", "browserGuestDestroy"] as const;
export type BrowserGuestBridgeMethod = (typeof BROWSER_GUEST_BRIDGE_METHODS)[number];

export const BROWSER_GUEST_PERMISSIONS = ["camera", "microphone", "geolocation", "notifications", "downloads"] as const;
export type BrowserGuestPermissionKind = (typeof BROWSER_GUEST_PERMISSIONS)[number];
export type BrowserGuestDataStoreMode = "ephemeral" | "per-site";

export interface NativeMacServerCapabilities {
  readonly nativeMacHost?: boolean;
  readonly remoteWorkspaces?: boolean;
  readonly embeddedBrowser?: boolean;
  readonly persistentTerminals?: boolean;
}

export interface RawNativeMacGuestBridge {
  invoke(method: string, params: Record<string, unknown>): Promise<unknown>;
  subscribe?: (event: string, handler: (payload: unknown) => void) => () => void;
  supports?: (method: string) => boolean;
  methods?: ReadonlySet<string> | readonly string[];
  capabilities?: { readonly embeddedBrowser?: boolean; readonly browserGuest?: boolean; readonly remoteWorkspaces?: boolean; readonly persistentTerminals?: boolean };
}

export interface NativeMacGuestWindow {
  readonly __orvletMacBridge?: unknown;
  readonly location?: { readonly origin?: string };
}

export interface MacDesktopRuntimeCapabilities {
  readonly supportsEmbeddedBrowser: boolean;
  readonly allowRemoteWorkspace: boolean;
}

export type BrowserGuestUrlFailureReason = "invalid_url" | "blocked_scheme" | "blocked_credentials" | "blocked_origin";
export type BrowserGuestUrlValidationResult =
  | { readonly ok: true; readonly url: string; readonly origin: string }
  | { readonly ok: false; readonly reason: BrowserGuestUrlFailureReason; readonly error: string };

export type BrowserGuestFailureReason =
  | "unsupported" | "disposed" | "stale_owner" | "stale_generation"
  | "unknown_guest" | "invalid_guest_id" | BrowserGuestUrlFailureReason | "bridge_error";

export type BrowserGuestCreateResult =
  | {
      readonly ok: true; readonly guestId: string; readonly url: string; readonly origin: string;
      readonly dataStoreMode: BrowserGuestDataStoreMode; readonly profileId: string;
      readonly ownerWindowId: string; readonly documentGeneration: number;
    }
  | { readonly ok: false; readonly reason: BrowserGuestFailureReason; readonly error?: string };

export type BrowserGuestNavigateResult =
  | { readonly ok: true; readonly guestId: string; readonly url: string; readonly origin: string }
  | { readonly ok: false; readonly reason: BrowserGuestFailureReason; readonly error?: string };

export type BrowserGuestDestroyResult =
  | { readonly ok: true; readonly guestId: string }
  | { readonly ok: false; readonly reason: BrowserGuestFailureReason; readonly error?: string };

export type BrowserGuestPermissionDecision =
  | { readonly granted: true; readonly permission: BrowserGuestPermissionKind; readonly origin: string }
  | { readonly granted: false; readonly permission: string; readonly reason: BrowserGuestFailureReason | "invalid_permission" | "denied_by_default" | "denied_by_policy" };

export interface BrowserGuestPermissionGateInput {
  readonly guestId: string; readonly permission: BrowserGuestPermissionKind; readonly origin: string;
  readonly ownerWindowId: string; readonly documentGeneration: number;
}

export interface NativeMacBrowserGuestControllerOptions {
  readonly ownerWindowId: string;
  readonly documentGeneration: number;
  readonly source?: NativeMacGuestWindow;
  readonly workbenchOrigin?: string;
  readonly getCurrentOwnerWindowId?: () => string;
  readonly getCurrentDocumentGeneration?: () => number;
  readonly permissionGate?: (input: BrowserGuestPermissionGateInput) => boolean | Promise<boolean>;
  readonly createGuestId?: () => string;
}

export interface NativeMacBrowserGuestController {
  readonly ownerWindowId: string;
  readonly documentGeneration: number;
  readonly disposed: boolean;
  isSupported(): boolean;
  create(params: { readonly url: string; readonly dataStoreMode?: BrowserGuestDataStoreMode; readonly ownerWindowId?: string; readonly documentGeneration?: number }): Promise<BrowserGuestCreateResult>;
  navigate(params: { readonly guestId: string; readonly url: string; readonly ownerWindowId?: string; readonly documentGeneration?: number }): Promise<BrowserGuestNavigateResult>;
  destroy(params: { readonly guestId: string; readonly ownerWindowId?: string; readonly documentGeneration?: number }): Promise<BrowserGuestDestroyResult>;
  requestPermission(params: { readonly guestId: string; readonly permission: BrowserGuestPermissionKind | string; readonly origin: string; readonly ownerWindowId?: string; readonly documentGeneration?: number }): Promise<BrowserGuestPermissionDecision>;
  advanceGeneration(nextGeneration?: number): number;
  transferOwner(nextOwnerWindowId: string): void;
  teardown(): Promise<void>;
}

interface TrackedBrowserGuest {
  readonly guestId: string; readonly ownerWindowId: string; readonly documentGeneration: number;
  readonly dataStoreMode: BrowserGuestDataStoreMode; readonly profileId: string;
  currentUrl: string; currentOrigin: string;
}

const MAX_GUEST_URL_BYTES = 8192;
const MAX_ID_LENGTH = 128;
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(BROWSER_GUEST_PERMISSIONS);
const utf8Encoder = new TextEncoder();

const defaultGuestWindow = (): NativeMacGuestWindow | undefined => (typeof window === "undefined" ? undefined : window);
const isSafeIdentifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH && /^[A-Za-z0-9._:-]+$/u.test(value);

function getRawBridge(source: NativeMacGuestWindow | undefined): RawNativeMacGuestBridge | undefined {
  const candidate = source?.__orvletMacBridge as Partial<RawNativeMacGuestBridge> | undefined;
  return typeof candidate?.invoke === "function" ? (candidate as RawNativeMacGuestBridge) : undefined;
}

function hasUsableNativeBridge(source: NativeMacGuestWindow | undefined): RawNativeMacGuestBridge | undefined {
  const bridge = getRawBridge(source);
  return bridge && typeof bridge.subscribe === "function" ? bridge : undefined;
}

function bridgeMethodDeclared(bridge: RawNativeMacGuestBridge, method: string): boolean | undefined {
  if (typeof bridge.supports === "function") return bridge.supports(method) === true;
  if (bridge.methods instanceof Set) return bridge.methods.has(method);
  if (Array.isArray(bridge.methods)) return bridge.methods.includes(method);
  return undefined;
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) return false;
  const rest = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/u);
  return (authorityEnd >= 0 ? rest.slice(0, authorityEnd) : rest).includes("@");
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/u, "$1");
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized === "::1" || normalized === "::" || normalized === "0.0.0.0") {
    return true;
  }
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/u.test(ipv4);
}

/** Verifies an exact http://127.0.0.1:<port> loopback origin with explicit valid port and no credentials. */
export function isExactIpv4LoopbackOrigin(origin: string | undefined): boolean {
  if (typeof origin !== "string" || !origin || origin !== origin.trim()) return false;
  if (/[\x00-\x1f\x7f\\]/u.test(origin) || hasAuthorityAtSign(origin)) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password || !parsed.port || parsed.origin !== origin) {
      return false;
    }
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

/** True only when the native Mac bridge explicitly advertises all three Swift browser-guest primitives. */
export function hasBrowserGuestBridgeCapability(source = defaultGuestWindow()): boolean {
  const bridge = hasUsableNativeBridge(source);
  if (!bridge) return false;
  if (bridge.capabilities?.embeddedBrowser === true || bridge.capabilities?.browserGuest === true) return true;
  return BROWSER_GUEST_BRIDGE_METHODS.every((method) => bridgeMethodDeclared(bridge, method) === true);
}

/** True only when the native Mac shell or authenticated native-Mac host advertises remote-workspace support. */
export function hasRemoteWorkspaceRuntimeCapability(
  source = defaultGuestWindow(),
  serverCapabilities?: NativeMacServerCapabilities,
): boolean {
  const bridge = hasUsableNativeBridge(source);
  if (!bridge || serverCapabilities?.remoteWorkspaces === false) return false;
  if (bridge.capabilities?.remoteWorkspaces === true || bridgeMethodDeclared(bridge, "remoteWorkspaces") === true) return true;
  return serverCapabilities?.nativeMacHost === true && serverCapabilities?.remoteWorkspaces === true;
}

/** Resolves narrow runtime feature flags for Root; plain browser web and non-loopback origins always fail closed. */
export function resolveMacDesktopRuntimeCapabilities(input: {
  readonly isMacDesktop: boolean;
  readonly source?: NativeMacGuestWindow;
  readonly origin?: string;
  readonly serverCapabilities?: NativeMacServerCapabilities;
}): MacDesktopRuntimeCapabilities {
  const source = input.source ?? defaultGuestWindow();
  const origin = "origin" in input ? input.origin : source?.location?.origin;
  if (!input.isMacDesktop || !isExactIpv4LoopbackOrigin(origin)) {
    return { supportsEmbeddedBrowser: false, allowRemoteWorkspace: false };
  }
  return {
    supportsEmbeddedBrowser: hasBrowserGuestBridgeCapability(source),
    allowRemoteWorkspace: hasRemoteWorkspaceRuntimeCapability(source, input.serverCapabilities),
  };
}

/** Enforces http:/https: allowlist, blocks embedded credentials, and blocks the workbench loopback Host origin. */
export function validateBrowserGuestUrl(rawUrl: string, workbenchOrigin?: string): BrowserGuestUrlValidationResult {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl !== rawUrl.trim() || utf8Encoder.encode(rawUrl).byteLength > MAX_GUEST_URL_BYTES || /[\x00-\x1f\x7f\\]/u.test(rawUrl)) {
    return { ok: false, reason: "invalid_url", error: "Browser guest URL is invalid." };
  }
  if (hasAuthorityAtSign(rawUrl)) {
    return { ok: false, reason: "blocked_credentials", error: "Browser guest URLs must not contain embedded credentials." };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url", error: "Browser guest URL could not be parsed." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "blocked_scheme", error: `Browser guest scheme "${parsed.protocol}" is not allowed.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "blocked_credentials", error: "Browser guest URLs must not contain embedded credentials." };
  }
  if (!parsed.hostname) return { ok: false, reason: "invalid_url", error: "Browser guest URL must include a host." };

  let parsedWorkbench: URL | null = null;
  if (typeof workbenchOrigin === "string" && workbenchOrigin.trim()) {
    try { parsedWorkbench = new URL(workbenchOrigin.trim()); } catch { parsedWorkbench = null; }
  }
  const portOf = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");
  if (parsedWorkbench) {
    if (
      parsed.origin.toLowerCase() === parsedWorkbench.origin.toLowerCase() ||
      (isLoopbackHost(parsed.hostname) && isLoopbackHost(parsedWorkbench.hostname) && portOf(parsed) === portOf(parsedWorkbench))
    ) {
      return { ok: false, reason: "blocked_origin", error: "Browser guests cannot navigate to the workbench loopback Host origin." };
    }
  } else if (isLoopbackHost(parsed.hostname)) {
    return { ok: false, reason: "blocked_origin", error: "Browser guests block loopback origins when the workbench Host origin is unknown." };
  }
  return { ok: true, url: parsed.toString(), origin: parsed.origin };
}

function buildIsolatedProfileId(mode: BrowserGuestDataStoreMode, guestId: string, origin: string): string {
  if (mode === "ephemeral") return `ephemeral:${guestId}`;
  const slug = origin.toLowerCase().replace(/^https?:\/\//u, (s) => (s === "https://" ? "https_" : "http_")).replace(/[^a-z0-9._-]/gu, "_");
  return `site:${slug}`;
}

const isUnsupportedError = (error: unknown): boolean =>
  /unknown native method|unsupported|not supported|not implemented/iu.test(error instanceof Error ? error.message : String(error));

const defaultGuestIdFactory = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? `guest-${crypto.randomUUID()}`
    : `guest-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

async function invokeGuestPrimitive(
  bridge: RawNativeMacGuestBridge,
  method: BrowserGuestBridgeMethod,
  params: Record<string, unknown>,
  fallbackError: string,
): Promise<{ readonly ok: true; readonly reply: unknown } | { readonly ok: false; readonly reason: "unsupported" | "bridge_error"; readonly error?: string }> {
  try {
    const reply = await bridge.invoke(method, params);
    if (typeof reply === "object" && reply !== null) {
      const r = reply as { ok?: unknown; success?: unknown; reason?: unknown; error?: unknown };
      if (r.ok === false || r.success === false) {
        return r.reason === "unsupported"
          ? { ok: false, reason: "unsupported" }
          : { ok: false, reason: "bridge_error", error: typeof r.error === "string" ? r.error : fallbackError };
      }
    }
    return { ok: true, reply };
  } catch (error: unknown) {
    return isUnsupportedError(error)
      ? { ok: false, reason: "unsupported" }
      : { ok: false, reason: "bridge_error", error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Self-contained controller for unprivileged embedded browser guests in OrvletMac.
 * Enforces URL allowlisting, ephemeral/per-site data-store isolation with zero workbench bridge
 * access, owner-window & document-generation fencing, default-deny permissions, and fail-closed
 * `{ ok: false, reason: "unsupported" }` fallback when Swift guest primitives are absent.
 */
export function createNativeMacBrowserGuestController(
  options: NativeMacBrowserGuestControllerOptions,
): NativeMacBrowserGuestController {
  if (!isSafeIdentifier(options.ownerWindowId)) throw new Error("ownerWindowId must be a non-empty safe identifier.");
  if (!Number.isInteger(options.documentGeneration) || options.documentGeneration < 1) {
    throw new Error("documentGeneration must be a positive integer.");
  }

  const source = options.source ?? defaultGuestWindow();
  const workbenchOrigin = options.workbenchOrigin ?? source?.location?.origin;
  const createGuestId = options.createGuestId ?? defaultGuestIdFactory;
  const guests = new Map<string, TrackedBrowserGuest>();

  let currentOwnerWindowId = options.ownerWindowId;
  let currentDocumentGeneration = options.documentGeneration;
  let disposed = false;

  const checkFence = (
    requestedOwner?: string,
    requestedGeneration?: number,
    guest?: TrackedBrowserGuest,
  ): "disposed" | "stale_owner" | "stale_generation" | null => {
    if (disposed) return "disposed";
    const liveOwner = options.getCurrentOwnerWindowId?.() ?? currentOwnerWindowId;
    if (liveOwner !== currentOwnerWindowId || (requestedOwner !== undefined && requestedOwner !== currentOwnerWindowId) || (guest && guest.ownerWindowId !== currentOwnerWindowId)) {
      return "stale_owner";
    }
    const liveGen = options.getCurrentDocumentGeneration?.() ?? currentDocumentGeneration;
    if (liveGen !== currentDocumentGeneration || (requestedGeneration !== undefined && requestedGeneration !== currentDocumentGeneration) || (guest && guest.documentGeneration !== currentDocumentGeneration)) {
      return "stale_generation";
    }
    return null;
  };

  const resolveFencedGuest = (
    guestId: string,
    ownerWindowId?: string,
    documentGeneration?: number,
  ): { readonly ok: true; readonly guest: TrackedBrowserGuest } | { readonly ok: false; readonly reason: BrowserGuestFailureReason; readonly error?: string } => {
    if (!isSafeIdentifier(guestId)) return { ok: false, reason: "invalid_guest_id", error: "Browser guest id is invalid." };
    const guest = guests.get(guestId);
    const fence = checkFence(ownerWindowId, documentGeneration, guest);
    if (fence) return { ok: false, reason: fence };
    return guest ? { ok: true, guest } : { ok: false, reason: "unknown_guest" };
  };

  const resolveBridge = (method: BrowserGuestBridgeMethod): RawNativeMacGuestBridge | null => {
    const bridge = getRawBridge(source);
    return bridge && bridgeMethodDeclared(bridge, method) !== false ? bridge : null;
  };

  const bestEffortDestroy = async (bridge: RawNativeMacGuestBridge | null, guestId: string, ownerWindowId: string, documentGeneration: number): Promise<void> => {
    if (!bridge || bridgeMethodDeclared(bridge, "browserGuestDestroy") === false) return;
    await bridge.invoke("browserGuestDestroy", { guestId, ownerWindowId, documentGeneration }).catch(() => undefined);
  };

  return {
    get ownerWindowId() { return currentOwnerWindowId; },
    get documentGeneration() { return currentDocumentGeneration; },
    get disposed() { return disposed; },
    isSupported: () => !disposed && hasBrowserGuestBridgeCapability(source),
    async create(params): Promise<BrowserGuestCreateResult> {
      const fence = checkFence(params.ownerWindowId, params.documentGeneration);
      if (fence) return { ok: false, reason: fence };
      const validated = validateBrowserGuestUrl(params.url, workbenchOrigin);
      if (!validated.ok) return validated;
      const bridge = resolveBridge("browserGuestCreate");
      if (!bridge) return { ok: false, reason: "unsupported" };

      const dataStoreMode: BrowserGuestDataStoreMode = params.dataStoreMode === "per-site" ? "per-site" : "ephemeral";
      const requestedGuestId = createGuestId();
      if (!isSafeIdentifier(requestedGuestId)) return { ok: false, reason: "invalid_guest_id", error: "Generated guestId is invalid." };
      const profileId = buildIsolatedProfileId(dataStoreMode, requestedGuestId, validated.origin);
      const boundOwner = currentOwnerWindowId;
      const boundGeneration = currentDocumentGeneration;

      const outcome = await invokeGuestPrimitive(
        bridge,
        "browserGuestCreate",
        {
          guestId: requestedGuestId, url: validated.url, ownerWindowId: boundOwner, documentGeneration: boundGeneration,
          dataStoreMode, profileId, workbenchBridgeAccess: false, shareWorkbenchCookies: false, defaultPermissionPolicy: "deny",
        },
        "Browser guest creation failed.",
      );
      if (!outcome.ok) return outcome;

      const replyGuestId = typeof outcome.reply === "object" && outcome.reply !== null ? (outcome.reply as { guestId?: unknown }).guestId : undefined;
      const guestId = isSafeIdentifier(replyGuestId) ? replyGuestId : requestedGuestId;
      const postFence = checkFence(boundOwner, boundGeneration);
      if (postFence) {
        await bestEffortDestroy(bridge, guestId, boundOwner, boundGeneration);
        return { ok: false, reason: postFence };
      }
      guests.set(guestId, { guestId, ownerWindowId: boundOwner, documentGeneration: boundGeneration, dataStoreMode, profileId, currentUrl: validated.url, currentOrigin: validated.origin });
      return { ok: true, guestId, url: validated.url, origin: validated.origin, dataStoreMode, profileId, ownerWindowId: boundOwner, documentGeneration: boundGeneration };
    },
    async navigate(params): Promise<BrowserGuestNavigateResult> {
      const lookup = resolveFencedGuest(params.guestId, params.ownerWindowId, params.documentGeneration);
      if (!lookup.ok) return lookup;
      const validated = validateBrowserGuestUrl(params.url, workbenchOrigin);
      if (!validated.ok) return validated;
      const bridge = resolveBridge("browserGuestNavigate");
      if (!bridge) return { ok: false, reason: "unsupported" };

      const { guest } = lookup;
      const outcome = await invokeGuestPrimitive(
        bridge,
        "browserGuestNavigate",
        { guestId: guest.guestId, url: validated.url, ownerWindowId: guest.ownerWindowId, documentGeneration: guest.documentGeneration },
        "Browser guest navigation failed.",
      );
      if (!outcome.ok) return outcome;
      const postFence = checkFence(guest.ownerWindowId, guest.documentGeneration, guest);
      if (postFence) return { ok: false, reason: postFence };
      guest.currentUrl = validated.url;
      guest.currentOrigin = validated.origin;
      return { ok: true, guestId: guest.guestId, url: validated.url, origin: validated.origin };
    },
    async destroy(params): Promise<BrowserGuestDestroyResult> {
      const lookup = resolveFencedGuest(params.guestId, params.ownerWindowId, params.documentGeneration);
      if (!lookup.ok) return lookup;
      const bridge = resolveBridge("browserGuestDestroy");
      if (!bridge) return { ok: false, reason: "unsupported" };

      const { guest } = lookup;
      guests.delete(guest.guestId);
      const outcome = await invokeGuestPrimitive(
        bridge,
        "browserGuestDestroy",
        { guestId: guest.guestId, ownerWindowId: guest.ownerWindowId, documentGeneration: guest.documentGeneration },
        "Browser guest destroy failed.",
      );
      return outcome.ok ? { ok: true, guestId: guest.guestId } : outcome;
    },
    async requestPermission(params): Promise<BrowserGuestPermissionDecision> {
      if (!ALLOWED_PERMISSIONS.has(params.permission)) return { granted: false, permission: String(params.permission), reason: "invalid_permission" };
      const permission = params.permission as BrowserGuestPermissionKind;
      const lookup = resolveFencedGuest(params.guestId, params.ownerWindowId, params.documentGeneration);
      if (!lookup.ok) return { granted: false, permission, reason: lookup.reason };
      const validatedOrigin = validateBrowserGuestUrl(params.origin, workbenchOrigin);
      if (!validatedOrigin.ok) return { granted: false, permission, reason: validatedOrigin.reason };
      if (!options.permissionGate) return { granted: false, permission, reason: "denied_by_default" };

      const { guest } = lookup;
      let approved = false;
      try {
        approved = (await options.permissionGate({ guestId: guest.guestId, permission, origin: validatedOrigin.origin, ownerWindowId: guest.ownerWindowId, documentGeneration: guest.documentGeneration })) === true;
      } catch {
        return { granted: false, permission, reason: "denied_by_policy" };
      }
      const postFence = checkFence(guest.ownerWindowId, guest.documentGeneration, guest);
      if (postFence) return { granted: false, permission, reason: postFence };
      return approved ? { granted: true, permission, origin: validatedOrigin.origin } : { granted: false, permission, reason: "denied_by_policy" };
    },
    advanceGeneration(nextGeneration?: number): number {
      const target = nextGeneration ?? currentDocumentGeneration + 1;
      if (!Number.isInteger(target) || target <= currentDocumentGeneration) {
        throw new Error("nextGeneration must be an integer greater than the current generation.");
      }
      currentDocumentGeneration = target;
      return currentDocumentGeneration;
    },
    transferOwner(nextOwnerWindowId: string): void {
      if (!isSafeIdentifier(nextOwnerWindowId)) throw new Error("nextOwnerWindowId must be a non-empty safe identifier.");
      currentOwnerWindowId = nextOwnerWindowId;
    },
    async teardown(): Promise<void> {
      if (disposed) return;
      disposed = true;
      currentDocumentGeneration += 1;
      const activeGuests = [...guests.values()];
      guests.clear();
      const bridge = getRawBridge(source) ?? null;
      await Promise.all(activeGuests.map((g) => bestEffortDestroy(bridge, g.guestId, g.ownerWindowId, g.documentGeneration)));
    },
  };
}
