import { z } from "zod";

/**
 * Settings → Browser → Extensions (specs/browser-use.md, "Browser management"): unpacked
 * extensions loaded into the built-in browser's shared profile. Only the folder path and the on/off
 * choice are stored; the name and version come from the extension's manifest.
 */
export interface BrowserExtensionView {
  path: string;
  name: string;
  version?: string;
  /** The browser's id for a loaded extension. */
  id?: string;
  manifestVersion?: 2 | 3;
  enabled: boolean;
  loaded: boolean;
  /** Why an enabled extension is not loaded. */
  error?: string;
  addedAt: number;
}

export interface BrowserExtensionsState {
  extensions: BrowserExtensionView[];
}

export type BrowserExtensionsAddResult =
  | { ok: true; state: BrowserExtensionsState }
  | { ok: false; canceled?: true; message?: string; state: BrowserExtensionsState };

export const browserExtensionPathRequestSchema = z.object({ path: z.string().min(1).max(4_096) }).strict();
export const browserExtensionSetEnabledRequestSchema = z
  .object({ path: z.string().min(1).max(4_096), enabled: z.boolean() })
  .strict();
