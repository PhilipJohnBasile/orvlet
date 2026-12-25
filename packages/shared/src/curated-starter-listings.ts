/**
 * Curated starter listings (specs/cross-editor-compatibility.md, "Curated starter listings").
 * A small, dated, hand-picked set of named add-ons from two open registries: the official MCP
 * Registry (registry.modelcontextprotocol.io) and Open VSX (open-vsx.org). Each entry pins the exact
 * version the registry reported on the snapshot date and the license that registry's package
 * metadata declared for that version. Only permissive OSI licenses on the allowlist below are
 * listed; anything else (a "SEE LICENSE" string, no license, copyleft) is left out, never guessed.
 *
 * Static data: listing these makes no request, adds no source and installs nothing. The names,
 * versions and licenses are facts from the registries; the one-line details are Orvlet's own words.
 */
import type { CrossEditorStatus } from "./cross-editor-translation-core.js";

export const CURATED_LISTINGS_SNAPSHOT_DATE = "2026-10-20";

/** SPDX identifiers a curated listing may carry. */
export const CURATED_LISTING_LICENSE_ALLOWLIST = ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"] as const;

export type CuratedListingRegistry = "mcp-registry" | "open-vsx";

export interface CuratedStarterListing {
  readonly id: string;
  readonly registry: CuratedListingRegistry;
  readonly name: string;
  /** Registry identifier: an MCP Registry server name, or an Open VSX `namespace.name`. */
  readonly identifier: string;
  readonly version: string;
  /** The package that runs it (MCP: npm or PyPI coordinates); Open VSX entries are the package. */
  readonly package?: { readonly registryType: "npm" | "pypi"; readonly identifier: string };
  /** SPDX expression as declared by the package registry for this exact version. */
  readonly license: string;
  /** Where that license was read (npm/PyPI version metadata, or the Open VSX extension API). */
  readonly licenseEvidence: string;
  readonly what: string;
  readonly status: CrossEditorStatus;
  readonly permissions: string;
  /** Where in Orvlet the user installs it; installing is always an explicit, reviewed action. */
  readonly installVia: string;
}

const MCP_PERMISSIONS = "Runs as a local MCP server process you add yourself; tools ask for approval under your tool permissions";

export const CURATED_STARTER_LISTINGS: readonly CuratedStarterListing[] = [
  {
    id: "curated:mcp:playwright",
    registry: "mcp-registry",
    name: "Playwright MCP",
    identifier: "io.github.microsoft/playwright-mcp",
    version: "0.0.82",
    package: { registryType: "npm", identifier: "@playwright/mcp" },
    license: "Apache-2.0",
    licenseEvidence: "https://registry.npmjs.org/@playwright%2Fmcp/0.0.82",
    what: "Browser automation through Playwright's accessibility snapshots.",
    status: "metadata-only",
    permissions: `${MCP_PERMISSIONS}; it opens and drives a browser`,
    installVia: "Settings → MCP → Add server, command npx -y @playwright/mcp@0.0.82",
  },
  {
    id: "curated:mcp:chrome-devtools",
    registry: "mcp-registry",
    name: "Chrome DevTools MCP",
    identifier: "io.github.ChromeDevTools/chrome-devtools-mcp",
    version: "1.11.0",
    package: { registryType: "npm", identifier: "chrome-devtools-mcp" },
    license: "Apache-2.0",
    licenseEvidence: "https://registry.npmjs.org/chrome-devtools-mcp/1.11.0",
    what: "Inspects and debugs a Chrome page: console, network, performance traces.",
    status: "metadata-only",
    permissions: `${MCP_PERMISSIONS}; it starts and controls a Chrome instance`,
    installVia: "Settings → MCP → Add server, command npx -y chrome-devtools-mcp@1.11.0",
  },
  {
    id: "curated:mcp:filesystem",
    registry: "mcp-registry",
    name: "Filesystem MCP",
    identifier: "io.github.domdomegg/filesystem-mcp",
    version: "1.3.0",
    package: { registryType: "npm", identifier: "filesystem-mcp" },
    license: "MIT",
    licenseEvidence: "https://registry.npmjs.org/filesystem-mcp/1.3.0",
    what: "Reads and edits files inside folders you name when adding it.",
    status: "metadata-only",
    permissions: `${MCP_PERMISSIONS}; it reads and writes the folders you give it`,
    installVia: "Settings → MCP → Add server, command npx -y filesystem-mcp@1.3.0",
  },
  {
    id: "curated:mcp:sqlite-tools",
    registry: "mcp-registry",
    name: "SQLite tools MCP",
    identifier: "io.github.spences10/mcp-sqlite-tools",
    version: "0.0.11",
    package: { registryType: "npm", identifier: "mcp-sqlite-tools" },
    license: "MIT",
    licenseEvidence: "https://registry.npmjs.org/mcp-sqlite-tools/0.0.11",
    what: "Queries and edits local SQLite databases.",
    status: "metadata-only",
    permissions: `${MCP_PERMISSIONS}; it opens the database files you point it at`,
    installVia: "Settings → MCP → Add server, command npx -y mcp-sqlite-tools@0.0.11",
  },
  {
    id: "curated:mcp:serena",
    registry: "mcp-registry",
    name: "Serena",
    identifier: "io.github.oraios/serena",
    version: "1.5.3",
    package: { registryType: "pypi", identifier: "serena-agent" },
    license: "MIT",
    licenseEvidence: "https://pypi.org/pypi/serena-agent/1.5.3/json",
    what: "Symbol-level code navigation and editing backed by language servers.",
    status: "metadata-only",
    permissions: `${MCP_PERMISSIONS}; it reads and edits the project it is started in`,
    installVia: "Settings → MCP → Add server, command uvx --from serena-agent==1.5.3 serena start-mcp-server",
  },
  {
    id: "curated:mcp:desktop-commander",
    registry: "mcp-registry",
    name: "Desktop Commander",
    identifier: "io.github.wonderwhy-er/desktop-commander",
    version: "0.3.0",
    package: { registryType: "npm", identifier: "@wonderwhy-er/desktop-commander" },
    license: "MIT",
    licenseEvidence: "https://registry.npmjs.org/@wonderwhy-er%2Fdesktop-commander/0.3.0",
    what: "Terminal commands and file edits on this computer.",
    status: "metadata-only",
    permissions: `${MCP_PERMISSIONS}; it runs shell commands as you`,
    installVia: "Settings → MCP → Add server, command npx -y @wonderwhy-er/desktop-commander@0.3.0",
  },
  ...(
    [
      ["dracula-theme.theme-dracula", "Dracula", "2.25.1", "color theme", "Settings → Appearance → Color theme → Find on Open VSX…"],
      ["arcticicestudio.nord-visual-studio-code", "Nord", "0.19.0", "color theme", "Settings → Appearance → Color theme → Find on Open VSX…"],
      ["GitHub.github-vscode-theme", "GitHub Theme", "6.3.5", "color theme", "Settings → Appearance → Color theme → Find on Open VSX…"],
      ["zhuangtongfa.material-theme", "One Dark Pro", "3.20.3", "color theme", "Settings → Appearance → Color theme → Find on Open VSX…"],
      ["jdinhlife.gruvbox", "Gruvbox Theme", "1.29.1", "color theme", "Settings → Appearance → Color theme → Find on Open VSX…"],
      ["catppuccin.catppuccin-vsc", "Catppuccin", "3.19.0", "color theme", "Settings → Appearance → Color theme → Find on Open VSX…"],
      ["PKief.material-icon-theme", "Material Icon Theme", "5.39.0", "file icon theme", "Plugins → Import from another editor → Search Open VSX (File icon themes)"],
      ["vscode-icons-team.vscode-icons", "vscode-icons", "13.0.0", "file icon theme", "Plugins → Import from another editor → Search Open VSX (File icon themes)"],
      ["xabikos.JavaScriptSnippets", "JavaScript (ES6) code snippets", "1.8.0", "snippets", "Plugins → Import from another editor → Search Open VSX (Snippets)"],
      ["dsznajder.es7-react-js-snippets", "ES7+ React/Redux/React-Native snippets", "4.4.3", "snippets", "Plugins → Import from another editor → Search Open VSX (Snippets)"],
      ["k--kato.intellij-idea-keybindings", "IntelliJ IDEA Keybindings", "1.7.8", "keymap", "Plugins → Import from another editor → Search Open VSX (Keymaps)"],
      ["bungcip.better-toml", "Better TOML", "0.3.2", "language grammar", "Plugins → Import from another editor → Search Open VSX (Languages and syntax grammars)"],
    ] as const
  ).map(([identifier, name, version, what, installVia]): CuratedStarterListing => ({
    id: `curated:open-vsx:${identifier}`,
    registry: "open-vsx",
    name,
    identifier,
    version,
    license: "MIT",
    licenseEvidence: `https://open-vsx.org/api/${identifier.replace(".", "/")}`,
    what: `A ${what} from Open VSX; Orvlet reads only its declarative files, never extension code.`,
    status: "translatable",
    permissions: "None until you install; the license is shown again before you use it",
    installVia,
  })),
];

/** True when every license in an SPDX expression (`A OR B`, `(A AND B)`) is on the allowlist. */
export function isCuratedListingLicenseAllowed(license: string): boolean {
  const ids = license.replace(/[()]/gu, " ").split(/\s+(?:OR|AND)\s+|\s+/u).map((part) => part.trim()).filter(Boolean);
  return ids.length > 0 && ids.every((id) => (CURATED_LISTING_LICENSE_ALLOWLIST as readonly string[]).includes(id));
}
