export type DesignTokenKind = "color" | "font" | "type" | "space" | "radius" | "shadow";
export type DesignTokenMode = "light" | "dark";
export type DesignTokenRole = "background" | "surface" | "text" | "muted" | "accent" | "danger";

export interface DesignTokenSource {
  path: string;
  line: number;
}

export interface ExtractedDesignToken {
  /** A valid design-system token name, such as `color-background` or `color-background-dark`. */
  name: string;
  value: string;
  kind: DesignTokenKind;
  source: DesignTokenSource;
  mode: DesignTokenMode;
  /** The semantic colour role the name heuristics chose, when any. */
  role?: DesignTokenRole;
}

export interface DesignComponentCandidate {
  /** A design-system-safe name, such as `button` or `layout-card-grid`. */
  name: string;
  kind: "component" | "layout";
  selector: string;
  /** The rule text for `components/<name>.css`. */
  css: string;
  declarations: number;
  source: DesignTokenSource;
}

/** Colours and fonts read from an image, deck, palette or design file (row 2893). */
export interface DesignSourceFinding {
  path: string;
  kind: "palette" | "image" | "deck" | "design-file";
  colors: Array<string | { value: string; label?: string; mode?: DesignTokenMode }>;
  fonts?: string[];
  note?: string;
}

export interface DesignExtraction {
  tokens: ExtractedDesignToken[];
  components: DesignComponentCandidate[];
  warnings: string[];
}

export interface Candidate {
  label: string;
  value: string;
  hint?: DesignTokenKind;
  mode: DesignTokenMode;
  source: DesignTokenSource;
}

export interface CssDecl {
  name: string;
  value: string;
  mode: DesignTokenMode;
  line: number;
}

