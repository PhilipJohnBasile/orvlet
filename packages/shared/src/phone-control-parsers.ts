// Screen parsers of chat-scoped phone control (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706).
import type { PhoneControlElement, PhoneScreenObservation } from "./phone-control-types.js";

const XML_ATTRIBUTE_RE = /([a-zA-Z_-]+)="([^"]*)"/gu;
const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/u;

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/gu, "&");
}

/**
 * Parses an Android `uiautomator dump` hierarchy into bounded accessible controls. Password fields
 * become `secure-textfield`; nodes with no label and no interaction are dropped. Pure.
 */
export function parseAndroidUiHierarchy(xml: string, maxElements = 200): {
  foregroundApp: string;
  elements: PhoneControlElement[];
  isPasswordScreen: boolean;
} {
  const elements: PhoneControlElement[] = [];
  let foregroundApp = "";
  let isPasswordScreen = false;
  let index = 0;
  for (const match of xml.matchAll(/<node\b([^>]*)\/?>/gu)) {
    const attributes = new Map<string, string>();
    for (const attribute of match[1]!.matchAll(XML_ATTRIBUTE_RE)) attributes.set(attribute[1]!, xmlUnescape(attribute[2]!));
    if (!foregroundApp && attributes.get("package")) foregroundApp = attributes.get("package")!;
    const bounds = BOUNDS_RE.exec(attributes.get("bounds") ?? "");
    if (!bounds) continue;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number) as [number, number, number, number];
    const className = attributes.get("class") ?? "";
    const password = attributes.get("password") === "true";
    if (password) isPasswordScreen = true;
    const editable = className.endsWith("EditText");
    const clickable = attributes.get("clickable") === "true";
    const label = (attributes.get("text") || attributes.get("content-desc") || attributes.get("resource-id")?.split("/").pop() || "").trim().slice(0, 200);
    if (!label && !clickable && !editable) continue;
    const role: PhoneControlElement["role"] = password
      ? "secure-textfield"
      : editable
        ? "textfield"
        : clickable && className.endsWith("Button")
          ? "button"
          : clickable
            ? "button"
            : "static";
    elements.push({
      id: `e${index}`,
      label,
      role,
      bounds: { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) },
      ...(attributes.get("focused") === "true" ? { focused: true } : {}),
    });
    index += 1;
    if (elements.length >= maxElements) break;
  }
  return { foregroundApp, elements, isPasswordScreen };
}

/** Lock state from `dumpsys window` (keyguard showing) output; unknown when neither marker is present. */
export function parseAndroidLockState(dumpsysWindow: string): PhoneScreenObservation["lockState"] {
  const showing = /(?:mShowingLockscreen|isStatusBarKeyguard|mKeyguardShowing|keyguardShowing|showing)=(true|false)/u.exec(dumpsysWindow);
  if (showing) return showing[1] === "true" ? "locked" : "unlocked";
  return "unknown";
}

/** Bounded accessible controls from a WebDriverAgent `/source?format=json` tree. Pure. */
export function parseWebDriverAgentSource(source: unknown, maxElements = 200): {
  foregroundApp: string;
  elements: PhoneControlElement[];
  isPasswordScreen: boolean;
} {
  const elements: PhoneControlElement[] = [];
  let isPasswordScreen = false;
  let foregroundApp = "";
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object" || elements.length >= maxElements) return;
    const record = node as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if (!foregroundApp && type === "XCUIElementTypeApplication") foregroundApp = String(record.name ?? record.label ?? "application");
    const rect = record.rect as Record<string, unknown> | undefined;
    const label = String(record.label ?? record.name ?? record.value ?? "").trim().slice(0, 200);
    const secure = type === "XCUIElementTypeSecureTextField";
    if (secure) isPasswordScreen = true;
    const role: PhoneControlElement["role"] | undefined = secure
      ? "secure-textfield"
      : type === "XCUIElementTypeTextField" || type === "XCUIElementTypeSearchField"
        ? "textfield"
        : type === "XCUIElementTypeButton" || type === "XCUIElementTypeCell" || type === "XCUIElementTypeSwitch"
          ? "button"
          : type === "XCUIElementTypeLink"
            ? "link"
            : label && type === "XCUIElementTypeStaticText"
              ? "static"
              : undefined;
    if (role && rect && [rect.x, rect.y, rect.width, rect.height].every((value) => typeof value === "number")) {
      elements.push({
        id: `e${elements.length}`,
        label,
        role,
        bounds: { x: rect.x as number, y: rect.y as number, width: rect.width as number, height: rect.height as number },
        ...(record.hasFocus === true || record.isFocused === true ? { focused: true } : {}),
      });
    }
    if (Array.isArray(record.children)) for (const child of record.children) visit(child);
  };
  visit(source);
  return { foregroundApp, elements, isPasswordScreen };
}
