/**
 * Code preview set the type and default values.
 *
 * Independent neutral modules: if defined in zustand store (@/store/index.ts)by RY,
 * Exhibition of components ( ai-elements / ToolCallBlocks)To take type and default values you need to depend on store.
 * store Only do re-export, Change the component to props to enter + This module is default value.
 */
import type { BundledTheme } from "@orvlet/shared/native-syntax";

export interface CodePreviewSettings {
  lightTheme: BundledTheme;
  darkTheme: BundledTheme;
  showLineNumbers: boolean;
  wrapLongLines: boolean;
  fontSizePx: number;
  /** Review diffs: unified or side by side (specs/native-desktop-edges.md). */
  diffStyle: "unified" | "split";
  /** Review diffs: hide changes that only differ in whitespace. */
  diffIgnoreWhitespace: boolean;
}

export const DEFAULT_CODE_PREVIEW_SETTINGS: CodePreviewSettings = {
  lightTheme: "github-light",
  darkTheme: "github-dark",
  showLineNumbers: true,
  wrapLongLines: false,
  fontSizePx: 12,
  diffStyle: "unified",
  diffIgnoreWhitespace: false,
};
