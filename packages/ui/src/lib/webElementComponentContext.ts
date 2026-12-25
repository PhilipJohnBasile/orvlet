export type WebElementComponentSource =
  | { status: "available"; path: string; line: number; column?: number }
  | { status: "unavailable" };

export type WebElementComponentContext =
  | { version: 1; status: "unavailable" }
  | {
      version: 1;
      status: "available";
      name: string;
      props: Record<string, string | number | boolean | null>;
      redactedProps: string[];
      source: WebElementComponentSource;
    };

/** Self-contained: also serialized into the guest picker, with no private framework API or IO. */
export function readWebElementComponentContext(raw: unknown): WebElementComponentContext {
  const unavailable: WebElementComponentContext = { version: 1, status: "unavailable" };
  try {
    if (typeof raw === "string") {
      if (raw.length > 16_000) return unavailable;
      raw = JSON.parse(raw);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return unavailable;
    const record = raw as Record<string, unknown>;
    if (
      record.version !== 1 ||
      typeof record.name !== "string" ||
      !/^[A-Za-z_$][A-Za-z0-9_$.-]{0,119}$/u.test(record.name)
    )
      return unavailable;
    const allowed = new Set([
      "variant",
      "size",
      "disabled",
      "type",
      "orientation",
      "align",
      "layout",
      "display",
      "color",
      "tone",
      "spacing",
      "gap",
      "rows",
      "columns",
      "width",
      "height",
      "rounded",
      "loading",
      "expanded",
      "checked",
      "selected",
      "multiple",
      "required",
      "readOnly",
    ]);
    const props: Record<string, string | number | boolean | null> = {};
    const redactedProps: string[] = [];
    const redact = (key: string) => {
      if (
        redactedProps.length < 24 &&
        /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/u.test(key) &&
        !redactedProps.includes(key)
      )
        redactedProps.push(key);
    };
    if (record.props && typeof record.props === "object" && !Array.isArray(record.props)) {
      for (const [key, value] of Object.entries(record.props).slice(0, 48)) {
        const safeString =
          typeof value === "string" &&
          value.length <= 160 &&
          !/[\r\n`]/u.test(value) &&
          !/(?:bearer\s|(?:sk|pk)[-_][A-Za-z0-9]{12}|eyJ[A-Za-z0-9_-]+\.|(?:token|secret|password|api[_-]?key)\s*[:=]|https?:\/\/|file:|(?:^|\s)[/\\]|[A-Za-z]:\\)/iu.test(
            value,
          );
        if (
          !allowed.has(key) ||
          Object.keys(props).length >= 24 ||
          !(
            value === null ||
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value)) ||
            safeString
          )
        ) {
          redact(key);
          continue;
        }
        props[key] = value as string | number | boolean | null;
      }
    }
    if (Array.isArray(record.redactedProps)) {
      for (const key of record.redactedProps.slice(0, 24)) if (typeof key === "string") redact(key);
    }
    let source: WebElementComponentSource = { status: "unavailable" };
    if (record.source && typeof record.source === "object") {
      const candidate = record.source as Record<string, unknown>;
      const path = candidate.path;
      if (
        typeof path === "string" &&
        path.length <= 240 &&
        /^[A-Za-z0-9_@-][A-Za-z0-9_@./-]*\.(?:[cm]?[jt]sx?|vue|svelte)$/u.test(path) &&
        path
          .split("/")
          .every(
            (part) => part !== ".." && part !== "." && !part.startsWith(".") && part.length > 0,
          ) &&
        Number.isSafeInteger(candidate.line) &&
        (candidate.line as number) > 0 &&
        (candidate.column === undefined ||
          (Number.isSafeInteger(candidate.column) && (candidate.column as number) > 0))
      ) {
        source = {
          status: "available",
          path,
          line: candidate.line as number,
          ...(candidate.column === undefined ? {} : { column: candidate.column as number }),
        };
      }
    }
    return { version: 1, status: "available", name: record.name, props, redactedProps, source };
  } catch {
    return unavailable;
  }
}
