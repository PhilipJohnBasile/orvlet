/**
 * Layer 5: ProxyChannel — automatic service proxy (magic)
 *
 * This is a highly efficient key abstraction used by VS Code developers.
 *
 * Without ProxyChannel, you need to write an IServerChannel for each service:
 *   class FileServiceChannel implements IServerChannel {
 *     call(ctx, command, arg) {
 *       switch (command) {
 *         case 'readFile': return this.service.readFile(arg[0]);
 *         case 'writeFile': return this.service.writeFile(arg[0], arg[1]);
 *         // ... each method must be handled manually
 *       }
 *     }
 *   }
 *
 * With ProxyChannel, one line does it:
 *   const channel = ProxyChannel.fromService(fileService);
 *   // automatically exposes all method calls and listens to all on* events
 *
 * The client is the same:
 *   const fileService = ProxyChannel.toService<IFileService>(channel);
 *   await fileService.readFile(uri);  // just like calling a local method!
 *
 * How it works:
 * - fromService: any service property/method → call, on* event → listen
 * - toService: uses ES6 Proxy to intercept property access and automatically dispatch to call/listen
 */

import { Event, Emitter, IDisposable, DisposableStore } from "./foundation.js";
import { IChannel, IServerChannel } from "./channels.js";

// ============================================================================
// ProxyChannel
// ============================================================================

export namespace ProxyChannel {
  /**
   * Service: automatically wraps a service object into an IServerChannel
   *
   * Conventions:
   * - names starting with on + an uppercase letter are treated as events (e.g. onDidChange)
   * - names starting with onDynamic + an uppercase letter are treated as dynamic events (methods that return an event when called)
   * - all other methods are treated as RPC methods
   */
  export function fromService<TContext>(
    service: unknown,
    _disposables?: DisposableStore,
  ): IServerChannel<TContext> {
    const handler = service as { [key: string]: unknown };

    // Pre-cache all events and buffers
    const eventMap = new Map<string, Event<unknown>>();
    for (const key in handler) {
      if (isEvent(key) && !isDynamicEvent(key) && typeof handler[key] === "function") {
        // Buffer events so they are not lost even without a subscription
        eventMap.set(key, bufferEvent(handler[key] as Event<unknown>));
      }
    }

    return {
      listen<T>(_ctx: TContext, event: string, arg?: any): Event<T> {
        // Check first, Cache
        const cached = eventMap.get(event);
        if (cached) {
          return cached as Event<T>;
        }

        const target = handler[event];
        if (typeof target === "function") {
          // Dynamic events: onDynamicXxx(arg) returns an Event
          if (isDynamicEvent(event)) {
            return target.call(handler, arg);
          }
          // Events are lazily collected (the proxied service may not expose them via for-in)
          if (isEvent(event)) {
            eventMap.set(event, bufferEvent(handler[event] as Event<unknown>));
            return eventMap.get(event) as Event<T>;
          }
        }

        throw new Error(`Event not found: ${event}`);
      },

      call<T>(_ctx: TContext, command: string, args?: any[]): Promise<T> {
        const target = handler[command];
        if (typeof target === "function") {
          let result = target.apply(handler, args || []);
          if (!(result instanceof Promise)) {
            result = Promise.resolve(result);
          }
          return result;
        }
        throw new Error(`Method not found: ${command}`);
      },
    };
  }

  /**
   * client: Put one on IChannel Packed in a safe type service Objects
   *
   * Use of ES6 Proxy Block all properties access:
   * - Visit to on* → channel.listen(propKey)
   * - Access to others → Returning a function, when calling to channel.call(propKey, args)
   */
  export function toService<T extends object>(
    channel: IChannel,
    options?: { context?: unknown },
  ): T {
    return new Proxy({} as T, {
      get(target: T, propKey: PropertyKey, receiver: object) {
        // React The development mode, log tools, and the browser will detect objects when running Symbol / then and the integrated properties.
        // All the unknown properties were forced RPC Members to Read, Read Symbol.toStringTag I will make a mistake,
        // to read then It will be normal service The wrong judgment thenable, Causes the distance workspace It exploded when rendering after selecting the directory.
        // During this type of operation, the detection properties should return to the normal object vocabulary rather than go RPC.
        if (typeof propKey === "symbol") {
          return Reflect.get(target as object, propKey, receiver);
        }

        if (typeof propKey === "string") {
          if (propKey === "then") {
            return undefined;
          }

          // Dynamic events
          if (isDynamicEvent(propKey)) {
            return (arg: unknown) => channel.listen(propKey, arg);
          }

          // Ordinary Events
          if (isEvent(propKey)) {
            return channel.listen(propKey);
          }

          // Method of calling
          return async (...args: unknown[]) => {
            // Option: Injection context As the first parameter
            const methodArgs = options?.context !== undefined ? [options.context, ...args] : args;
            return channel.call(propKey, methodArgs);
          };
        }

        return Reflect.get(target as object, propKey, receiver);
      },
    });
  }
}

// ============================================================================
// Assistant functions
// ============================================================================

/** matched onXxx The event name agreed */
function isEvent(name: string): boolean {
  return (
    name.length >= 3 &&
    name[0] === "o" &&
    name[1] === "n" &&
    name.charCodeAt(2) >= 65 && // A
    name.charCodeAt(2) <= 90
  ); // Z
}

/** matched onDynamicXxx Dynamic Event Name Agreement */
function isDynamicEvent(name: string): boolean {
  return (
    name.length >= 10 &&
    name.startsWith("onDynamic") &&
    name.charCodeAt(9) >= 65 &&
    name.charCodeAt(9) <= 90
  );
}

/**
 * Incidents: Make sure the events that triggered before the subscription do not lose.
 * Queue events while there are no subscribers; once a subscriber appears, flush.
 */
function bufferEvent<T>(event: Event<T>): Event<T> {
  let buffer: T[] = [];
  let flushing = false;
  let listener: IDisposable | undefined;

  const emitter = new Emitter<T>({
    onWillAddFirstListener: () => {
      listener = event((e) => {
        if (flushing) {
          emitter.fire(e);
        } else {
          buffer.push(e);
        }
      });
    },
    onDidRemoveLastListener: () => {
      listener?.dispose();
      listener = undefined;
      buffer = [];
    },
  });

  // Once there is a subscriber, first flush The Dump Area
  const originalEvent = emitter.event;
  return (listener_fn) => {
    const disposable = originalEvent(listener_fn);
    if (!flushing) {
      flushing = true;
      for (const item of buffer) {
        emitter.fire(item);
      }
      buffer = [];
    }
    return disposable;
  };
}
