import { MCP_PRESET_OAUTH_CLIENT_SECRET_INPUT } from "@orvlet/shared";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { McpRegistryPick } from "@/settings/McpRegistryDialog.js";

/**
 * Where a prefilled new-server form came from: an MCP Registry entry, a Bonjour announcement or a
 * saved preset with its origin (specs/plugin-sources.md, specs/bonjour-mcp-discovery.md,
 * specs/mcp-presets.md). Nothing has been saved or connected yet.
 */
export function McpDraftOriginNote({ pick }: { pick: McpRegistryPick }) {
  const { intl } = useOrvletIntl();
  let message: string;
  if (pick.origin === "bonjour") {
    message = `Found on this network with Bonjour as “${pick.serverName}” (name from the announcement, not verified) at ${pick.draft.url ?? "an unknown address"}. Orvlet has not connected to it. Check that you trust this server before you save it.`;
  } else if (pick.origin === "bundled") {
    const requires = pick.requires?.length ? ` It uses ${pick.requires.join(" and ")} already installed on this Mac; Orvlet does not ship them.` : "";
    message = `“${pick.serverName}” ships inside Orvlet and runs locally with no network access.${requires} It is not enabled until you press Save; you can turn it off or remove it later.`;
  } else if (pick.origin === "preset") {
    message = `Prefilled from your saved preset “${pick.serverName}”. Review the command or URL before saving; nothing is added or connected until you save.`;
  } else {
    message = intl.formatMessage({ id: "settings.mcp.registry.draftNote" }, { name: pick.serverName });
  }
  return (
    <div
      className="rounded-lg border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle"
      data-testid="mcp-registry-draft-note"
      data-draft-origin={pick.origin ?? "registry"}
    >
      <p>{message}</p>
      {(pick.origin === "preset" || pick.origin === "bundled") && pick.provenance ? (
        <p className="mt-1" data-testid="mcp-preset-draft-provenance">
          {pick.provenance}
        </p>
      ) : null}
      {pick.draft.oauth?.signInConsent === "ask" ? (
        <p className="mt-1" data-testid="mcp-preset-draft-consent">
          If this server asks for an OAuth sign-in, Orvlet asks you first: no client is registered and no PKCE
          sign-in starts until you choose Allow sign-in in the server list.
        </p>
      ) : null}
      {pick.draft.requiredInputs.length > 0 ? (
        <p className="mt-1 text-foreground">
          {intl.formatMessage(
            { id: "settings.mcp.registry.draftRequired" },
            { inputs: pick.draft.requiredInputs.join(", ") },
          )}
        </p>
      ) : null}
      {pick.draft.requiredInputs.includes(MCP_PRESET_OAUTH_CLIENT_SECRET_INPUT) ? (
        <p className="mt-1 text-foreground" data-testid="mcp-preset-draft-oauth-secret">
          This form has no field for the OAuth client secret: switch to JSON and add &quot;clientSecret&quot; inside
          &quot;oauth&quot;.
        </p>
      ) : null}
    </div>
  );
}
