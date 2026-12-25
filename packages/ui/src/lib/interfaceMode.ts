export type InterfaceMode = "office" | "coding";

export const INTERFACE_MODE_STORAGE_KEY = "orvlet-interface-mode";

export function normalizeInterfaceMode(value: unknown): InterfaceMode {
  // localStorage (orvlet-interface-mode)It may still be the old value changed "general"/"concise",
  // Must be displayed in a new name office, Otherwise, these stock users will be added after upgrading coding, Silence loses the choice.
  return value === "office" || value === "general" || value === "concise" ? "office" : "coding";
}
