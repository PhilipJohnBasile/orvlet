// Design mode (specs/design-mode.md, ledger row 2888): `/design <brief>` opens the design canvas beside the chat, creates a starter
// prototype the canvas follows, and sends the agent a brief that asks clarifying questions first and then edits that file in place.
// Pure helpers; the composer does the opening and the sending.

const DESIGN_BRIEF_RE = /^\/design\s+([\s\S]+)$/iu;

/** The brief typed after `/design`, or null for a bare `/design` (which only opens the canvas) and other text. */
export function parseDesignModeCommand(text: string): { brief: string } | null {
  const match = DESIGN_BRIEF_RE.exec(text.trim());
  const brief = match?.[1]?.trim();
  return brief ? { brief } : null;
}

/** The message the agent receives: ask briefly if needed, then draw a complete first draft in the canvas file and revise it in place. */
export function buildDesignModeBrief(input: { brief: string; relativePath: string }): string {
  return [
    `Design mode. Design this as a prototype in ${input.relativePath}: ${input.brief}`,
    "",
    "Load the designing-interfaces skill first. If something important is still open (who it is for, the look and feel, the main sections), ask at most three short questions with options in one round using the AskUserQuestion tool before you draw, and do not guess the answers. If the request is already fully specified, skip the questions and draw immediately.",
    `Then write ${input.relativePath} as one complete, real-looking draft (real copy and clear hierarchy, no lorem ipsum or grey boxes) in a single self-contained HTML file with no scripts and no remote resources. Give every section and key element a unique id attribute (for example hero, pricing, cta) so comments can be pinned to them. Change that same file in place for every revision so the design canvas beside this chat updates live. Do not create a second file unless I ask for a variation.`,
    "Also give the design three to six live adjustment controls that matter for this design (for example accent colour, corner radius, section spacing, type scale, density or column count): define each as a CSS custom property in the :root block, use it throughout the page, and declare the controls in a data block placed in the head, `<script type=\"application/json\" id=\"orvlet-tweaks\">[{\"id\":\"accent\",\"label\":\"Accent colour\",\"type\":\"color\",\"var\":\"--accent\",\"default\":\"#2a7a3b\"},{\"id\":\"radius\",\"label\":\"Corner radius\",\"type\":\"range\",\"var\":\"--radius\",\"min\":0,\"max\":32,\"unit\":\"px\",\"default\":8}]</script>` (types are color, range or select with an options array; var names are lowercase like --accent; defaults equal the :root values). It is data, not a script that runs, so the page still has no scripts. Keep the controls and defaults consistent when you revise.",
  ].join("\n");
}
