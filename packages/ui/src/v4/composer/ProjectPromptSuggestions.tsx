// Suggestions for a new task's empty composer (specs/prompt-suggestions.md): project files read
// through the file service, and the local status of connected apps (Apple connector authorization
// the user enabled, project MCP servers by a status-only list that never connects one). No model and
// no network request of its own.
import { useEffect, useState } from "react";
import { LightbulbIcon } from "lucide-react";
import { isRemoteWorkspaceIdentity, normalizeAppleConnectorIds } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices, useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { useBrowserPageContext } from "@/lib/browserPageContext.js";
import { webPagePromptSuggestions, withWebPageSuggestions } from "@/v4/composer/webPagePromptSuggestions.js";
import { Button } from "@/components/ui/button.js";
import { starterPromptsFor, type StarterPrompt } from "@/v4/composer/starterPrompts.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import {
  MAX_EMPTY_COMPOSER_SUGGESTIONS,
  connectedAppPromptSuggestions,
  hasConfiguredMcpServers,
  emptyComposerPromptSuggestions,
  interleaveConnectedAppSuggestions,
  mcpConnectorPromptSuggestions,
} from "@/v4/composer/connectedAppPromptSuggestions.js";
import {
  PROJECT_FACT_FILES,
  parsePackageJson,
  projectPromptSuggestions,
  resolvePromptSuggestionSettings,
} from "@/v4/composer/promptSuggestions.js";

/** The bundled Browser Use plugin (the id the composer's Browser switch uses). */
const BROWSER_USE_PLUGIN_ID = "browser-use@orvlet-plugins-official";

/**
 * One chip row: specific chips first (their text is what they insert), then starters in the slots
 * left free, never more than the cap. A starter whose text a specific chip already shows, or the
 * review starter when a specific chip already offers a review, is left out.
 */
export function emptyComposerChips(specific: readonly string[], starters: readonly StarterPrompt[], cap: number): StarterPrompt[] {
  const offersReview = specific.some((text) => /^Review my\b/u.test(text));
  const chips: StarterPrompt[] = specific.map((text) => ({ id: text, label: text, insert: text }));
  for (const starter of starters) {
    if (starter.id === "review" && offersReview) continue;
    if (specific.includes(starter.label) || specific.includes(starter.insert)) continue;
    chips.push(starter);
  }
  return chips.slice(0, cap);
}

function joinPath(folder: string, name: string): string {
  return `${folder.replace(/\/+$/u, "")}/${name}`;
}

export function ProjectPromptSuggestions({
  workspacePath,
  workspaceIdentity,
  uncommittedChanges,
  onPick,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  uncommittedChanges: number;
  onPick: (text: string) => void;
}) {
  const { fileService } = useServices();
  const mcpSync = useOptionalServices()?.mcpSyncService;
  const platform = useOptionalPlatform();
  const { settings } = useSettings();
  const resolved = resolvePromptSuggestionSettings(settings?.promptSuggestions);
  // Starter prompts fill the slots the specific chips leave free (specs/prompt-suggestions.md); the classic layout is retired (P6-3).
  const starters = true;
  const enabled = resolved.projectFiles;
  // The opt-out must be read before any status is: a default read would race a saved "off".
  const appsEnabled = resolved.connectedApps && settings != null;
  // A string, so a settings refresh with the same connectors does not read the status again.
  const appleEnabled = normalizeAppleConnectorIds(settings?.appleConnectorsEnabled).join(",");
  const explicitIdentity = workspaceIdentity?.trim();
  const remote = Boolean(explicitIdentity && (explicitIdentity !== workspacePath || isRemoteWorkspaceIdentity(explicitIdentity)));
  const [facts, setFacts] = useState<{ key: string; suggestions: string[] } | null>(null);
  const key = `${workspacePath}\n${uncommittedChanges}`;
  const identity = explicitIdentity || workspacePath;
  const [apps, setApps] = useState<{ identity: string; suggestions: string[] } | null>(null);
  // The page the browser pane shows (row 1906): local, never sent until a chip is chosen.
  const pageContext = useBrowserPageContext(identity);
  // Capability starters read only local state other controls already loaded: the plugin list the
  // composer's Browser switch fetched (unknown reads as off) and the desktop's canvas opener.
  const browserUseEnabled = usePluginManagementStore(
    (state) => state.plugins.find((plugin) => plugin.id === BROWSER_USE_PLUGIN_ID)?.enabled === true,
  );
  const opener = useArtifactOpener();
  const canvas = Boolean(opener?.available && !opener.remote);
  const page = resolved.webPages && pageContext ? webPagePromptSuggestions(pageContext) : null;

  useEffect(() => {
    if (!appsEnabled || remote || !workspacePath) return;
    let disposed = false;
    void (async () => {
      const [apple, mcp] = await Promise.all([
        // The status helper is a separate process: launch it only when a connector is enabled.
        appleEnabled && platform?.getAppleConnectorsStatus
          ? platform.getAppleConnectorsStatus().catch(() => null)
          : Promise.resolve(null),
        mcpSync
          ? // Row 2842: read the configuration files first; the status agent process starts only for a project
            // that lists a server (a read failure keeps the old behaviour and asks the agent).
            Promise.resolve()
              .then(() => mcpSync.loadMcpFromUserDirectory({ workspacePath }))
              .then((loaded) => hasConfiguredMcpServers(loaded.servers))
              .catch(() => true)
              .then((configured) =>
                configured
                  ? mcpSync
                      .listWorkspaceMcpServerStatuses({
                        workspacePath,
                        ...(explicitIdentity ? { workspaceIdentity: explicitIdentity } : {}),
                        // Status only: this never starts, connects or authorizes a server.
                        mode: "status",
                        // An ambient read never restarts and retries the shared status process.
                        timeoutRetry: false,
                      })
                      .then((reply) => reply.statuses)
                  : null,
              )
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const suggestions = interleaveConnectedAppSuggestions(
        connectedAppPromptSuggestions(appleEnabled.split(",").filter(Boolean), apple),
        mcpConnectorPromptSuggestions(mcp),
      );
      if (!disposed) setApps({ identity, suggestions });
    })().catch((error: unknown) => logger.debug("[prompt-suggestions] reading connected app status failed", error));
    return () => {
      disposed = true;
    };
  }, [appleEnabled, appsEnabled, explicitIdentity, identity, mcpSync, platform, remote, workspacePath]);

  useEffect(() => {
    if (!enabled || remote || !workspacePath) return;
    let disposed = false;
    void (async () => {
      const paths = PROJECT_FACT_FILES.map((name) => joinPath(workspacePath, name));
      const existing = new Set(
        (await fileService.checkFilesExist({ paths })).filter((entry) => entry.exists).map((entry) => entry.path),
      );
      const present = (name: string) => existing.has(joinPath(workspacePath, name));
      let packageText: string | null = null;
      if (present("package.json")) {
        const slice = await fileService.readTextFile({ path: joinPath(workspacePath, "package.json"), length: 256 * 1024 }).catch(() => null);
        packageText = slice && !slice.isBinary && !slice.truncated ? slice.content : null;
      }
      const suggestions = projectPromptSuggestions({
        packageJson: parsePackageJson(packageText),
        lockFiles: PROJECT_FACT_FILES.filter((name) => name.includes("lock") && present(name)),
        hasReadme: present("README.md"),
        hasPyproject: present("pyproject.toml"),
        hasCargo: present("Cargo.toml"),
        hasGoMod: present("go.mod"),
        uncommittedChanges,
      });
      if (!disposed) setFacts({ key, suggestions });
    })().catch((error: unknown) => {
      logger.debug("[prompt-suggestions] reading project files failed", error);
      if (!disposed) setFacts({ key, suggestions: [] });
    });
    return () => {
      disposed = true;
    };
  }, [enabled, fileService, key, remote, uncommittedChanges, workspacePath]);

  if (remote || (!enabled && !appsEnabled && !page && !starters)) return null;
  // Wait for every enabled source so the chips do not reshuffle as each read finishes.
  const projectReady = !enabled || (facts !== null && facts.key === key);
  const appsReady = !appsEnabled || (apps !== null && apps.identity === identity);
  if (!projectReady || !appsReady) return null;
  const specific = withWebPageSuggestions(
    emptyComposerPromptSuggestions(enabled && facts ? facts.suggestions : [], appsEnabled && apps ? apps.suggestions : []),
    page?.suggestions ?? [],
  );
  const shown = starters
    ? emptyComposerChips(specific, starterPromptsFor({ browserUseEnabled, canvas, uncommittedChanges }), MAX_EMPTY_COMPOSER_SUGGESTIONS)
    : emptyComposerChips(specific, [], MAX_EMPTY_COMPOSER_SUGGESTIONS);
  if (shown.length === 0) return null;
  return (
    <>
    {/* Chips keep their full text and wrap to a second row (specs/feature-discoverability.md):
        one shared nowrap row truncated even short prompts, hiding what each chip does. */}
    <div className="flex min-w-0 w-full max-w-full flex-wrap items-center justify-center gap-2" data-testid="project-prompt-suggestions">
      {shown.map((chip) => (
        <Button
          key={chip.id}
          type="button"
          variant="ghost"
          size="default"
          className="h-auto min-h-7 min-w-0 max-w-full justify-start gap-1.5 rounded-lg border border-control-border bg-card px-2.5 py-1 text-left text-ui-sm font-normal whitespace-normal text-foreground-subtle hover:border-control-border-hover hover:bg-control-hover hover:text-foreground"
          title={chip.label}
          aria-label={chip.label}
          data-starter-id={chip.id}
          // A chip only inserts text; the user finishes and sends it.
          onClick={() => onPick(chip.insert)}
        >
          <LightbulbIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 leading-snug">{chip.label}</span>
        </Button>
      ))}
    </div>
    {page ? (
      <p className="pt-1 text-ui-xs text-foreground-subtlest" data-testid="web-page-prompt-tip">
        {page.tip}
      </p>
    ) : null}
    </>
  );
}
