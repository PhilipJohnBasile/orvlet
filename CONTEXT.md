# Orvlet plugin terminology

This glossary defines the plugin settings, discovery, installation and lifecycle vocabulary. Orvlet has no vendor-operated marketplace prerequisite. Bundled content and user-selected sources are distinct from authorship or trust.

## Sources and distribution

**Bundled catalog**: The local catalog shipped with the application. The historical identifier `orvlet-plugins-official` may remain in existing manifests and user data; it is a compatibility identifier, not permission to contact a vendor service or a claim of vendor endorsement. Community authors may be represented when their licenses allow redistribution.

**Builtin plugin**: A plugin distributed with the application. Builtins are seeded locally, subject to a user's persisted uninstall/suppression state. “Bundled plugin” is an acceptable synonym in interface text.

**Downloaded plugin**: Content installed from a source the user explicitly added or selected. Downloads must retain integrity verification and installation approval boundaries. The former vendor CDN distribution path is retired; it must not be restored as a fallback.

**Personal source**: A user-added Git repository, GitHub repository, URL, local directory marketplace, or inline plugin. Being listed does not grant additional capabilities or trust.

**Suggested source**: A well-known, licensed plugin, skill or MCP source listed in a static list shipped with the application (`specs/plugin-sources.md`). It is a shortcut for adding a personal source, not a bundled catalog: nothing is fetched or added until the user presses Add, and being suggested does not mean Orvlet reviewed or endorses its content.

**Catalog refresh**: Re-reading catalog metadata. Refreshing bundled metadata is local. Refreshing a user-owned remote source is an explicit network operation governed by that source's configuration. A catalog refresh and a plugin update are different operations.

**Manual refresh**: A refresh initiated by the user. Its result must distinguish a failed source from an empty source; it must not silently replace installed content.

**MCP bundle**: A `.mcpb` (formerly `.dxt`) archive in the public MCPB format that packages one local MCP server (`specs/mcp-bundles.md`). Installing it after review creates an ordinary user MCP server; it is not a plugin and not a catalog entry, and its signature status describes the file, not Orvlet's endorsement.

**Connector**: A built-in, off-by-default source of the user's own data on this computer, exposed to the agent as tools of the `apple_data` MCP server (Calendar, Reminders, Contacts; `specs/apple-connectors.md`). Not to be confused with MCP servers the user adds.

## Interface structure

**Public segment**: The historical name for the bundled-catalog view. In Orvlet it must not imply a live vendor feed. It contains local featured entries and category sections.

**Personal segment**: User-added sources, grouped by source.

**Featured**: Curated listing metadata. Bundled featured entries are shipped locally, not remotely controlled by a product backend. “Recommended” is not an interchangeable term.

**Installed strip**: The row of installed plugin icons that opens plugin details. This is distinct from the management view.

**Manage installed view**: The interface for enabling, disabling, updating, uninstalling and filtering installed plugins. The former “Installed tab” terminology is obsolete.

## Metadata

**Store listing**: Presentation metadata such as display name, icon, category, developer, website, privacy policy, terms, hero image and example prompts. It describes presentation, not executable capabilities or authorization.

**Plugin manifest**: The functional `plugin.json` definition, including commands, agents, skills, hooks, MCP servers and user configuration. A marketplace catalog is not a plugin manifest.

**Example prompt**: A listing-provided prompt that creates a conversation and prefills the composer without sending. Opening an example must not silently execute tools or network calls.

## Lifecycle

**Plugin lifecycle**: Discovery, inspection, installation, configuration, enable/disable, use, refresh, upgrade, persisted recovery, uninstall and builtin restoration. Each stage requires both visible interface assertions and the corresponding persistence or runtime evidence. An installation success message alone does not qualify the lifecycle.

**Restorable builtin**: A builtin the user uninstalled and persistently suppressed. Restarting must not reseed it. A deliberate Install action performs a clean restoration while respecting saved user choices.

**Orphaned installed plugin**: An installed plugin whose personal source was removed while its files and user data remain. It remains usable, configurable, enableable and uninstallable. It cannot refresh from the removed source; adding the same source again restores catalog association. This state does not mean the manifest is missing or the plugin is broken.

## Sidebar organization

See `specs/sidebar-organization.md`.

**Project**: A workspace folder (local or remote) whose identity is `workspaceIdentity?.trim() || workspacePath`. Every task runs in exactly one project. The **Folders** view nests each project's tasks under it.

**No project**: The pseudo-project holding tasks created in the default conversation workspace (`~/.orvlet/workspace/default`). It replaces the former "Tasks" sidebar section; it is not a remote identity and never merges with a folder of the same path.

**Collection**: An optional, colored, user-curated list of tasks that may span projects. Stored in the `task_groups` and `task_group_members` tables (historical names; "group" is not interface vocabulary). A task is in at most one collection; removing a collection never deletes its tasks. **Scheduled** is the read-only system collection maintained by automations. "Idle-time tasks (legacy)" and project-mirror collections are historical data shown as ordinary collections.

**Knowledge collection**: A user-chosen set of local folders and files indexed by the Local Host for the `KnowledgeSearch` tool (`specs/knowledge-collections.md`), scoped to one project or global. It is unrelated to a sidebar **Collection** of tasks; interface text always says "knowledge collection".

**View**: The sidebar arrangement chosen in the single View menu: Folders (default), Collections or Timeline, with Sort (Updated or Created) available in every view.
