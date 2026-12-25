// Phone-control observation types, split out so phone-control-parsers.ts does not import phone-control.ts (import-cycle gate).

export type PhonePlatform = "android-adb" | "iphone-mirroring" | "iphone-wda";

export interface PhoneControlElement {
  id: string;
  label: string;
  role: "button" | "textfield" | "secure-textfield" | "link" | "static" | "navigation";
  bounds: { x: number; y: number; width: number; height: number };
  focused?: boolean;
}

export interface PhoneScreenObservation {
  sessionId: string;
  observationId: string;
  capturedAt: number;
  foregroundApp: string;
  dimensions: { width: number; height: number };
  lockState: "unlocked" | "locked" | "unknown";
  isPasswordScreen: boolean;
  pixelDigest: string;
  elements: readonly PhoneControlElement[];
}
