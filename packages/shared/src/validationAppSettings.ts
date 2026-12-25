import { workspaceLookasideSettingsSchema } from "./workspace-lookaside-settings.js";
/* oxlint-disable eslint(max-lines) -- AppSettings schema historical migration, default values and patch tests; splitting these would weaken the single-entry migration. */
import { tasteProfileSettingsSchema } from "./taste-profile.js";
import { providerAccountPolicySchema } from "./provider-account-quota.js";
import { idleCacheCompactionPreferenceSchema } from "./prompt-cache-idle.js";
import { TERMINAL_SHELL_PROFILES_MAX, terminalShellProfileSchema, terminalShellProfilesSettingSchema } from "./terminalShellProfiles.js";
import { terminalShellPreferenceSchema } from "./terminalShellPreference.js";
import { z } from "zod";
import { normalizeSshWorktreeFolder } from "./sshWorktreeFolder.js";
import { promptPresetsSettingSchema } from "./prompt-presets.js";
import { QUICK_ENTRY_MAX_PRESETS, quickEntryPresetSchema } from "./quick-entry-presets.js";
import { modelPickerVisibilitySettingSchema } from "./model-picker-visibility.js";
import type { AppSettings } from "./protocol.js";
import { usageModelViewSchema } from "./usage-model-view.js";
import { usageRetentionDaysSchema } from "./usage-pace.js";
import { textGeneratorsSettingsSchema } from "./text-generators.js";
import { secretProvidersSettingSchema } from "./secret-providers.js";
import { orvletEngineMemoryLimitBytesSchema, orvletEngineCacheLimitBytesSchema, orvletEngineWiredLimitBytesSchema } from "./orvlet-engine-memory-controls-v153-row-1186.js";
import { orvletEngineFreeMemoryMarginBytesSchema } from "./orvlet-engine-router-margin-row2544.js";

import { recoverTaskWindowDescriptors, taskWindowDescriptorsSchema } from "./task-window-restore.js";
import { mainWindowDescriptorsSchema, recoverMainWindowDescriptors } from "./desktop-main-windows.js";
import { modelLibraryFoldersSchema } from "./model-library-folders.js";
import { SSH_KEY_FINGERPRINT_PATTERN, SSH_TOUCH_ID_MAX_SELECTED_KEYS } from "./sshTouchIdAgent.js";
import {
  DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES,
  neuralSpeechEmotionSchema,
  neuralSpeechVoiceIdSchema,
  normalizeOrvletHybridAccelerationPreferences,
  orvletHybridAccelerationPatchSchema,
  orvletHybridAccelerationPreferencesSchema,
} from "./orvlet-engine.js";
import {
  attachmentTokenBudgetSchema,
  contextHandoffMaxCharsSchema,
  autoCompactStrategySchema,
  autoCompactThresholdPercentSchema,
  DEFAULT_AUTO_COMPACT_STRATEGY,
  DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT,
} from "./auto-compact-preferences.js";
import { systemPromptProfileIdSchema } from "./system-prompt-profiles.js";
import { PERSONALIZATION_TEXT_MAX_CHARS } from "./personalization.js";
import { DOCK_ICON_STYLES } from "./dock-icon.js";
import { customDocumentTemplatesSchema } from "./document-templates.js";
import { keypadBindingsSchema } from "./hardware-keypad.js";
import { COMPANION_PETS } from "./companion-pet.js";
import { outputStyleSettingsSchema } from "./output-styles.js";
import { webSearchSettingsSchema } from "./web-search.js";
import { promptInjectionSettingsSchema } from "./prompt-injection.js";
import { gitWorkflowSettingsSchema } from "./git-workflow-settings.js";
import { modelCycleListSchema, pathModelScopesSchema } from "./scoped-models.js";
import { skillSuggestionPreferencesSchema } from "./skill-suggestions.js";
import { magicKeywordSchema, magicKeywordsSettingSchema, MAGIC_KEYWORDS_MAX } from "./magic-keywords.js";
import { DEFAULT_AGENT_PROFILE_SETTING_VALUES } from "./agent-profiles.js";
import {
  VOICE_LANGUAGE_SYSTEM,
  voiceDictationEngineSchema,
  voiceLanguageTagSchema,
  voiceLocalModelPathSchema,
} from "./voiceInput.js";
import {
  designedVoiceIdSchema,
  kokoroVoiceNameSchema,
  maya2LanguageSchema,
  maya2VoiceNameSchema,
  speechDeliveryControlSchema,
  voiceProfileIdSchema,
} from "./localSpeech.js";
import {
  DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE,
  embeddedBrowserViewportPreferenceSchema,
} from "./browser-use/command-metadata.js";
import { isKnownRemoteResourcePackageId } from "./remoteResourcePackages.js";
import { wslUserSchema } from "./wslUserValidation.js";
import { orvletVisionResidencyModeSchema } from "./orvlet-engine-vision-residency.js";
import { orvletEnginePresetsSchema } from "./orvlet-engine-runtime.js";
import { orvletRerankModelSchema } from "./orvlet-engine-relevance.js";
import { orvletBertTaskModelSchema } from "./orvlet-engine-bert-tasks.js";
import { orvletT5TaskModelSchema } from "./orvlet-engine-t5-tasks.js";
import { linkPreviewDomainListSchema, linkPreviewModeSchema } from "./linkPreview.js";
import { selectedTextAiActionsSchema } from "./selected-text-ai-actions.js";
import { DEFAULT_QUICK_QUOTE_SURFACES, quickQuoteSurfacesSchema } from "./quick-quote.js";
import { MAX_BROWSER_LINK_ROUTING_HOSTS } from "./browserLinkRouting.js";
import { BROWSER_SITE_PERMISSIONS, MAX_BROWSER_PERMISSION_SITES } from "./browserSitePermissions.js";

const browserLinkRoutingModeSchema = z.enum(["system", "built-in"]);
/** Links and HTML files other apps hand to Orvlet when it is the default web browser (specs/default-web-browser.md). */
const externalWebLinkModeSchema = z.enum(["tab", "task"]);
const browserLinkHostChoiceSchema = z.enum(["built-in", "system"]);
const browserLinkRoutingHostsSchema = z
  .record(z.string().trim().toLowerCase().min(1).max(300), browserLinkHostChoiceSchema)
  .refine((hosts) => Object.keys(hosts).length <= MAX_BROWSER_LINK_ROUTING_HOSTS, {
    message: `At most ${MAX_BROWSER_LINK_ROUTING_HOSTS} hosts are remembered.`,
  });
const browserSitePermissionSettingSchema = z.enum(["allow", "block"]).optional();
const browserSitePermissionEntriesSchema = z
  .object({
    "clipboard-read": browserSitePermissionSettingSchema,
    "clipboard-sanitized-write": browserSitePermissionSettingSchema,
    fullscreen: browserSitePermissionSettingSchema,
    pointerLock: browserSitePermissionSettingSchema,
    keyboardLock: browserSitePermissionSettingSchema,
    media: browserSitePermissionSettingSchema,
    geolocation: browserSitePermissionSettingSchema,
  } satisfies Record<(typeof BROWSER_SITE_PERMISSIONS)[number], unknown>)
  .strict();
const browserSitePermissionsSchema = z
  .record(z.string().regex(/^https?:\/\/[^/\s]+$/u).max(300), browserSitePermissionEntriesSchema)
  .refine((sites) => Object.keys(sites).length <= MAX_BROWSER_PERMISSION_SITES, {
    message: `At most ${MAX_BROWSER_PERMISSION_SITES} sites have permission settings.`,
  });
const keepRunningIdleMinutesSchema = z.union([z.literal(10), z.literal(30), z.literal(120), z.literal(480)]);
import {
  notificationPreferencesPatchSchema,
  notificationPreferencesSchema,
} from "./notification-preferences.js";
import {
  transcriptNoticePreferencesPatchSchema,
  transcriptNoticePreferencesSchema,
} from "./transcript-notice-preferences.js";
import { timeAndFocusPatchSchema, timeAndFocusSchema } from "./time-and-focus.js";
import {
  appearancePreferencesPatchSchema,
  appearancePreferencesSchema,
} from "./appearance-preferences.js";
import { trustedContactSettingSchema } from "./trusted-contact.js";
import { normalizeTrustedOrigins } from "./trustedOrigins.js";

/** Row 3023: the facts the user saved in the adaptive first-run setup (local only, never uploaded). */
const onboardingProfileSchema = z.object({
  version: z.literal(1),
  savedAt: z.number().int().nonnegative(),
  declinedSources: z.array(z.string().trim().min(1).max(40)).max(10),
  facts: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(40),
        label: z.string().trim().min(1).max(80),
        value: z.string().trim().max(400),
        source: z.string().trim().min(1).max(40),
        edited: z.boolean().optional(),
      }),
    )
    .max(40),
});


/** Exported for use; exporting it separately shortens the onboarding recalled-settings test. */
const appSettingsOccupationSchema = z.enum([
  "office",
  "developer",
  "independent",
  "infrastructure",
  "product",
  "design",
  "student",
  "creator",
  "operations",
  "marketing",
  "finance",
  "accounting",
  "legal",
  "other",
]);
/** Prompt suggestions (specs/prompt-suggestions.md); each field read on its own. */
export const promptSuggestionSettingsSchema = z
  .object({
    projectFiles: z.boolean().optional().catch(undefined),
    connectedApps: z.boolean().optional().catch(undefined),
    webPages: z.boolean().optional().catch(undefined),
    nextPrompt: z.boolean().optional().catch(undefined),
    nextPromptCloud: z.boolean().optional().catch(undefined),
  })
  .strip();

export const appSettingsOccupationEnum = appSettingsOccupationSchema;

/**
 * Desktop leader key (specs/keyboard-navigation.md, row 1663): `key` null or absent is off. Bindings
 * map one character to a command id; the renderer drops unknown commands and characters.
 */
export const shortcutLeaderSettingsSchema = z
  .object({
    key: z.string().max(64).nullable().optional().catch(undefined),
    bindings: z.record(z.string().max(8), z.string().max(64)).optional().catch(undefined),
  })
  .strip();

const nonEmptyStringSchema = z.string().trim().min(1);

export const localeSchema = z.enum(["zh-CN", "en-US"]).transform(() => "en-US" as const);
const localePreferenceSchema = z.enum(["system", "zh-CN", "en-US"]).transform(() => "en-US" as const);
const themePreferenceSchema = z.enum(["system", "orvlet-light", "orvlet-dim", "orvlet-dark"]);
const orvletInteractionBehaviorSchema = z.enum(["queue", "guide"]);
// specs/transcript-views.md
const transcriptViewSchema = z.enum(["normal", "verbose", "summary", "thinking"]);
const reasoningDisplaySchema = z.enum(["expanded", "collapsed", "hidden"]);
const electronReleaseChannelSchema = z.enum(["stable", "preview"]);
const desktopZoomLevelSchema = z.number().int().min(-3).max(5);
const desktopWindowSizeSchema = z.object({
  width: z.number().int().min(480),
  height: z.number().int().min(640),
  maximized: z.boolean(),
  // Last normal position (specs/native-desktop-edges.md, "Window placement"); absent in older profiles.
  x: z.number().int().optional(),
  y: z.number().int().optional(),
});
export const postUpdateReleaseNotesPayloadSchema = z.object({
  version: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  markdown: nonEmptyStringSchema,
  releaseDate: nonEmptyStringSchema.optional(),
  releaseNotesByLocale: z
    .partialRecord(
      z.enum(["zh-CN", "en-US"]),
      z.object({ title: nonEmptyStringSchema, markdown: nonEmptyStringSchema }),
    )
    .optional(),
});

// Retired update-client fields: still parsed so existing settings files stay valid, but no longer
// defaulted, so a settings write never adds them to a profile that did not already contain them.
const skippedElectronUpdateVersionsSchema = z
  .partialRecord(electronReleaseChannelSchema, nonEmptyStringSchema)
  .optional();

const absoluteWorkspaceFolderSchema = nonEmptyStringSchema.refine(
  (workspaceFolder) =>
    workspaceFolder.startsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(workspaceFolder) ||
    workspaceFolder.startsWith("\\\\"),
  "Workspace folder must be an absolute path.",
);

const remoteWorkspaceSshTargetSchema = z.object({
  kind: z.literal("ssh"),
  host: nonEmptyStringSchema,
  port: z.number().int().positive().max(65535).optional(),
  username: nonEmptyStringSchema,
  sshConfigAlias: nonEmptyStringSchema.optional(),
  privateKeyPath: z.string().optional(),
  jumpHosts: z
    .array(
      z.object({
        host: nonEmptyStringSchema,
        port: z.number().int().positive().max(65535).optional(),
        username: nonEmptyStringSchema,
        privateKeyPath: z.string().optional(),
      }),
    )
    .max(8)
    .optional(),
  worktreeFolder: z.string().optional().transform((value) => normalizeSshWorktreeFolder(value)).optional(),
  // Saved targets from builds with the retired remote-download install mode still parse: the
  // key is no longer declared, so its value is dropped and the rest of the entry is kept.
  resourcePackages: z
    .object({
      selectedPackageIds: z.array(z.string().refine(isKnownRemoteResourcePackageId)).optional(),
    })
    .optional(),
  passwordCredentialKey: nonEmptyStringSchema.optional(),
  privateKeyPassphraseCredentialKey: nonEmptyStringSchema.optional(),
});

const remoteWorkspaceTargetSchema = z.discriminatedUnion("kind", [
  remoteWorkspaceSshTargetSchema,
  z.object({
    kind: z.literal("wsl"),
    distro: z.string().optional(),
    // Legacy history can be used directly as settings for the WSL user; it must be shared with the connection entry to prevent corrupting identity/the diary after a UI reload.
    user: wslUserSchema.optional(),
  }),
  z.object({
    kind: z.literal("docker"),
    container: nonEmptyStringSchema,
  }),
  z.object({
    kind: z.literal("devcontainer"),
    workspaceFolder: absoluteWorkspaceFolderSchema,
    sshTarget: remoteWorkspaceSshTargetSchema.optional(),
  }),
]);

// Project pin/archive/icon (row 3039). An image icon is a small data URL (a 64px PNG or JPEG is a few KB);
// the cap keeps one project from bloating the settings file.
const PROJECT_ICON_IMAGE_MAX_CHARS = 24_000;
const projectIconSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("emoji"), value: z.string().trim().min(1).max(16) }),
  z.object({
    kind: z.literal("monogram"),
    color: z.string().trim().regex(/^[a-z]{3,12}$/u),
    text: z.string().trim().min(1).max(2).optional(),
  }),
  z.object({
    kind: z.literal("image"),
    dataUrl: z
      .string()
      .max(PROJECT_ICON_IMAGE_MAX_CHARS)
      .regex(/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/u),
  }),
]);
const projectPrefsEntrySchema = z.object({
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  icon: projectIconSchema.optional().catch(undefined),
});

const appWorkspaceSessionEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("local"),
    workspacePath: nonEmptyStringSchema,
    workspacePurpose: z.enum(["project", "conversation"]).default("project"),
  }),
  z.object({
    kind: z.literal("remote"),
    workspacePath: nonEmptyStringSchema,
    localWorkspacePath: nonEmptyStringSchema.optional(),
    workspaceIdentity: nonEmptyStringSchema.optional(),
    target: remoteWorkspaceTargetSchema,
    lastOpenedAt: z.number().int().nonnegative(),
    lastConnectionStatus: z.enum(["connected", "failed"]),
    lastConnectionError: z.string().optional(),
  }),
]);

const orvletEndpointOriginSchema = z.preprocess((value) => {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return trimmed;
  } catch {
    return undefined;
  }
}, z.string().optional());

function sanitizeOrvletEndpointOrigin(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("orvletEndpointOrigin" in raw)) {
    return value;
  }
  const parsed = orvletEndpointOriginSchema.safeParse(raw.orvletEndpointOrigin);
  if (parsed.success && typeof parsed.data === "string") {
    return { ...raw, orvletEndpointOrigin: parsed.data };
  }
  const { orvletEndpointOrigin: _orvletEndpointOrigin, ...next } = raw;
  // The retired endpoint override is kept only for compatibility; a bad value drops that key and cannot break reading the other settings.
  return next;
}

function sanitizeDesktopWindowSize(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("desktopWindowSize" in raw)) {
    return value;
  }
  const parsed = desktopWindowSizeSchema.safeParse(raw.desktopWindowSize);
  if (parsed.success) {
    return value;
  }
  const { desktopWindowSize: _desktopWindowSize, ...next } = raw;
  // Window size is not a key preference; if a bad value took part in whole-schema validation, it would cause other valid settings to fall back to defaults.
  // When reading history settings, only damaged fields are discarded; for write patches, keep strict validation to avoid continuing to produce bad data.
  return next;
}

function sanitizeEmbeddedBrowserViewportPreference(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (!("embeddedBrowserViewportPreference" in raw)) {
    return value;
  }
  const parsed = embeddedBrowserViewportPreferenceSchema.safeParse(
    raw.embeddedBrowserViewportPreference,
  );
  if (parsed.success) {
    return value;
  }
  const { embeddedBrowserViewportPreference: _embeddedBrowserViewportPreference, ...next } = raw;
  // Display preferences are not critical; damage to a single field should not cause the entire setting.json to be discarded.
  // When reading, discard the bad preference and fall back to the default value; for writes, patches still strictly reject invalid sizes and shrinking.
  return next;
}

function migrateMessageStreamShowReasoningDefault(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const raw = value as Record<string, unknown>;
  if (raw.messageStreamShowReasoningMigrationInitialized === true) {
    return value;
  }
  return {
    ...raw,
    // Background: in the old version, the default false and a user manually turning it off are saved as the same value, so they cannot be reliably distinguished.
    // This version unifies it to once enabled; after the migration marker is written, the user's explicit true/false choice is then saved.
    messageStreamShowReasoning: true,
    messageStreamShowReasoningMigrationInitialized: true,
  };
}

function migrateLegacyLocalePreference(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  const raw = value as Record<string, unknown>;
  if ("localePreference" in raw || !("locale" in raw)) {
    return value;
  }

  const parsedLocale = localeSchema.safeParse(raw.locale);
  if (!parsedLocale.success) {
    return value;
  }

  return {
    ...raw,
    // Previously setting.json only had locale, so it could not distinguish the user's explicit choice of `zh-CN` from the `default value` `zh-CN`.
    // Old layouts that have already disabled locale are treated as an explicit preference, avoiding an incorrect fallback to system after upgrade.
    localePreference: parsedLocale.data,
  };
}

const legacyRemoteWorkspaceHistoryEntrySchema = z.object({
  id: nonEmptyStringSchema,
  workspacePath: nonEmptyStringSchema,
  localWorkspacePath: nonEmptyStringSchema.optional(),
  workspaceIdentity: nonEmptyStringSchema.optional(),
  target: remoteWorkspaceTargetSchema,
  lastOpenedAt: z.number().int().nonnegative(),
  lastConnectionStatus: z.enum(["connected", "failed"]),
  lastConnectionError: z.string().optional(),
});

function stripHistoricalRemoteResourcePackages(target: unknown): unknown {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return target;
  }

  const rawTarget = target as Record<string, unknown>;
  if (rawTarget.kind !== "ssh" || !("resourcePackages" in rawTarget)) {
    return target;
  }

  const { resourcePackages: _resourcePackages, ...nextTarget } = rawTarget;
  // SSH installation is fixed to use the active resource collection; the resourcePackages history in the old setting.json is truncated,
  // at the configuration entry point, avoiding subsequent reconnects or tab restores continuing to read it.
  return nextTarget;
}

function migrateLegacyWorkspaceSession(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  const raw = value as {
    lastOpenTabs?: unknown;
    lastWorkspaceSession?: unknown;
    remoteWorkspaceHistory?: unknown;
  };
  const migrated = { ...raw } as Record<string, unknown>;
  const lastWorkspaceSession = Array.isArray(raw.lastWorkspaceSession)
    ? raw.lastWorkspaceSession
    : [];

  const hasLegacyRemoteEntries = lastWorkspaceSession.some((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return false;
    }
    return "historyId" in (entry as Record<string, unknown>);
  });

  const legacyRemoteHistory = Array.isArray(raw.remoteWorkspaceHistory)
    ? raw.remoteWorkspaceHistory
    : [];
  const legacyRemoteHistoryById = new Map(
    legacyRemoteHistory.flatMap((entry) => {
      const sanitizedEntry =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? {
              ...(entry as Record<string, unknown>),
              // older than remoteWorkspaceHistory Possibly saved the resource package ID.
              // First to choose from history and then to go schema, Avoid the misleading of the entire long-distance history.
              target: stripHistoricalRemoteResourcePackages(
                (entry as Record<string, unknown>).target,
              ),
            }
          : entry;
      const parsed = legacyRemoteWorkspaceHistoryEntrySchema.safeParse(sanitizedEntry);
      return parsed.success ? [[parsed.data.id, parsed.data] as const] : [];
    }),
  );

  const migratedWorkspaceSessionEntries: Record<string, unknown>[] =
    lastWorkspaceSession.length > 0
      ? lastWorkspaceSession.flatMap((entry): Record<string, unknown>[] => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return [];
          }

          const rawEntry = entry as Record<string, unknown>;
          if (rawEntry.kind === "local" && typeof rawEntry.workspacePath === "string") {
            return [
              {
                kind: "local",
                workspacePath: rawEntry.workspacePath,
                workspacePurpose:
                  rawEntry.workspacePurpose === "conversation" ? "conversation" : "project",
              },
            ];
          }

          if (rawEntry.kind === "remote") {
            if (typeof rawEntry.workspacePath === "string" && rawEntry.target) {
              return [
                {
                  ...rawEntry,
                  target: stripHistoricalRemoteResourcePackages(rawEntry.target),
                },
              ];
            }

            if (typeof rawEntry.historyId === "string") {
              const legacyRemoteEntry = legacyRemoteHistoryById.get(rawEntry.historyId);
              return legacyRemoteEntry
                ? [
                    {
                      kind: "remote",
                      workspacePath: legacyRemoteEntry.workspacePath,
                      ...(legacyRemoteEntry.localWorkspacePath
                        ? { localWorkspacePath: legacyRemoteEntry.localWorkspacePath }
                        : {}),
                      ...(legacyRemoteEntry.workspaceIdentity
                        ? { workspaceIdentity: legacyRemoteEntry.workspaceIdentity }
                        : {}),
                      target: stripHistoricalRemoteResourcePackages(legacyRemoteEntry.target),
                      lastOpenedAt: legacyRemoteEntry.lastOpenedAt,
                      lastConnectionStatus: legacyRemoteEntry.lastConnectionStatus,
                      ...(legacyRemoteEntry.lastConnectionError
                        ? { lastConnectionError: legacyRemoteEntry.lastConnectionError }
                        : {}),
                    },
                  ]
                : [];
            }
          }

          return [];
        })
      : [];
  const migratedLegacyLocalEntries = Array.isArray(raw.lastOpenTabs)
    ? raw.lastOpenTabs.flatMap((workspacePath) =>
        typeof workspacePath === "string"
          ? [
              {
                kind: "local" as const,
                workspacePath,
                workspacePurpose: "project" as const,
              },
            ]
          : [],
      )
    : [];
  const existingLocalWorkspacePaths = new Set(
    migratedWorkspaceSessionEntries.flatMap((entry) =>
      entry.kind === "local" && typeof entry.workspacePath === "string"
        ? [entry.workspacePath]
        : [],
    ),
  );
  const nextWorkspaceSession = [
    ...migratedWorkspaceSessionEntries,
    ...migratedLegacyLocalEntries.filter(
      (entry) => !existingLocalWorkspacePaths.has(entry.workspacePath),
    ),
  ];

  // previous setting.json I’m going to take the local session, the remote history, and the combination of the session into three places
  // If only one of them is deleted, startup recovery will end up in a situation where either `the list remains but cannot be recovered` or `remote data remains`.
  // here is schema Integration of the analysis stage lastWorkspaceSession, and to remove the old fields,
  // Ensure that all the follow-up readings are only around a single truth source.
  if (
    nextWorkspaceSession.length > 0 ||
    hasLegacyRemoteEntries ||
    Array.isArray(raw.lastOpenTabs)
  ) {
    migrated.lastWorkspaceSession = nextWorkspaceSession;
  }
  delete migrated.lastOpenTabs;
  delete migrated.remoteWorkspaceHistory;
  return migrated;
}

// Settings → Personalization (specs/personalization.md). Read field by field so one bad field never
// invalidates other settings; text is capped so the injected context stays small.
export const personalizationResponseStyleSchema = z.enum(["default", "concise", "detailed", "custom"]);
export const personalizationPreferencesSchema = z.object({
  aboutYou: z.string().max(PERSONALIZATION_TEXT_MAX_CHARS).optional().catch(undefined),
  responseStyle: personalizationResponseStyleSchema.optional().catch(undefined),
  customInstructions: z.string().max(PERSONALIZATION_TEXT_MAX_CHARS).optional().catch(undefined),
});

// Declared field schemas. Stored settings are read through `appSettingsObjectSchema` below, which
// tolerates each field separately; these strict versions detect which stored values were not usable.
const appSettingsFieldSchemas = {
  recentProjects: z.array(z.string()).default([]),
  locale: localeSchema.default("en-US"),
  // Quick Key User Cover (Language Experience) ui/src/shortcuts The entry stage is wrong schema Only the shape)
  shortcutBindings: z.record(z.string(), z.array(z.string())).optional(),
  localePreference: localePreferenceSchema.default("en-US"),
  // An unknown stored value is dropped (follow the system) instead of invalidating every setting.
  themePreference: themePreferenceSchema.optional().catch(undefined),
  // specs/themes.md: opt-in System Dark → Dim; absent or invalid reads as off (false).
  preferDimForSystemDark: z.boolean().optional().catch(undefined),
  terminalInheritSystemProfile: z.boolean().default(true),
  // specs/persistent-terminals.md: off by default; an unusable stored value reads as off.
  terminalKeepRunningAfterQuit: z.boolean().optional().catch(undefined),
  // specs/image-attachment-guard.md: 1568 px unless "original"; an unusable stored value reads as the default.
  imageAttachmentMaxEdge: z.enum(["default", "original"]).optional().catch(undefined),
  // specs/model-request-retries.md: an unusable stored value reads as retries on.
  modelRequestRetriesDisabled: z.boolean().optional().catch(undefined),
  // specs/image-attachment-guard.md: largest attached image in MB (1-100, 10 unless set); an unusable stored value reads as the default.
  imageAttachmentMaxMb: z.number().int().min(1).max(100).optional().catch(undefined),
  titleInstructions: z.string().max(500).optional().catch(undefined),
  projectSettingOverrides: z.record(z.string().max(1024), z.strictObject({ imageAttachmentMaxMb: z.number().int().min(1).max(100).optional(), titleInstructions: z.string().max(500).optional() })).optional().catch(undefined),
  // specs/terminal-replay-modes.md: recorded output after a restart is on unless turned off.
  terminalReplayAfterRestart: z.boolean().optional().catch(undefined),
  // specs/herd.md, "Persistent agent panes": a sub-option of the above, off by default.
  herdKeepAgentsRunning: z.boolean().optional().catch(undefined),
  // specs/terminal-workbench.md: shell integration is on unless turned off; fix suggestions are opt-in.
  terminalShellIntegration: z.boolean().optional().catch(undefined),
  terminalShellProfiles: terminalShellProfilesSettingSchema.catch(undefined),
  // specs/terminal-runtime-upgrades.md: configurable interactive shell and close confirmation.
  terminalShellPreference: terminalShellPreferenceSchema.optional().catch(undefined),
  confirmCloseRunningTerminal: z.boolean().optional().catch(undefined),
  terminalSuggestFixes: z.boolean().optional().catch(undefined),
  // specs/verified-repair-memory.md: opt-in.
  verifiedRepairMemoryEnabled: z.boolean().optional().catch(undefined),
  // specs/prompt-presets.md: a damaged value reads as no presets, never a settings failure.
  promptPresets: promptPresetsSettingSchema.optional().catch(undefined),
  // specs/model-picker-visibility.md: a damaged value reads as nothing hidden or pinned.
  modelPickerVisibility: modelPickerVisibilitySettingSchema.optional().catch(undefined),
  // specs/session-recap.md: on unless false.
  sessionRecapAuto: z.boolean().optional().catch(undefined),
  terminalFontFamily: nonEmptyStringSchema.optional(),
  // specs/predictive-local-echo.md: echo typing locally over SSH unless turned off (row 2390).
  terminalPredictiveEcho: z.boolean().optional().catch(undefined),
  // specs/terminal-settings-import.md: font size, theme and tab bindings imported from another terminal.
  terminalFontSize: z.number().min(6).max(72).optional().catch(undefined),
  terminalTheme: z.record(z.string(), z.string()).optional().catch(undefined),
  terminalKeybindings: z.record(z.string(), z.string().max(64)).optional().catch(undefined),
  httpProxy: nonEmptyStringSchema.optional(),
  httpProxyNoProxy: nonEmptyStringSchema.optional(),
  httpProxyCaCertPath: nonEmptyStringSchema.optional(),
  /** A Hugging Face mirror for model file downloads (https://host[/prefix]); the engine verifies every file against the hub's hashes (row 2464). */
  huggingFaceMirror: nonEmptyStringSchema.optional(),
  // specs/network-proxy.md: system proxy, PAC, WPAD and SOCKS5; all off unless set.
  httpProxyFollowSystem: z.boolean().optional().catch(undefined),
  httpProxyPacUrl: nonEmptyStringSchema.optional(),
  httpProxyWpad: z.boolean().optional().catch(undefined),
  httpProxySocks5: nonEmptyStringSchema.optional(),
  // Settings → Model library → Models folder (specs/orvlet-engine.md); empty means {dataRoot}/models.
  orvletModelsDirectory: z.string().trim().max(4096).optional().catch(undefined),
  orvletModelLibraryFolders: modelLibraryFoldersSchema.default([]),
  orvletEngineMemoryLimitBytes: orvletEngineMemoryLimitBytesSchema.optional().catch(undefined),
  orvletEngineCacheLimitBytes: orvletEngineCacheLimitBytesSchema.optional().catch(undefined),
  orvletEngineWiredLimitBytes: orvletEngineWiredLimitBytesSchema.optional().catch(undefined),
  // Settings → Model library → Engine: the free-memory margin the model router keeps before a new
  // load, unloading the least recently used models first (row 2544). Absent means off.
  orvletEngineFreeMemoryMarginBytes: orvletEngineFreeMemoryMarginBytesSchema.optional().catch(undefined),
  orvletEngineBackgroundResponseTTLSeconds: z.number().int().min(60).max(604_800).optional().catch(undefined),
  orvletEnginePowerMode: z.enum(["performance", "balanced", "quiet"]).optional().catch("balanced"),
  // The first-install setup profile (row 2432): chat only, or chat plus the optional training
  // components. Absent reads as chat only; training can be added later in Settings → Train.
  orvletSetupProfile: z.enum(["chat", "chat-training"]).optional().catch(undefined),
  onboardingProfile: onboardingProfileSchema.optional().catch(undefined),
  // Settings → Model library → Engine → Metal GPU capture (specs/orvlet-engine-power-and-diagnostics.md):
  // off unless turned on; the trace folder has no default.
  orvletEngineGpuCapture: z.boolean().optional().catch(undefined),
  orvletEngineGpuCaptureDirectory: z.string().trim().max(4096).optional().catch(undefined),
  // Settings → Model library → Use for embeddings (specs/orvlet-engine.md, "Embeddings"); absent means none.
  orvletEmbeddingModel: z.string().trim().min(1).max(2048).optional().catch(undefined),
  orvletRerankModel: orvletRerankModelSchema.optional().catch(undefined),
  orvletBertTaskModel: orvletBertTaskModelSchema.optional().catch(undefined),
  orvletT5TaskModel: orvletT5TaskModelSchema.optional().catch(undefined),
  // Local model snapshots are opt-in and temporary chats never qualify (specs/orvlet-engine-cache-and-reasoning.md).
  orvletAutomaticPromptCachePersistence: z.boolean().default(false).catch(false),
  orvletAutomaticPromptCacheMaxGB: z.number().int().min(1).max(16).optional().catch(undefined),
  // specs/orvlet-engine-server-hardening.md: off unless an absolute file path is stored; an unusable value reads as off.
  orvletEngineMetricsFile: z.string().max(4096).optional().catch(undefined),
  // Live image resolution (specs/orvlet-engine-vision.md, row 2637): 256 x 256 up to 4 megapixels; an unusable value reads as the default.
  orvletEngineImageMaxPixels: z.number().int().min(65_536).max(4_194_304).optional().catch(undefined),
  // Compaction with progress and one retry on a context refusal (specs/orvlet-engine.md, row 2638): off until turned on.
  orvletEngineApiCompaction: z.boolean().default(false).catch(false),
  // Server-run web research for API chat requests (specs/orvlet-engine.md, row 2021): off until turned
  // on, and unavailable without the search provider's URL.
  orvletEngineApiResearch: z.boolean().default(false).catch(false),
  orvletEngineApiResearchProvider: z.string().trim().max(64).optional().catch(undefined),
  orvletEngineApiResearchEndpoint: z.string().trim().max(2048).optional().catch(undefined),
  // Browser origins allowed to call the local API with the key (row 2375); anything invalid is dropped.
  orvletEngineTrustedOrigins: z.preprocess(normalizeTrustedOrigins, z.array(z.string()).max(20)).optional().catch(undefined),
  // Engine-wide default thinking budget (row 3085); an unusable value reads as no cap, other settings untouched.
  orvletEngineDefaultThinkingBudget: z.number().int().min(1).max(1_048_576).optional().catch(undefined),
  // Row 2765: local-only idle draft-head training on user session outputs; enabled by default (opt-out).
  orvletEngineDraftHeadSelfTraining: z.boolean().default(true).catch(true),
  orvletEngineW4a8Prefill: z.boolean().default(false).catch(false),
  orvletEngineVisionResidency: orvletVisionResidencyModeSchema.default("autoTightFit").catch("autoTightFit"),
  // Contention-gated hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md).
  orvletEngineHybridAcceleration: z
    .preprocess(normalizeOrvletHybridAccelerationPreferences, orvletHybridAccelerationPreferencesSchema)
    .default(DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES)
    .catch(DEFAULT_ORVLET_HYBRID_ACCELERATION_PREFERENCES),
  // Sealed cold snapshots are opt-in (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots").
  orvletPromptCacheEncryption: z.boolean().default(false).catch(false),
  // Half-size recurrent-state checkpoints for hybrid models (row 2531); off keeps float32.
  orvletRecurrentStateBF16: z.boolean().default(false).catch(false),
  // Row 2533: row-cache size in MiB for a streamed n-gram embedding table; 0 loads the whole table. Absent is 64 MiB.
  orvletEnginePleRowCacheMiB: z.number().int().min(0).max(1_048_576).optional().catch(undefined),
  // Desktop notifications for memory-lease broker events (row 2699); on unless turned off, routine
  // events (drain, unload, expired reattach) only when included.
  orvletEngineBrokerNotifications: z.boolean().default(true).catch(true),
  orvletEngineBrokerNotificationsIncludeRoutine: z.boolean().default(false).catch(false),
  // Settings → Local models → Presets (specs/orvlet-engine-runtime-parity.md); absent means none.
  orvletEnginePresets: orvletEnginePresetsSchema.optional().catch(undefined),
  // Settings → Model library → Use for images (specs/orvlet-engine-images.md); absent means none.
  orvletImageModel: z.string().trim().min(1).max(2048).optional().catch(undefined),
  embeddedBrowserAllowInsecureCertificates: z.boolean().default(false),
  embeddedBrowserViewportPreference: embeddedBrowserViewportPreferenceSchema.default(
    DEFAULT_EMBEDDED_BROWSER_VIEWPORT_PREFERENCE,
  ),
  // Per-project shared browser profile (specs/browser-use.md, "Browser profiles").
  embeddedBrowserSharedProfileProjects: z.array(z.string().trim().min(1).max(4096)).max(500).default([]),
  browserUseChromeEnabled: z.boolean().default(false),
  // Opening links from conversations (specs/browser-use.md).
  browserLinkRouting: browserLinkRoutingModeSchema.default("system"),
  externalWebLinkMode: externalWebLinkModeSchema.default("tab"),
  browserLinkRoutingHosts: browserLinkRoutingHostsSchema.default({}),
  browserSitePermissions: browserSitePermissionsSchema.default({}),
  // Browser memory (specs/browser-memory.md).
  browserMemoryEnabled: z.boolean().default(false),
  browserMemorySites: z.array(z.string().trim().min(1).max(512)).max(200).default([]),
  browserMemoryRetentionDays: z.number().int().min(1).max(90).default(30),
  // Chronicle, local screen memory (specs/chronicle-screen-memory.md).
  chronicleEnabled: z.boolean().default(false),
  chronicleIntervalSeconds: z.number().int().min(30).max(600).default(60),
  chronicleRetentionDays: z.number().int().min(1).max(30).default(7),
  chronicleExcludedApps: z.array(z.string().trim().min(1).max(256)).max(100).default([]),
  chronicleRecordBrowsers: z.boolean().default(false),
  // Retired Computer Use preference: still parsed so stored profiles load unchanged; nothing reads it for behavior.
  computerUseComposerEntryHidden: z.boolean().default(true),
  // Computer Use (specs/computer-use.md): off until the user turns it on.
  computerUseEnabled: z.boolean().default(false),
  computerUseAllowedApps: z.array(z.string().trim().min(1).max(256)).max(200).default([]),
  // Read-only apps (specs/computer-use.md, row 900): looked at without asking, never driven.
  computerUseReadOnlyApps: z.array(z.string().trim().min(1).max(256)).max(200).default([]),
  // Denied apps (specs/computer-use.md, row 1784): never looked at or driven, rejected without asking.
  computerUseDeniedApps: z.array(z.string().trim().min(1).max(256)).max(200).default([]),
  // "Unhide apps when finished" (specs/computer-use.md, row 1885): on restores the apps foreground control hid.
  computerUseUnhideApps: z.boolean().default(true),
  // Apple data connectors (specs/apple-connectors.md): none until the user turns one on. Unknown ids are kept.
  appleConnectorsEnabled: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  // Voice input (specs/voice-input.md): the Mac's language and punctuation on until changed.
  voiceLanguage: voiceLanguageTagSchema.default(VOICE_LANGUAGE_SYSTEM).catch(VOICE_LANGUAGE_SYSTEM),
  voiceInsertPunctuation: z.boolean().default(true),
  // Dictation transcribes live on this Mac unless the user picks the Orvlet Engine; an unknown value is dropped.
  voiceDictationEngine: voiceDictationEngineSchema.optional().catch(undefined),
  // Local Whisper and Silero VAD model folders (specs/voice-silero-whisper-v153-row1124.md); an invalid value is dropped.
  voiceWhisperModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  voiceSileroVadModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  // Voice conversation mode (specs/voice-conversation.md): approvals by voice and the wake word stay off until turned on.
  voiceConversationApprovals: z.boolean().default(false).catch(false),
  voiceWakeWordEnabled: z.boolean().default(false).catch(false),
  // Dictation and voice-mode text drop "um"/"uh" filler words unless turned off (specs/voice-input.md).
  voiceRemoveFillerWords: z.boolean().default(true).catch(true),
  // Hold the mouse button in any text field to dictate into it stays off until turned on (specs/voice-hold-to-dictate-row2674.md).
  voiceHoldToDictate: z.boolean().default(false).catch(false),
  // A system-wide shortcut that starts or stops voice mode stays off until turned on (specs/voice-conversation.md).
  voiceModeGlobalShortcutEnabled: z.boolean().default(false).catch(false),
  voiceModeGlobalShortcut: z.string().trim().min(1).max(64).optional().catch(undefined),
  // Dictate into any app with a system-wide shortcut stays off until turned on (specs/global-transcription-hotkey.md).
  globalDictationShortcutEnabled: z.boolean().default(false).catch(false),
  globalDictationShortcut: z.string().trim().min(1).max(64).optional().catch(undefined),
  // Voice mode may attach the window in front when an utterance asks about the screen (specs/voice-screen-context.md).
  voiceScreenContextEnabled: z.boolean().default(false).catch(false),
  // Opt-in Core Audio hardware voice processing / AEC (specs/voice-input.md, specs/voice-conversation.md).
  voiceProcessingEnabled: z.boolean().default(false).catch(false),
  // A Touch ID gate in front of the user's SSH agent stays off until turned on (specs/touch-id-ssh-auth.md).
  sshTouchIdAgentEnabled: z.boolean().default(false).catch(false),
  // Every key needs Touch ID unless the user chose only some (specs/touch-id-ssh-auth.md, "Which keys").
  sshTouchIdAgentKeyScope: z.enum(["all", "selected"]).default("all").catch("all"),
  sshTouchIdAgentKeys: z
    .array(z.string().regex(SSH_KEY_FINGERPRINT_PATTERN))
    .max(SSH_TOUCH_ID_MAX_SELECTED_KEYS)
    .default([])
    .catch([]),
  // Read aloud with an Orvlet Engine voice (specs/task-quick-actions.md §7); absent means the system voice.
  readAloudEngineVoice: z.string().trim().min(1).max(256).optional().catch(undefined),
  readAloudEnginePitch: z.number().int().min(-12).max(12).optional().catch(undefined),
  // Opt-in Apple Personal Voice inclusion (specs/neural-voice-synthesis.md); off by default.
  readAloudAllowPersonalVoice: z.boolean().default(false).catch(false),
  // Neural speech (specs/neural-voice-synthesis.md): invalid stored values are dropped, never remapped.
  readAloudVoiceSource: z.enum(["system", "neural", "kokoro", "maya2", "voiceProfile", "designedVoice", "voxcpm2", "zonos2", "fish-s2-pro"]).optional().catch(undefined),
  // Local speech routes (specs/local-speech-routes.md, "Desktop"): invalid stored values are dropped.
  readAloudKokoroVoice: kokoroVoiceNameSchema.optional().catch(undefined),
  readAloudMaya2Voice: maya2VoiceNameSchema.optional().catch(undefined),
  readAloudMaya2Language: maya2LanguageSchema.optional().catch(undefined),
  readAloudVoiceProfileId: voiceProfileIdSchema.optional().catch(undefined),
  readAloudDesignedVoiceId: designedVoiceIdSchema.optional().catch(undefined),
  localSpeechPython: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechKokoroModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechSenseVoiceModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechGraniteSpeech5ModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechPhonon2ModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechMing3AsrModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechCloneModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechVoiceDesignModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechMaya2ModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechModelsDirectory: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechVoxcpm2ModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechIndexTtsModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechIndexTts2ModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechZonos2ModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  localSpeechFishS2ProModelPath: voiceLocalModelPathSchema.optional().catch(undefined),
  // Local speech output guards (specs/local-speech-output-guards-row-2024.md): off until chosen.
  speechOutputGuardsEnabled: z.boolean().default(false).catch(false),
  speechOutputSilenceDbfs: z.number().min(-90).max(-6).optional().catch(undefined),
  speechOutputSilenceMs: z.number().int().min(50).max(5_000).optional().catch(undefined),
  speechOutputShortReplyRatio: z.number().min(0.1).max(1).optional().catch(undefined),
  speechOutputPitchJumpSemitones: z.number().min(1).max(24).optional().catch(undefined),
  speechOutputMaxRedraws: z.number().int().min(0).max(5).optional().catch(undefined),
  speechOutputRedrawBudgetMs: z.number().int().min(500).max(60_000).optional().catch(undefined),
  speechOutputAllowedControls: z.array(speechDeliveryControlSchema).max(24).optional().catch(undefined),
  readAloudNeuralVoice: neuralSpeechVoiceIdSchema.optional().catch(undefined),
  readAloudNeuralEmotion: neuralSpeechEmotionSchema.optional().catch(undefined),
  taskAutoArchiveEnabled: z.boolean().default(false),
  taskAutoArchiveOlderThanDays: z.number().int().positive().max(365).default(7),
  keepAwakeWhileRunning: z.boolean().default(false),
  // specs/desktop-windows.md §5: ask before quitting or closing the last window while tasks run; on by default.
  confirmQuitWhileRunning: z.boolean().default(true).catch(true),
  // Quick Entry (specs/desktop-windows.md): off until the user turns it on; a bad shortcut is dropped.
  quickEntryEnabled: z.boolean().default(false),
  quickEntryShortcut: z.string().trim().min(1).max(64).optional().catch(undefined),
  /** `/command` ask presets of the Quick Entry panel (row 2451). */
  quickEntryPresets: z.array(quickEntryPresetSchema).max(QUICK_ENTRY_MAX_PRESETS).optional().catch(undefined),
  appshotEnabled: z.boolean().default(false),
  appshotShortcut: z.string().trim().min(1).max(64).optional().catch(undefined),
  /** Row 3151 (specs/appshots.md): captures also attach the window's accessibility text. Default off. */
  appshotIncludeAppText: z.boolean().default(false),
  // Dock icon choice (specs/dock-icon-customization.md): an unknown stored value falls back to default.
  dockIcon: z.enum(DOCK_ICON_STYLES).optional().catch(undefined),
  sendToOrvletServices: z.boolean().default(false),
  selectedTextAiActions: selectedTextAiActionsSchema.default([]).catch([]),
  // Quick-quote toolbar surfaces (specs/quick-quote-toolbar.md): all three on by default; a stored
  // unknown value falls back to all of them rather than silently disabling the feature.
  quickQuoteSurfaces: quickQuoteSurfacesSchema
    .default([...DEFAULT_QUICK_QUOTE_SURFACES])
    .catch([...DEFAULT_QUICK_QUOTE_SURFACES]),
  // Document templates the user saved (specs/document-template-gallery.md); an invalid list is dropped.
  documentTemplates: customDocumentTemplatesSchema.optional().catch(undefined),
  // Hardware keypad (specs/hardware-keypad-adapter.md): off by default; an invalid list is dropped.
  hardwareKeypadEnabled: z.boolean().default(false),
  // Companion pet overlay (specs/companion-pet-overlay.md): off by default.
  companionPetEnabled: z.boolean().default(false),
  // Layout switch (specs/ui-redesign.md, row X-1): classic until phase 3; an invalid value reads as classic.
  uiLayout: z.enum(["classic", "new"]).default("classic").catch("classic"),
  scheduledWakes: z.array(z.number().int().positive()).max(50).optional().catch(undefined),
  bleBuddyEnabled: z.boolean().default(false),
  bleBuddyDeviceId: z.string().uuid().optional().catch(undefined),
  companionPet: z.enum(COMPANION_PETS).optional().catch(undefined),
  hardwareKeypadBindings: keypadBindingsSchema.optional().catch(undefined),
  desktopZoomLevel: desktopZoomLevelSchema.optional(),
  desktopWindowSize: desktopWindowSizeSchema.optional(),
  desktopTaskWindows: z.preprocess(recoverTaskWindowDescriptors, taskWindowDescriptorsSchema).optional(),
  desktopMainWindows: z.preprocess(recoverMainWindowDescriptors, mainWindowDescriptorsSchema).optional(),
  desktopChromiumHardwareAccelerationEnabled: z.boolean().default(true),
  // macOS menu bar extra (specs/native-desktop-edges.md); off until the user turns it on.
  showInMenuBar: z.boolean().default(false),
  hapticFeedback: z.boolean().default(true),
  timeSensitiveApprovalAlerts: z.boolean().default(false),
  // herdr integration (specs/herdr-integration.md): off until the user turns it on.
  herdrIntegration: z.boolean().default(false),
  // Herd socket API for scripts and agents (specs/herd.md): off until the user turns it on.
  herdSocketApi: z.boolean().default(false),
  // herdr-compatible report socket (specs/herd.md): off until the user turns it on.
  herdSocketHerdrReports: z.boolean().default(false),
  // Link preview cards (specs/link-previews.md): off until the user turns them on.
  linkPreviewMode: linkPreviewModeSchema.default("off").catch("off"),
  linkPreviewAllowedDomains: linkPreviewDomainListSchema.default([]).catch([]),
  // Kept Orvlet Engine (specs/persistent-provider-hosts.md): off until the user turns it on.
  orvletEngineKeepRunning: z.boolean().default(false),
  externalAgentsKeepRunning: z.boolean().default(false),
  orvletEngineKeepRunningIdleMinutes: keepRunningIdleMinutesSchema.default(30).catch(30),
  // Model runtime preference (specs/model-library-multi-hub.md, row 2668): MLX serves Apple Silicon models by default.
  orvletModelRuntimePreference: z.enum(["mlx", "gguf"]).default("mlx").catch("mlx"),
  messageStreamShowReasoning: z.boolean().default(true),
  messageStreamShowReasoningMigrationInitialized: z.boolean().default(true),
  messageStreamShowTodos: z.boolean().default(false),
  toolGroupingExploreEnabled: z.boolean().default(true),
  toolGroupingTerminalEnabled: z.boolean().default(true),
  toolGroupingChangesEnabled: z.boolean().default(false),
  orvletInteractionBehavior: orvletInteractionBehaviorSchema.default("queue"),
  composerPlainText: z.boolean().default(false),
  // Send mode "Enter sends; ⌘/Ctrl+Enter only for multiline drafts" (specs/conversation-actions.md "Send shortcut").
  composerModEnterForMultiline: z.boolean().default(false),
  shortcutRulesText: z.string().max(65_536).optional(),
  // Default mode of a new @file mention (specs/file-mention-modes.md); an invalid value falls back to path only.
  fileMentionDefaultMode: z.enum(["path", "contents", "summary"]).default("path").catch("path"),
  composerEmojiShortcodes: z.boolean().default(true).catch(true),
  orvletSendNowMode: z.enum(["interrupt", "join"]).default("interrupt").catch("interrupt"),
  transcriptViewDefault: transcriptViewSchema.default("normal").catch("normal"),
  // Absent keeps the legacy switch's meaning; an invalid value reads as absent.
  reasoningDisplay: reasoningDisplaySchema.optional().catch(undefined),
  // On by default (owner decision 2026-10-20, row 1622); a stored value (true or false) is kept.
  askUserQuestionAutoResolutionEnabled: z.boolean().default(true),
  workspaceLookaside: workspaceLookasideSettingsSchema.default({}),
  modelIoFullRetentionEnabled: z.boolean().default(false),
  autoCompactThresholdPercent: autoCompactThresholdPercentSchema.default(DEFAULT_AUTO_COMPACT_THRESHOLD_PERCENT),
  // specs/model-context-compaction.md "Compaction strategy"; an invalid value reads as the default.
  autoCompactStrategy: autoCompactStrategySchema.default(DEFAULT_AUTO_COMPACT_STRATEGY).catch(DEFAULT_AUTO_COMPACT_STRATEGY),
  // specs/compact-prompt-profiles-and-state-handoff.md (row #3280); default frontier-full.
  systemPromptProfile: systemPromptProfileIdSchema.default("frontier-full").catch("frontier-full"),
  // Absent (or invalid) means no attached-file budget.
  attachmentTokenBudget: attachmentTokenBudgetSchema.optional().catch(undefined),
  contextHandoffMaxChars: contextHandoffMaxCharsSchema.optional().catch(undefined),
  // specs/prompt-cache-idle.md; absent or invalid means off.
  idleCacheCompaction: idleCacheCompactionPreferenceSchema.optional().catch(undefined),
  nativeSearchEnhancementsEnabled: z.boolean().default(true),
  experimentalWorkspaceTools: z.boolean().default(false),
  onboardingOccupation: appSettingsOccupationSchema.nullish(),
  proactiveSuggestionsEnabled: z.boolean().optional(),
  memoryEnabled: z.boolean().default(false),
  // specs/files-folder.md (row 2517): the user's visible Files folder; absent or empty is the default.
  filesFolder: z.string().max(4096).optional().catch(undefined),
  // specs/memory-auto-recall.md: absent means on (once memory itself is on).
  memoryAutoRecallEnabled: z.boolean().optional().catch(undefined),
  // specs/history-persistence.md. A WIP build stored "all"; it reads as "save-all".
  // specs/recoverable-deletes.md: off unless the user turned secure wipe on.
  secureWipeOnDelete: z.boolean().optional().catch(undefined),
  historyPersistence: z
    .preprocess((value) => (value === "all" ? "save-all" : value), z.enum(["save-all", "none"]))
    .optional()
    .catch(undefined),
  // specs/offline-mode.md: off unless the user turned it on.
  offlineMode: z.boolean().optional().catch(undefined),
  networkAuditLog: z.boolean().optional().catch(undefined),
  // specs/dynamic-workflows.md "Availability": on unless the user turned it off.
  dynamicWorkflowsEnabled: z.boolean().default(true),
  // specs/manual-in-app-updates.md "Automatic check": on unless the user turned it off.
  automaticUpdateCheckEnabled: z.boolean().default(true),
  // specs/provider-neutral-models.md "Provider health (row 3200)": all off until the user turns them on.
  providerHealthIntervalMinutes: z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(30), z.literal(60)]).default(0).catch(0),
  providerHealthCloudChecks: z.boolean().default(false),
  providerUpdateChecks: z.boolean().default(false),
  // specs/manual-in-app-updates.md: the selected signed release channel; Stable is the legacy default.
  updateChannel: z.enum(["stable", "preview"]).default("stable"),
  // Administrator mirror of the signed release feed (specs/managed-policy.md, row 3126): honoured only
  // when it comes from the managed-settings file; a value the user stores is ignored.
  updateFeedUrl: z.string().trim().max(2048).optional(),
  // How the Usage page shows models: filter and Map to (rows 3118, 3119).
  usageModelView: usageModelViewSchema.optional(),
  // Usage history retention in days (WS-2E): 30 | 90 | 180 | 365 | unlimited.
  usageRetentionDays: usageRetentionDaysSchema.optional().catch(undefined),
  // Dedicated lightweight model-API TextGenerators (specs/text-generators.md, WS-2E).
  textGenerators: textGeneratorsSettingsSchema.optional().catch(undefined),
  // 1Password accounts for op:// references (rows 3128, 3201).
  secretProviders: secretProvidersSettingSchema.optional(),
  // Absent stays absent (the renderer seeds it once from the old sound switch); a stored value is
  // read field by field, so a bad field never invalidates other settings.
  notificationPreferences: notificationPreferencesSchema.optional(),
  // Four independent transcript notices (specs/council-cpu-cli-proof-and-owner-preflight.md, #3401);
  // absent means all on, a stored value is read field by field with legacy-toggle migration.
  transcriptNoticePreferences: transcriptNoticePreferencesSchema.optional(),
  // Break reminders and quiet hours (specs/time-and-focus.md); absent means both off.
  timeAndFocus: timeAndFocusSchema.optional(),
  appearancePreferences: appearancePreferencesSchema.optional(),
  personalization: personalizationPreferencesSchema.optional().catch(undefined),
  // Output styles (specs/personalization.md); an invalid id reads as Default.
  outputStyle: outputStyleSettingsSchema.optional().catch(undefined),
  // Settings → Git (specs/worktrees.md, specs/commit-and-pr-instructions.md); read field by field.
  gitWorkflow: gitWorkflowSettingsSchema.optional().catch(undefined),
  providerAccountPolicy: providerAccountPolicySchema.optional().catch(undefined),
  tasteProfile: tasteProfileSettingsSchema.optional().catch(undefined),
  // Settings → Web search (specs/web-search.md); read field by field, no backend by default.
  webSearch: webSearchSettingsSchema.optional().catch(undefined),
  // Prompt-injection warnings (specs/prompt-injection-warnings.md); a bad value reads as absent.
  promptInjection: promptInjectionSettingsSchema.optional().catch(undefined),
  // Skill suggestions after a task (specs/skill-suggestions.md); read field by field.
  skillSuggestions: skillSuggestionPreferencesSchema.optional().catch(undefined),
  // Magic keywords (specs/magic-keywords.md); read entry by entry, bad entries dropped.
  magicKeywords: magicKeywordsSettingSchema.optional().catch(undefined),
  // Whether a keyword may raise the reasoning effort of its message (row 2476); on unless set to false.
  magicKeywordsReasoning: z.boolean().optional().catch(undefined),
  // Default agent for new tasks (specs/agent-profiles.md); anything else reads as absent.
  defaultAgentProfileId: z.enum(DEFAULT_AGENT_PROFILE_SETTING_VALUES).optional().catch(undefined),
  // Prompt suggestions (specs/prompt-suggestions.md); a bad value reads as absent.
  promptSuggestions: promptSuggestionSettingsSchema.optional().catch(undefined),
  // Desktop leader key (specs/keyboard-navigation.md); a bad value reads as off.
  shortcutLeader: shortcutLeaderSettingsSchema.optional().catch(undefined),
  // Folder models and the model cycle list (specs/scoped-models.md); bad entries are dropped.
  pathModelScopes: pathModelScopesSchema.optional().catch(undefined),
  modelCycleList: modelCycleListSchema.optional().catch(undefined),
  requireUserVerificationForHighRiskApprovals: z.boolean().optional().catch(undefined),
  appLockEnabled: z.boolean().optional().catch(undefined),
  appLockIdleMinutes: z.number().int().min(1).max(60).optional().catch(undefined),
  // Trusted contact (specs/trusted-contact.md); machine-local, a bad value reads as absent.
  trustedContact: trustedContactSettingSchema.optional().catch(undefined),
  lastWorkspaceSession: z.array(appWorkspaceSessionEntrySchema).default([]),
  lastActiveTabIndex: z.number().int().nonnegative().default(0),
  lastActiveTaskByWorkspace: z.record(z.string(), z.string()).optional(),
  // Custom project display names (specs/sidebar-organization.md), keyed by project identity
  // (workspaceIdentity or workspacePath); a bad value reads as absent.
  // Reads stay lenient (up to 120) so a name saved before the 100-character limit is not dropped.
  projectDisplayNames: z.record(z.string(), z.string().trim().min(1).max(120)).optional().catch(undefined),
  // Project pin, archive and icon (row 3039), keyed like projectDisplayNames; a bad value reads as absent.
  projectPrefs: z.record(z.string(), projectPrefsEntrySchema).optional().catch(undefined),
  // Operator cap on linked remote machines (row 3030); a bad value reads as no cap.
  maxRemoteEnvironments: z.number().int().min(1).max(1000).optional().catch(undefined),
  // Local-first loopback preview tunnel over pinned HTTPS peer transport (specs/preview-loopback-tunnel.md); off by default.
  enablePreviewTunnel: z.boolean().default(false),
  dataBaseDir: z.string().trim().min(1).optional(),
  pendingPostUpdateReleaseNotes: postUpdateReleaseNotesPayloadSchema.optional(),
  receivePreviewUpdates: z.boolean().optional(),
  autoDownloadAndInstallUpdates: z.boolean().optional(),
  skippedElectronUpdateVersions: skippedElectronUpdateVersionsSchema,
  settingsSyncFirstRunPromptHandled: z.boolean().optional(),
  settingsMigrationBannerDismissed: z.boolean().optional(),
  orvletEndpointOrigin: orvletEndpointOriginSchema.optional(),
  voiceCustomVocabulary: z.array(z.string().trim().min(1).max(256)).max(500).default([]).catch([]),
  selectedMicrophone: z.string().trim().max(512).optional().catch(undefined),
  voiceRecentRecordings: z
    .array(
      z.object({
        id: z.string(),
        timestamp: z.number(),
        text: z.string(),
        durationSeconds: z.number().optional(),
      }),
    )
    .max(50)
    .default([])
    .catch([]),
};

type AppSettingsFieldSchemas = typeof appSettingsFieldSchemas;
type AppSettingsFieldKey = keyof AppSettingsFieldSchemas;

// List and map settings keep their usable entries when one entry is invalid.
const salvageableSettingsArrayItems: Partial<Record<AppSettingsFieldKey, z.ZodType>> = {
  recentProjects: z.string(),
  computerUseAllowedApps: z.string().trim().min(1).max(256),
  computerUseReadOnlyApps: z.string().trim().min(1).max(256),
  computerUseDeniedApps: z.string().trim().min(1).max(256),
  appleConnectorsEnabled: z.string().trim().min(1).max(64),
  embeddedBrowserSharedProfileProjects: z.string().trim().min(1).max(4096),
  lastWorkspaceSession: appWorkspaceSessionEntrySchema,
};
const salvageableSettingsRecordValues: Partial<Record<AppSettingsFieldKey, z.ZodType>> = {
  shortcutBindings: z.array(z.string()),
  lastActiveTaskByWorkspace: z.string(),
  projectDisplayNames: z.string().trim().min(1).max(120),
  projectPrefs: projectPrefsEntrySchema,
  browserLinkRoutingHosts: browserLinkHostChoiceSchema,
  browserSitePermissions: browserSitePermissionEntriesSchema,
};

function salvageSettingsFieldValue(key: AppSettingsFieldKey, value: unknown): unknown {
  const itemSchema = salvageableSettingsArrayItems[key];
  if (itemSchema && Array.isArray(value)) {
    return value.filter((item) => itemSchema.safeParse(item).success);
  }
  const recordValueSchema = salvageableSettingsRecordValues[key];
  if (recordValueSchema && value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value).filter(([, item]) => recordValueSchema.safeParse(item).success),
    );
  }
  return undefined;
}

function strictSettingsFieldSchema(key: AppSettingsFieldKey): z.ZodType {
  const field: z.ZodType = appSettingsFieldSchemas[key];
  return field instanceof z.ZodCatch ? (field.unwrap() as z.ZodType) : field;
}

// One wrongly typed stored value must never replace every other setting with defaults: an invalid
// field keeps its usable entries (lists and maps) or falls back to that field's own default.
function tolerateSettingsField<K extends AppSettingsFieldKey>(
  key: K,
): z.ZodCatch<AppSettingsFieldSchemas[K]> {
  const field: z.ZodType = appSettingsFieldSchemas[key];
  return field.catch((ctx: z.core.$ZodCatchCtx) => {
    const salvaged = salvageSettingsFieldValue(key, ctx.value);
    if (salvaged !== undefined) {
      const reparsed = field.safeParse(salvaged);
      if (reparsed.success) return reparsed.data;
    }
    return field.parse(undefined);
  }) as unknown as z.ZodCatch<AppSettingsFieldSchemas[K]>;
}

const appSettingsObjectSchema = z.object(
  Object.fromEntries(
    (Object.keys(appSettingsFieldSchemas) as AppSettingsFieldKey[]).map((key) => [
      key,
      tolerateSettingsField(key),
    ]),
  ) as { [K in AppSettingsFieldKey]: z.ZodCatch<AppSettingsFieldSchemas[K]> },
);

function preprocessStoredAppSettings(value: unknown): unknown {
  return sanitizeEmbeddedBrowserViewportPreference(
    sanitizeDesktopWindowSize(
      migrateMessageStreamShowReasoningDefault(
        migrateLegacyLocalePreference(
          sanitizeOrvletEndpointOrigin(migrateLegacyWorkspaceSession(value)),
        ),
      ),
    ),
  );
}

/**
 * Stored entries that a settings write must carry over unchanged: keys this build does not know
 * (written by a newer build or retired here) and known keys whose stored value is not valid. The
 * caller drops keys that the current patch sets explicitly. Returns an empty record for a value
 * that is not a settings object.
 */
export function collectPreservedAppSettingsEntries(value: unknown): Record<string, unknown> {
  const migrated = preprocessStoredAppSettings(value);
  if (!migrated || typeof migrated !== "object" || Array.isArray(migrated)) return {};
  const preserved: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(migrated as Record<string, unknown>)) {
    if (!Object.hasOwn(appSettingsFieldSchemas, key)) {
      preserved[key] = entry;
      continue;
    }
    if (!strictSettingsFieldSchema(key as AppSettingsFieldKey).safeParse(entry).success) {
      preserved[key] = entry;
    }
  }
  return preserved;
}

/** Names of known settings whose stored value is not valid (for diagnostics; never the values). */
export function listInvalidAppSettingsFields(value: unknown): string[] {
  const preserved = collectPreservedAppSettingsEntries(value);
  return Object.keys(preserved).filter((key) => Object.hasOwn(appSettingsFieldSchemas, key));
}

export const appSettingsSchema = z.preprocess(preprocessStoredAppSettings, appSettingsObjectSchema);

export const appSettingsPatchSchema = z.object({
  recentProjects: z.array(z.string()).optional(),
  personalization: personalizationPreferencesSchema.optional(),
  outputStyle: outputStyleSettingsSchema.optional(),
  gitWorkflow: gitWorkflowSettingsSchema.optional(),
  providerAccountPolicy: providerAccountPolicySchema.optional(),
  tasteProfile: tasteProfileSettingsSchema.optional(),
  webSearch: webSearchSettingsSchema.optional(),
  promptInjection: promptInjectionSettingsSchema.optional(),
  skillSuggestions: skillSuggestionPreferencesSchema.optional(),
  magicKeywords: z.array(magicKeywordSchema).max(MAGIC_KEYWORDS_MAX).optional(),
  magicKeywordsReasoning: z.boolean().optional(),
  defaultAgentProfileId: z.enum(DEFAULT_AGENT_PROFILE_SETTING_VALUES).optional(),
  promptSuggestions: promptSuggestionSettingsSchema.optional(),
  shortcutLeader: shortcutLeaderSettingsSchema.optional(),
  pathModelScopes: pathModelScopesSchema.optional(),
  modelCycleList: modelCycleListSchema.optional(),
  locale: localeSchema.optional(),
  shortcutBindings: z.record(z.string(), z.array(z.string())).optional(),
  localePreference: localePreferenceSchema.optional(),
  themePreference: themePreferenceSchema.optional(),
  preferDimForSystemDark: z.boolean().optional(),
  terminalInheritSystemProfile: z.boolean().optional(),
  terminalKeepRunningAfterQuit: z.boolean().optional(),
  herdKeepAgentsRunning: z.boolean().optional(),
  terminalReplayAfterRestart: z.boolean().optional(),
  imageAttachmentMaxEdge: z.enum(["default", "original"]).optional(),
  modelRequestRetriesDisabled: z.boolean().optional(),
  imageAttachmentMaxMb: z.number().int().min(1).max(100).optional(),
  titleInstructions: z.string().max(500).optional(),
  projectSettingOverrides: z.record(z.string().max(1024), z.strictObject({ imageAttachmentMaxMb: z.number().int().min(1).max(100).optional(), titleInstructions: z.string().max(500).optional() })).optional(),
  terminalShellIntegration: z.boolean().optional(),
  terminalShellProfiles: z.array(terminalShellProfileSchema).max(TERMINAL_SHELL_PROFILES_MAX).optional(),
  terminalShellPreference: terminalShellPreferenceSchema.optional(),
  confirmCloseRunningTerminal: z.boolean().optional(),
  terminalSuggestFixes: z.boolean().optional(),
  verifiedRepairMemoryEnabled: z.boolean().optional(),
  promptPresets: promptPresetsSettingSchema.optional(),
  modelPickerVisibility: modelPickerVisibilitySettingSchema.optional(),
  sessionRecapAuto: z.boolean().optional(),
  terminalFontFamily: nonEmptyStringSchema.optional(),
  terminalPredictiveEcho: z.boolean().optional(),
  terminalFontSize: z.number().min(6).max(72).optional(),
  terminalTheme: z.record(z.string(), z.string()).optional(),
  terminalKeybindings: z.record(z.string(), z.string().max(64)).optional(),
  httpProxy: nonEmptyStringSchema.optional(),
  httpProxyNoProxy: nonEmptyStringSchema.optional(),
  httpProxyCaCertPath: nonEmptyStringSchema.optional(),
  /** A Hugging Face mirror for model file downloads (https://host[/prefix]); the engine verifies every file against the hub's hashes (row 2464). */
  huggingFaceMirror: nonEmptyStringSchema.optional(),
  httpProxyFollowSystem: z.boolean().optional(),
  httpProxyPacUrl: nonEmptyStringSchema.optional(),
  httpProxyWpad: z.boolean().optional(),
  httpProxySocks5: nonEmptyStringSchema.optional(),
  orvletModelsDirectory: z.string().trim().max(4096).optional(),
  orvletModelLibraryFolders: modelLibraryFoldersSchema.optional(),
  orvletAutomaticPromptCachePersistence: z.boolean().optional(),
  orvletAutomaticPromptCacheMaxGB: z.number().int().min(1).max(16).optional(),
  orvletEngineMetricsFile: z.string().max(4096).optional(),
  orvletPromptCacheEncryption: z.boolean().optional(),
  orvletRecurrentStateBF16: z.boolean().optional(),
  orvletEnginePleRowCacheMiB: z.number().int().min(0).max(1_048_576).optional(),
  orvletEngineBrokerNotifications: z.boolean().optional(),
  orvletEngineBrokerNotificationsIncludeRoutine: z.boolean().optional(),
  // Row 2637; the default is chosen by saving 1048576.
  orvletEngineImageMaxPixels: z.number().int().min(65_536).max(4_194_304).optional(),
  orvletEngineApiCompaction: z.boolean().optional(),
  // Server-run research (row 2021); "" clears a provider or URL.
  orvletEngineApiResearch: z.boolean().optional(),
  orvletEngineApiResearchProvider: z.string().trim().max(64).optional(),
  orvletEngineApiResearchEndpoint: z.union([z.literal(""), z.string().trim().max(2048)]).optional(),
  orvletEngineTrustedOrigins: z.preprocess(normalizeTrustedOrigins, z.array(z.string()).max(20)).optional(),
  // Engine-wide default thinking budget (row 3085); null clears the saved cap over JSON-RPC.
  orvletEngineDefaultThinkingBudget: z.number().int().min(1).max(1_048_576).nullable().optional(),
  // Row 2765: opt-out toggle for local idle draft-head self-training.
  orvletEngineDraftHeadSelfTraining: z.boolean().optional(),
  orvletEngineW4a8Prefill: z.boolean().optional(),
  orvletEngineVisionResidency: orvletVisionResidencyModeSchema.optional(),
  // Contention-gated hybrid ANE + GPU accelerator preferences (specs/hybrid-ane-gpu-acceleration.md).
  orvletEngineHybridAcceleration: orvletHybridAccelerationPatchSchema.optional(),
  // "" clears the choice.
  orvletEngineMemoryLimitBytes: orvletEngineMemoryLimitBytesSchema.nullable().optional(),
  orvletEngineCacheLimitBytes: orvletEngineCacheLimitBytesSchema.nullable().optional(),
  orvletEngineWiredLimitBytes: orvletEngineWiredLimitBytesSchema.nullable().optional(),
  orvletEngineFreeMemoryMarginBytes: orvletEngineFreeMemoryMarginBytesSchema.nullable().optional(),
  orvletEngineBackgroundResponseTTLSeconds: z.number().int().min(60).max(604_800).optional(),
  orvletEnginePowerMode: z.enum(["performance", "balanced", "quiet"]).optional(),
  orvletSetupProfile: z.enum(["chat", "chat-training"]).optional(),
  onboardingProfile: onboardingProfileSchema.optional(),
  orvletEngineGpuCapture: z.boolean().optional(),
  // An absolute folder; "" clears the choice.
  orvletEngineGpuCaptureDirectory: z.union([z.literal(""), z.string().trim().min(2).max(4096).startsWith("/")]).optional(),
  orvletEmbeddingModel: z.string().trim().max(2048).optional(),
  orvletRerankModel: z.union([z.literal(""), orvletRerankModelSchema]).optional(),
  orvletBertTaskModel: z.union([z.literal(""), orvletBertTaskModelSchema]).optional(),
  orvletT5TaskModel: z.union([z.literal(""), orvletT5TaskModelSchema]).optional(),
  // The whole list; [] clears it.
  orvletEnginePresets: orvletEnginePresetsSchema.optional(),
  // "" clears the choice.
  orvletImageModel: z.string().trim().max(2048).optional(),
  embeddedBrowserAllowInsecureCertificates: z.boolean().optional(),
  embeddedBrowserViewportPreference: embeddedBrowserViewportPreferenceSchema.optional(),
  embeddedBrowserSharedProfileProjects: z
    .array(z.string().trim().min(1).max(4096))
    .max(500)
    .optional(),
  browserUseChromeEnabled: z.boolean().optional(),
  browserLinkRouting: browserLinkRoutingModeSchema.optional(),
  externalWebLinkMode: externalWebLinkModeSchema.optional(),
  // The whole map; {} forgets every host.
  browserLinkRoutingHosts: browserLinkRoutingHostsSchema.optional(),
  // The whole map; {} clears every site.
  browserSitePermissions: browserSitePermissionsSchema.optional(),
  browserMemoryEnabled: z.boolean().optional(),
  browserMemorySites: z.array(z.string().trim().min(1).max(512)).max(200).optional(),
  browserMemoryRetentionDays: z.number().int().min(1).max(90).optional(),
  chronicleEnabled: z.boolean().optional(),
  chronicleIntervalSeconds: z.number().int().min(30).max(600).optional(),
  chronicleRetentionDays: z.number().int().min(1).max(30).optional(),
  chronicleExcludedApps: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
  chronicleRecordBrowsers: z.boolean().optional(),
  // Retired Computer Use preference; accepted so patches from older renderers still validate.
  computerUseComposerEntryHidden: z.boolean().optional(),
  computerUseEnabled: z.boolean().optional(),
  computerUseAllowedApps: z.array(z.string().trim().min(1).max(256)).max(200).optional(),
  computerUseReadOnlyApps: z.array(z.string().trim().min(1).max(256)).max(200).optional(),
  computerUseDeniedApps: z.array(z.string().trim().min(1).max(256)).max(200).optional(),
  computerUseUnhideApps: z.boolean().optional(),
  appleConnectorsEnabled: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  voiceLanguage: voiceLanguageTagSchema.optional(),
  voiceInsertPunctuation: z.boolean().optional(),
  voiceDictationEngine: voiceDictationEngineSchema.optional(),
  voiceWhisperModelPath: voiceLocalModelPathSchema.optional(),
  voiceSileroVadModelPath: voiceLocalModelPathSchema.optional(),
  voiceConversationApprovals: z.boolean().optional(),
  voiceWakeWordEnabled: z.boolean().optional(),
  voiceRemoveFillerWords: z.boolean().optional(),
  voiceHoldToDictate: z.boolean().optional(),
  voiceModeGlobalShortcutEnabled: z.boolean().optional(),
  voiceModeGlobalShortcut: z.string().trim().min(1).max(64).optional(),
  globalDictationShortcutEnabled: z.boolean().optional(),
  globalDictationShortcut: z.string().trim().min(1).max(64).optional(),
  voiceScreenContextEnabled: z.boolean().optional(),
  voiceProcessingEnabled: z.boolean().optional(),
  sshTouchIdAgentEnabled: z.boolean().optional(),
  sshTouchIdAgentKeyScope: z.enum(["all", "selected"]).optional(),
  sshTouchIdAgentKeys: z.array(z.string().regex(SSH_KEY_FINGERPRINT_PATTERN)).max(SSH_TOUCH_ID_MAX_SELECTED_KEYS).optional(),
  // "" goes back to the system voice.
  readAloudEngineVoice: z.string().trim().max(256).optional(),
  readAloudEnginePitch: z.number().int().min(-12).max(12).optional(),
  readAloudAllowPersonalVoice: z.boolean().optional(),
  readAloudVoiceSource: z.enum(["system", "neural", "kokoro", "maya2", "voiceProfile", "designedVoice", "voxcpm2", "zonos2", "fish-s2-pro"]).optional(),
  readAloudKokoroVoice: kokoroVoiceNameSchema.optional(),
  readAloudMaya2Voice: maya2VoiceNameSchema.optional(),
  readAloudMaya2Language: maya2LanguageSchema.optional(),
  readAloudVoiceProfileId: voiceProfileIdSchema.optional(),
  readAloudDesignedVoiceId: designedVoiceIdSchema.optional(),
  localSpeechPython: voiceLocalModelPathSchema.optional(),
  localSpeechKokoroModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechSenseVoiceModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechGraniteSpeech5ModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechPhonon2ModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechMing3AsrModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechCloneModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechVoiceDesignModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechMaya2ModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechModelsDirectory: voiceLocalModelPathSchema.optional(),
  localSpeechVoxcpm2ModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechIndexTtsModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechIndexTts2ModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechZonos2ModelPath: voiceLocalModelPathSchema.optional(),
  localSpeechFishS2ProModelPath: voiceLocalModelPathSchema.optional(),
  speechOutputGuardsEnabled: z.boolean().optional(),
  speechOutputSilenceDbfs: z.number().min(-90).max(-6).optional(),
  speechOutputSilenceMs: z.number().int().min(50).max(5_000).optional(),
  speechOutputShortReplyRatio: z.number().min(0.1).max(1).optional(),
  speechOutputPitchJumpSemitones: z.number().min(1).max(24).optional(),
  speechOutputMaxRedraws: z.number().int().min(0).max(5).optional(),
  speechOutputRedrawBudgetMs: z.number().int().min(500).max(60_000).optional(),
  speechOutputAllowedControls: z.array(speechDeliveryControlSchema).max(24).optional(),
  readAloudNeuralVoice: neuralSpeechVoiceIdSchema.optional(),
  readAloudNeuralEmotion: neuralSpeechEmotionSchema.optional(),
  taskAutoArchiveEnabled: z.boolean().optional(),
  taskAutoArchiveOlderThanDays: z.number().int().positive().max(365).optional(),
  keepAwakeWhileRunning: z.boolean().optional(),
  confirmQuitWhileRunning: z.boolean().optional(),
  quickEntryEnabled: z.boolean().optional(),
  quickEntryShortcut: z.string().trim().min(1).max(64).optional(),
  /** `/command` ask presets of the Quick Entry panel (row 2451). */
  quickEntryPresets: z.array(quickEntryPresetSchema).max(QUICK_ENTRY_MAX_PRESETS).optional(),
  appshotEnabled: z.boolean().optional(),
  appshotShortcut: z.string().trim().min(1).max(64).optional(),
  /** Row 3151 (specs/appshots.md): include the window's accessibility text in captures. */
  appshotIncludeAppText: z.boolean().optional(),
  dockIcon: z.enum(DOCK_ICON_STYLES).optional(),
  sendToOrvletServices: z.boolean().optional(),
  selectedTextAiActions: selectedTextAiActionsSchema.optional(),
  quickQuoteSurfaces: quickQuoteSurfacesSchema.optional(),
  documentTemplates: customDocumentTemplatesSchema.optional(),
  hardwareKeypadEnabled: z.boolean().optional(),
  companionPetEnabled: z.boolean().optional(),
  uiLayout: z.enum(["classic", "new"]).optional(),
  scheduledWakes: z.array(z.number().int().positive()).max(50).optional(),
  bleBuddyEnabled: z.boolean().optional(),
  bleBuddyDeviceId: z.string().uuid().optional(),
  companionPet: z.enum(COMPANION_PETS).optional(),
  hardwareKeypadBindings: keypadBindingsSchema.optional(),
  desktopZoomLevel: desktopZoomLevelSchema.optional(),
  desktopWindowSize: desktopWindowSizeSchema.optional(),
  desktopTaskWindows: taskWindowDescriptorsSchema.optional(),
  desktopMainWindows: mainWindowDescriptorsSchema.optional(),
  desktopChromiumHardwareAccelerationEnabled: z.boolean().optional(),
  showInMenuBar: z.boolean().optional(),
  hapticFeedback: z.boolean().optional(),
  timeSensitiveApprovalAlerts: z.boolean().optional(),
  herdrIntegration: z.boolean().optional(),
  herdSocketApi: z.boolean().optional(),
  herdSocketHerdrReports: z.boolean().optional(),
  linkPreviewMode: linkPreviewModeSchema.optional(),
  linkPreviewAllowedDomains: linkPreviewDomainListSchema.optional(),
  orvletEngineKeepRunning: z.boolean().optional(),
  externalAgentsKeepRunning: z.boolean().optional(),
  orvletEngineKeepRunningIdleMinutes: keepRunningIdleMinutesSchema.optional(),
  orvletModelRuntimePreference: z.enum(["mlx", "gguf"]).optional(),
  messageStreamShowReasoning: z.boolean().optional(),
  messageStreamShowReasoningMigrationInitialized: z.boolean().optional(),
  messageStreamShowTodos: z.boolean().optional(),
  toolGroupingExploreEnabled: z.boolean().optional(),
  toolGroupingTerminalEnabled: z.boolean().optional(),
  toolGroupingChangesEnabled: z.boolean().optional(),
  orvletInteractionBehavior: orvletInteractionBehaviorSchema.optional(),
  composerPlainText: z.boolean().optional(),
  composerModEnterForMultiline: z.boolean().optional(),
  shortcutRulesText: z.string().max(65_536).optional(),
  fileMentionDefaultMode: z.enum(["path", "contents", "summary"]).optional(),
  composerEmojiShortcodes: z.boolean().optional(),
  orvletSendNowMode: z.enum(["interrupt", "join"]).optional(),
  transcriptViewDefault: transcriptViewSchema.optional(),
  reasoningDisplay: reasoningDisplaySchema.optional(),
  askUserQuestionAutoResolutionEnabled: z.boolean().optional(),
  workspaceLookaside: workspaceLookasideSettingsSchema.optional(),
  modelIoFullRetentionEnabled: z.boolean().optional(),
  autoCompactThresholdPercent: autoCompactThresholdPercentSchema.optional(),
  autoCompactStrategy: autoCompactStrategySchema.optional(),
  systemPromptProfile: systemPromptProfileIdSchema.optional(),
  // `null` turns the attached-file budget off.
  attachmentTokenBudget: attachmentTokenBudgetSchema.nullable().optional(),
  contextHandoffMaxChars: contextHandoffMaxCharsSchema.nullable().optional(),
  idleCacheCompaction: idleCacheCompactionPreferenceSchema.optional(),
  nativeSearchEnhancementsEnabled: z.boolean().optional(),
  experimentalWorkspaceTools: z.boolean().optional(),
  dynamicWorkflowsEnabled: z.boolean().optional(),
  automaticUpdateCheckEnabled: z.boolean().optional(),
  providerHealthIntervalMinutes: z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(30), z.literal(60)]).optional(),
  providerHealthCloudChecks: z.boolean().optional(),
  providerUpdateChecks: z.boolean().optional(),
  updateChannel: z.enum(["stable", "preview"]).optional(),
  updateFeedUrl: z.string().trim().max(2048).optional(),
  usageModelView: usageModelViewSchema.optional(),
  usageRetentionDays: usageRetentionDaysSchema.optional(),
  textGenerators: textGeneratorsSettingsSchema.optional(),
  secretProviders: secretProvidersSettingSchema.optional(),
  onboardingOccupation: z
    .enum([
      "office",
      "developer",
      "independent",
      "infrastructure",
      "product",
      "design",
      "student",
      "creator",
      "operations",
      "marketing",
      "finance",
      "accounting",
      "legal",
      "other",
    ])
    .nullish(),
  proactiveSuggestionsEnabled: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  filesFolder: z.string().max(4096).optional(),
  memoryAutoRecallEnabled: z.boolean().optional(),
  historyPersistence: z.enum(["save-all", "none"]).optional(),
  secureWipeOnDelete: z.boolean().optional(),
  offlineMode: z.boolean().optional(),
  networkAuditLog: z.boolean().optional(),
  notificationPreferences: notificationPreferencesPatchSchema.optional(),
  transcriptNoticePreferences: transcriptNoticePreferencesPatchSchema.optional(),
  timeAndFocus: timeAndFocusPatchSchema.optional(),
  appearancePreferences: appearancePreferencesPatchSchema.optional(),
  requireUserVerificationForHighRiskApprovals: z.boolean().optional(),
  appLockEnabled: z.boolean().optional(),
  appLockIdleMinutes: z.number().int().min(1).max(60).optional(),
  trustedContact: trustedContactSettingSchema.optional(),
  lastWorkspaceSession: z.array(appWorkspaceSessionEntrySchema).optional(),
  lastActiveTabIndex: z.number().int().nonnegative().optional(),
  lastActiveTaskByWorkspace: z.record(z.string(), z.string()).optional(),
  // Row 2239: a name is 1 to 100 characters when set; names already saved with up to 120 are still read (see the schema above).
  projectDisplayNames: z.record(z.string(), z.string().trim().min(1).max(100)).optional(),
  projectPrefs: z.record(z.string(), projectPrefsEntrySchema).optional(),
  maxRemoteEnvironments: z.number().int().min(1).max(1000).nullable().optional(),
  enablePreviewTunnel: z.boolean().optional(),
  dataBaseDir: z.string().trim().min(1).optional(),
  pendingPostUpdateReleaseNotes: postUpdateReleaseNotesPayloadSchema.optional(),
  receivePreviewUpdates: z.boolean().optional(),
  autoDownloadAndInstallUpdates: z.boolean().optional(),
  skippedElectronUpdateVersions: z
    .partialRecord(electronReleaseChannelSchema, nonEmptyStringSchema)
    .optional(),
  settingsSyncFirstRunPromptHandled: z.boolean().optional(),
  settingsMigrationBannerDismissed: z.boolean().optional(),
  voiceCustomVocabulary: z.array(z.string().trim().min(1).max(256)).max(500).optional(),
  selectedMicrophone: z.string().trim().max(512).optional(),
  voiceRecentRecordings: z
    .array(
      z.object({
        id: z.string(),
        timestamp: z.number(),
        text: z.string(),
        durationSeconds: z.number().optional(),
      }),
    )
    .max(50)
    .optional(),
  // `orvletEndpointOrigin` is retired: stored values still parse, but a patch cannot write it.
});

/** Every writable setting key in `appSettingsFieldSchemas` (all keys except retired read-only `orvletEndpointOrigin`). */
export type WritableAppSettingsFieldKey = Exclude<AppSettingsFieldKey, "orvletEndpointOrigin">;

type MissingFromAppSettingsPatchSchema = Exclude<
  WritableAppSettingsFieldKey,
  keyof typeof appSettingsPatchSchema.shape
>;
const _assertAllWritableAppSettingsInPatchSchema: MissingFromAppSettingsPatchSchema extends never
  ? true
  : ["Missing from appSettingsPatchSchema:", MissingFromAppSettingsPatchSchema] = true;
void _assertAllWritableAppSettingsInPatchSchema;

/** Lists every writable `AppSettings` key that `appSettingsPatchSchema` must accept without stripping. */
export function listWritableAppSettingKeys(): WritableAppSettingsFieldKey[] {
  return (Object.keys(appSettingsFieldSchemas) as AppSettingsFieldKey[]).filter(
    (key): key is WritableAppSettingsFieldKey => key !== "orvletEndpointOrigin",
  );
}

/** Patches may contain explicit reset sentinels absent from a stored settings snapshot. */
export type AppSettingsPatch =
  | z.output<typeof appSettingsPatchSchema>
  | (Omit<
      Partial<AppSettings>,
      | "orvletEndpointOrigin"
      | "orvletEngineMemoryLimitBytes"
      | "orvletEngineCacheLimitBytes"
      | "orvletEngineWiredLimitBytes"
      | "orvletEngineFreeMemoryMarginBytes"
      | "orvletEngineDefaultThinkingBudget"
    > & {
      orvletEngineMemoryLimitBytes?: number | null;
      orvletEngineCacheLimitBytes?: number | null;
      orvletEngineWiredLimitBytes?: number | null;
      orvletEngineFreeMemoryMarginBytes?: number | null;
      orvletEngineDefaultThinkingBudget?: number | null;
    });

export interface AppSettingFieldDescription {
  key: string;
  /** `boolean` switches and closed `enum` choices can be changed inline; every other key is `other`. */
  kind: "boolean" | "enum" | "other";
  options?: string[];
}

/** Every stored app setting key with its kind, read from the schema so a new key appears in settings search by itself (specs/ui-redesign.md, P0-1). */
export function describeAppSettingFields(): AppSettingFieldDescription[] {
  return (Object.keys(appSettingsFieldSchemas) as AppSettingsFieldKey[]).map((key) => {
    let definition = (appSettingsFieldSchemas[key] as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
    while (definition.innerType) definition = (definition.innerType as { _zod: { def: Record<string, unknown> } })._zod.def;
    if (definition.type === "boolean") return { key, kind: "boolean" as const };
    if (definition.type === "enum") return { key, kind: "enum" as const, options: Object.values(definition.entries as Record<string, string>).map(String) };
    return { key, kind: "other" as const };
  });
}
