/**
 * ServiceDescriptor — Identifies a service by channel name and its phantom connection type.
 *
 * Using TypeScript's feature of allowing an interface and a const with the same name (types and values in different namespaces),
 * so callers can use the same name to refer to both the service type and the descriptor at runtime.
 */

export interface ServiceDescriptor<T> {
  readonly channelName: string;
  /** Phantom type — used only for type inference; does not exist at runtime */
  readonly _brand?: T;
}

export function createServiceDescriptor<T>(channelName: string): ServiceDescriptor<T> {
  return { channelName };
}
