// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Client capability hub for the Node SDK (specs/sdk-client-capabilities.md, ledger row 2560).
// A capability is a handler a connected client offers to the rest of the program: showing a
// notification, opening an editor, answering a form. When a request arrives, the hub picks the
// first connected client that registered that capability, in registration order. Nothing is
// broadcast: exactly one client receives the request. With no connected registration the request
// fails immediately with a message that names the capability and how to register it.

export interface CapabilityHubClient {
  /** Shown in errors; defaults to the class name when the client has no name. */
  readonly capabilityClientName?: string;
  /** A client that ended or never finished its handshake is not connected. */
  readonly capabilityConnected: boolean;
}

export type ClientCapabilityHandler = (params: unknown) => unknown | Promise<unknown>;

interface Registration {
  client: CapabilityHubClient;
  capability: string;
  handler: ClientCapabilityHandler;
}

/** The capability request could not be delivered; the message says what to do. */
export class OrvletCapabilityUnavailableError extends Error {
  readonly capability: string;
  readonly registeredClients: readonly string[];

  constructor(capability: string, registeredClients: readonly string[]) {
    const registered =
      registeredClients.length === 0
        ? "No client has registered it."
        : `Registered by ${registeredClients.join(", ")}, but none of those clients is connected.`;
    super(
      `The capability "${capability}" has no connected client. ${registered} ` +
        `Register it with client.registerCapability("${capability}", handler) and keep that client connected before requesting it.`,
    );
    this.name = "OrvletCapabilityUnavailableError";
    this.capability = capability;
    this.registeredClients = [...registeredClients];
  }
}

function clientName(client: CapabilityHubClient, index: number): string {
  return client.capabilityClientName?.trim() || `client ${index + 1}`;
}

/**
 * Registration order is delivery order. A registration stays after its client disconnects (so the
 * error can name it) but is skipped until it is connected again. Handlers are not deduplicated:
 * registering the same capability twice on one client replaces the earlier handler, so a client
 * has one answer per capability.
 */
export class OrvletClientCapabilityHub {
  private registrations: Registration[] = [];

  /** Registers a handler on a client; returns the function that removes it. */
  register(client: CapabilityHubClient, capability: string, handler: ClientCapabilityHandler): () => void {
    const name = capability.trim();
    if (!name) throw new Error("A client capability needs a non-empty name.");
    if (typeof handler !== "function") throw new Error(`The capability "${name}" needs a handler function.`);
    this.registrations = this.registrations.filter((entry) => entry.client !== client || entry.capability !== name);
    const entry: Registration = { client, capability: name, handler };
    this.registrations.push(entry);
    return () => {
      this.registrations = this.registrations.filter((current) => current !== entry);
    };
  }

  /** Every client that ever registered the capability, connected or not, in registration order. */
  registeredClients(capability: string): string[] {
    return this.registrations
      .filter((entry) => entry.capability === capability)
      .map((entry, index) => clientName(entry.client, index));
  }

  /** The first connected registration answers; never falls through to a second client. */
  async request(capability: string, params: unknown): Promise<unknown> {
    const name = capability.trim();
    const match = this.registrations.find((entry) => entry.capability === name && entry.client.capabilityConnected);
    if (!match) throw new OrvletCapabilityUnavailableError(name, this.registeredClients(name));
    return await match.handler(params);
  }

  /** True when a request for this capability would be delivered now. */
  canServe(capability: string): boolean {
    return this.registrations.some((entry) => entry.capability === capability.trim() && entry.client.capabilityConnected);
  }

  clear(): void {
    this.registrations = [];
  }
}
