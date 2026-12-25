import type {
  Logger,
  ModelRequestAdmission,
  ModelRequestAdmissionTicket,
  ModelStatusSink,
} from "@orvlet/contracts";

type CredentialRedactor = (value: string) => string;

/** Keep raw failures inside the runner; observers receive independent diagnostic copies. */
export function createModelCredentialOutputBoundary(initialRedactor?: CredentialRedactor) {
  const redactors = new Set<CredentialRedactor>();
  if (initialRedactor) redactors.add(initialRedactor);
  const sinks = new WeakMap<ModelStatusSink, ModelStatusSink>();

  const sanitize = <T>(value: T): T => {
    if (redactors.size === 0) return value;
    return copyDiagnosticValue(value, (text) => {
      for (const redact of redactors) text = redact(text);
      return text;
    });
  };

  const wrapLogger = (logger: Logger | undefined): Logger | undefined => logger && ({
    debug: (message, context) => logger.debug(sanitize(message), sanitize(context)),
    info: (message, context) => logger.info(sanitize(message), sanitize(context)),
    warn: (message, context) => logger.warn(sanitize(message), sanitize(context)),
    error: (message, error, context) =>
      logger.error(sanitize(message), sanitize(error), sanitize(context)),
    child: (context) => wrapLogger(logger.child(sanitize(context)))!,
  });

  const wrapSink = (sink: ModelStatusSink | undefined): ModelStatusSink | undefined => {
    if (!sink) return undefined;
    const existing = sinks.get(sink);
    if (existing) return existing;
    const wrapped: ModelStatusSink = {
      publish: (event) => sink.publish(sanitize(event)),
      ...(sink.publishFailure ? {
        publishFailure: (event, error) => sink.publishFailure!(sanitize(event), sanitize(error)),
      } satisfies Pick<ModelStatusSink, "publishFailure"> : {}),
    };
    sinks.set(sink, wrapped);
    return wrapped;
  };

  const wrapTicket = (ticket: ModelRequestAdmissionTicket): ModelRequestAdmissionTicket => ({
    ...wrapSink(ticket)!,
    release: () => ticket.release(),
  });
  const wrapAdmission = (admission: ModelRequestAdmission | undefined): ModelRequestAdmission | undefined =>
    admission && ({
      ...(admission.tryAcquire ? {
        tryAcquire: (input) => {
          const ticket = admission.tryAcquire!(input);
          return ticket && wrapTicket(ticket);
        },
      } satisfies Pick<ModelRequestAdmission, "tryAcquire"> : {}),
      acquire: async (input) => wrapTicket(await admission.acquire(input)),
    });

  return {
    sanitize,
    remember(redact: CredentialRedactor | undefined): void {
      if (redact) redactors.add(redact);
    },
    wrapInput<T extends {
      logger?: Logger;
      statusSink?: ModelStatusSink;
      request: { statusSink?: ModelStatusSink; modelRequestAdmission?: ModelRequestAdmission };
    }>(input: T): T {
      return {
        ...input,
        logger: wrapLogger(input.logger),
        statusSink: wrapSink(input.statusSink),
        request: {
          ...input.request,
          statusSink: wrapSink(input.request.statusSink),
          modelRequestAdmission: wrapAdmission(input.request.modelRequestAdmission),
        },
      };
    },
  };
}

function copyDiagnosticValue<T>(value: T, redact: CredentialRedactor): T {
  const copies = new WeakMap<object, unknown>();
  const copy = (entry: unknown): unknown => {
    if (typeof entry === "string") return redact(entry);
    if (entry === null || typeof entry !== "object") return entry;
    if (copies.has(entry)) return copies.get(entry);
    if (entry instanceof Date) return new Date(entry.getTime());
    if (entry instanceof URL) return redact(entry.href);
    if (entry instanceof Headers || (typeof (entry as Headers).append === "function" && typeof (entry as Headers).get === "function" && typeof (entry as Headers).forEach === "function")) return copy(Object.fromEntries((entry as Headers).entries()));
    if (entry instanceof Map) return copy([...entry.entries()]);
    if (entry instanceof Set) return copy([...entry]);

    // Error prototypes retain typed failure checks; own properties include non-enumerable
    // message/stack/cause and SDK identity symbols. Never mutate the internal error.
    const result: object = entry instanceof Error
      ? copyErrorShell(entry, redact)
      : Array.isArray(entry) ? [] : {};
    copies.set(entry, result);
    for (const key of Reflect.ownKeys(entry)) {
      if (Array.isArray(entry) && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(entry, key)!;
      let property: unknown;
      try {
        property = "value" in descriptor ? descriptor.value : Reflect.get(entry, key);
      } catch {
        property = "[unavailable]";
      }
      Object.defineProperty(result, typeof key === "string" ? redact(key) : key, {
        configurable: true,
        enumerable: descriptor.enumerable,
        value: copy(property),
        writable: true,
      });
    }
    return result;
  };
  return copy(value) as T;
}

/**
 * DOMException keeps `name` and `message` in internal slots behind prototype getters, so an
 * ordinary Error with DOMException's prototype throws when either is read (an aborted or timed-out
 * request carries one). Copy it as a real DOMException instead.
 */
function copyErrorShell(entry: Error, redact: CredentialRedactor): Error {
  if (typeof DOMException !== "undefined" && entry instanceof DOMException) {
    return new DOMException(redact(entry.message), entry.name);
  }
  return Object.setPrototypeOf(new Error(), Object.getPrototypeOf(entry)) as Error;
}
