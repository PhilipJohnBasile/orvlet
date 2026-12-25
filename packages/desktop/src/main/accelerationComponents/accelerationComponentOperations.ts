/**
 * Low-level staging, SHA-256 verification, health checks, and bounded file removal helpers for
 * Electron Main's acceleration component manager (specs/acceleration-component-provenance-row3250.md).
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  ACCELERATION_COMPONENT_INCOMPLETE_MARKER,
  evaluateAccelerationCompatibility,
  type AccelerationComponentBuild,
  type AccelerationComponentCatalogEntry,
  type AccelerationComponentChannel,
  type AccelerationComponentConsentEntry,
  type AccelerationComponentHealthCheck,
  type AccelerationComponentId,
  type AccelerationComponentInstallPreview,
  type AccelerationComponentRecord,
  type AccelerationComponentRelease,
  type AccelerationComponentStatus,
  type AccelerationTargetModelSummary,
} from "@orvlet/shared/acceleration-components";
import type { defaultFetchArtifact } from "./accelerationArtifact.js";
import {
  sha256Buffer,
  sha256RegularFile,
  type AccelerationComponentStore,
} from "./accelerationComponentStore.js";

export interface ComponentRuntimeState {
  record?: AccelerationComponentRecord;
  damaged?: boolean;
  message?: string;
  health?: AccelerationComponentHealthCheck;
}

export function defaultHealthFor(
  entry: AccelerationComponentCatalogEntry,
  state: ComponentRuntimeState,
): AccelerationComponentHealthCheck {
  const now = new Date().toISOString();
  if (entry.storage === "builtin" || entry.storage === "embedded") {
    return {
      componentId: entry.id,
      state: "built-in",
      checkedAt: now,
      detail:
        entry.storage === "builtin"
          ? "Built into Orvlet Engine; no external package files required."
          : "Uses the target checkpoint's embedded MTP head; no external package files required.",
    };
  }
  if (state.damaged) {
    return {
      componentId: entry.id,
      state: "corrupted",
      checkedAt: now,
      detail: state.message ?? "Component install record is damaged and was left in place.",
    };
  }
  if (state.record?.removalPending) {
    return {
      componentId: entry.id,
      state: "removal-pending",
      checkedAt: now,
      detail: "Previous removal did not finish. Retry Remove before installing or selecting.",
    };
  }
  if (!state.record?.current) {
    if (entry.releases.length === 0) return { componentId: entry.id, state: "unverified", checkedAt: now, detail: "Model Library owns installed checkpoint inventory." };
    return { componentId: entry.id, state: "not-installed", checkedAt: now, detail: `${entry.name} is not installed.` };
  }
  if (state.health?.revision === state.record.current.revision) return state.health;
  return {
    componentId: entry.id,
    state: "unverified",
    checkedAt: now,
    revision: state.record.current.revision,
    detail: "Run Verify to check the files on disk.",
  };
}

async function writeRegularExclusive(path: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function verifyBuildOnDisk(
  store: AccelerationComponentStore,
  entry: AccelerationComponentCatalogEntry,
  build: AccelerationComponentBuild,
  allowMissing = false,
): Promise<{ ok: boolean; missing: boolean; reason?: string }> {
  const release = entry.releases.find((item) => item.revision === build.revision);
  const canonical = store.buildDirectory(entry.id, build.revision);
  const attempt = build.installPath.slice(canonical.length);
  const ownsPath = build.installPath === canonical || (
    build.installPath.startsWith(canonical) && /^--[0-9a-f-]{36}$/u.test(attempt)
  );
  if (!release || !ownsPath || build.manifestPath !== join(build.installPath, release.manifestFileName)
    || build.artifactSha256 !== release.artifactSha256 || build.artifactUrl !== release.artifactUrl
    || build.tag !== release.tag || build.channel !== release.channel || build.version !== release.version
    || build.termsAcceptanceKey !== (entry.companionTerms?.requiresConsent ? entry.companionTerms.acceptanceKey : undefined)
    || !validManifestName(release.manifestFileName)) {
    return { ok: false, missing: false, reason: "The build does not match a reviewed package and owned path." };
  }
  try {
    const dirInfo = await lstat(build.installPath);
    if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
      return { ok: false, missing: false, reason: "Component install folder is linked or not a directory." };
    }
    if ((await realpath(build.installPath)) !== resolve(build.installPath)) {
      return { ok: false, missing: false, reason: "Component install folder has a linked ancestor." };
    }
    if ((await readdir(build.installPath)).some((name) => name !== release.manifestFileName)) {
      return { ok: false, missing: false, reason: "The component folder contains unrecognized files." };
    }
    const digest = await sha256RegularFile(build.manifestPath);
    if (digest !== build.artifactSha256) {
      return {
        ok: false,
        missing: false,
        reason: `Checksum mismatch for ${build.version} (expected ${build.artifactSha256.slice(0, 12)}, got ${digest.slice(0, 12)}).`,
      };
    }
    return { ok: true, missing: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: allowMissing, missing: true, reason: "Installed component files are missing from disk." };
    }
    return { ok: false, missing: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function validManifestName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(name);
}

export async function stageVerifiedComponentBuild(options: {
  readonly store: AccelerationComponentStore;
  readonly entry: AccelerationComponentCatalogEntry;
  readonly release: AccelerationComponentRelease;
  readonly channel: AccelerationComponentChannel;
  readonly fetchArtifact: typeof defaultFetchArtifact;
  readonly signal: AbortSignal;
  readonly commit: (build: AccelerationComponentBuild) => Promise<void>;
}): Promise<AccelerationComponentBuild> {
  const { store, entry, release, channel, fetchArtifact, signal } = options;
  if (!validManifestName(release.manifestFileName) || !/^[0-9a-f]{64}$/u.test(release.artifactSha256)) {
    throw new Error("The package lacks a valid reviewed artifact identity.");
  }
  const canonical = store.buildDirectory(entry.id, release.revision);
  const parent = dirname(canonical);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (await realpath(parent) !== parent) throw new Error("Component root has a linked ancestor.");
  const stagingDir = `${canonical}--${randomUUID()}`;
  await mkdir(stagingDir, { mode: 0o700 });
  const markerPath = join(stagingDir, ACCELERATION_COMPONENT_INCOMPLETE_MARKER);
  try {
    await writeRegularExclusive(markerPath, Buffer.from(`${release.revision}
`));
    const fetched = await fetchArtifact(entry, release, signal);
    signal.throwIfAborted();
    if (Object.keys(fetched.extraFiles ?? {}).length > 0) throw new Error("The package contains unpinned extra files.");
    const actualSha = sha256Buffer(fetched.payloadBytes);
    if (actualSha !== release.artifactSha256 || fetched.payloadBytes.byteLength !== release.sizeBytes) {
      throw new Error(`Checksum verification failed for ${entry.name} ${release.version}; the previous build was preserved.`);
    }
    const manifestPath = join(stagingDir, release.manifestFileName);
    await writeRegularExclusive(manifestPath, fetched.payloadBytes);
    const build: AccelerationComponentBuild = {
      version: release.version, tag: release.tag, revision: release.revision, channel,
      installPath: stagingDir, manifestPath, artifactUrl: release.artifactUrl,
      artifactSha256: actualSha, sizeBytes: release.sizeBytes, installedAt: new Date().toISOString(),
      ...(entry.companionTerms?.requiresConsent ? { termsAcceptanceKey: entry.companionTerms.acceptanceKey } : {}),
    };
    // Finish all fallible staging before the record rename makes the build visible.
    await unlink(markerPath);
    const verified = await verifyBuildOnDisk(store, entry, build);
    if (!verified.ok) throw new Error(`Post-stage verification failed: ${verified.reason}`);
    signal.throwIfAborted();
    await options.commit(build);
    return build;
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeComponentBuildOnDisk(
  store: AccelerationComponentStore, entry: AccelerationComponentCatalogEntry, build: AccelerationComponentBuild,
): Promise<void> {
  const check = await verifyBuildOnDisk(store, entry, build, true);
  if (!check.ok) throw new Error(`Removal refused: ${check.reason}`);
  if (!check.missing) await unlink(join(build.installPath, basename(build.manifestPath)));
  await rmdir(build.installPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function inspectComponentHealthOnDisk(
  store: AccelerationComponentStore,
  entry: AccelerationComponentCatalogEntry,
  state: ComponentRuntimeState,
): Promise<AccelerationComponentHealthCheck> {
  const checkedAt = new Date().toISOString();
  if (entry.storage === "builtin" || entry.storage === "embedded") {
    return defaultHealthFor(entry, { ...state, health: undefined });
  }
  if (state.damaged) {
    return {
      componentId: entry.id,
      state: "corrupted",
      checkedAt,
      sha256Verified: false,
      detail: state.message ?? "Component record is damaged.",
    };
  }
  if (state.record?.removalPending) {
    return { componentId: entry.id, state: "removal-pending", checkedAt, detail: "Incomplete removal pending retry." };
  }
  if (!state.record?.current) {
    if (entry.releases.length === 0) return defaultHealthFor(entry, state);
    return { componentId: entry.id, state: "not-installed", checkedAt, detail: `${entry.name} is not installed.` };
  }
  const check = await verifyBuildOnDisk(store, entry, state.record.current);
  return check.ok
    ? {
        componentId: entry.id,
        state: "healthy",
        checkedAt,
        revision: state.record.current.revision,
        sha256Verified: true,
        detail: `Verified ${state.record.current.version} (SHA-256 intact).`,
      }
    : {
        componentId: entry.id,
        state: check.missing ? "missing-files" : "corrupted",
        checkedAt,
        revision: state.record.current.revision,
        sha256Verified: false,
        detail: check.reason ?? "Component files failed integrity verification.",
      };
}

const DISK_HEADROOM_BYTES = 256 * 1024 ** 2;

export function latestReleaseForChannel(
  entry: AccelerationComponentCatalogEntry,
  channel: AccelerationComponentChannel,
): AccelerationComponentRelease | undefined {
  return entry.releases.filter((release) => release.channel === channel).at(-1);
}

export function buildComponentStatusView(options: {
  readonly entry: AccelerationComponentCatalogEntry;
  readonly state: ComponentRuntimeState;
  readonly channel: AccelerationComponentChannel;
  readonly consent: AccelerationComponentConsentEntry | undefined;
  readonly hostPlatform: string;
  readonly hostArch: string;
  readonly installedModels: readonly AccelerationTargetModelSummary[] | undefined;
  readonly loadedModelId: string | undefined;
  readonly selectionAvailable: boolean;
}): AccelerationComponentStatus {
  const { entry, state, channel, consent, hostPlatform, hostArch, installedModels, loadedModelId, selectionAvailable } = options;
  const latest = latestReleaseForChannel(entry, channel);
  const current = state.record?.current;
  const updateAvailable =
    current && latest && latest.revision !== current.revision && !state.record?.removalPending
      ? latest
      : undefined;
  return {
    id: entry.id,
    name: entry.name,
    familyLabel: entry.familyLabel,
    description: entry.description,
    storage: entry.storage,
    selectionField: entry.selectionField,
    sourceUrl: entry.sourceUrl,
    channel,
    ...(entry.companionTerms ? { companionTerms: entry.companionTerms } : {}),
    consentAccepted: consent !== undefined,
    ...(consent ? { consentAcceptedAt: consent.acceptedAt } : {}),
    releases: entry.releases,
    ...(current ? { current } : {}),
    ...(state.record?.previous ? { previous: state.record.previous } : {}),
    ...(updateAvailable ? { updateAvailable } : {}),
    selected: selectionAvailable && state.record?.selected === true,
    selectionAvailable,
    ...(state.record?.targetModelId ? { targetModelId: state.record.targetModelId } : {}),
    ...(state.record?.removalPending ? { removalPending: true } : {}),
    ...(state.damaged ? { recordDamaged: true } : {}),
    compatibility: evaluateAccelerationCompatibility(entry, {
      platform: hostPlatform,
      arch: hostArch,
      installedModels,
      ...(loadedModelId ? { loadedModelId } : {}),
    }),
    health: defaultHealthFor(entry, state),
    ...(state.message ? { message: state.message } : {}),
  };
}

export function buildComponentInstallPreview(options: {
  readonly store: AccelerationComponentStore;
  readonly entry: AccelerationComponentCatalogEntry;
  readonly state: ComponentRuntimeState;
  readonly release: AccelerationComponentRelease;
  readonly channel: AccelerationComponentChannel;
  readonly consent: AccelerationComponentConsentEntry | undefined;
  readonly inlineConsentKey: string | undefined;
  readonly hostPlatform: string;
  readonly hostArch: string;
  readonly offline: boolean;
  readonly freeBytes: number | undefined;
}): AccelerationComponentInstallPreview {
  const { store, entry, state, release, channel, consent, inlineConsentKey, hostPlatform, hostArch, offline, freeBytes } = options;
  const record = state.record;
  const terms = entry.companionTerms;
  if (!terms) throw new Error("Use Model Library to review the checkpoint’s actual terms and acquire it.");
  const kind: AccelerationComponentInstallPreview["kind"] =
    record?.previous?.revision === release.revision ? "swap" : record?.current ? "update" : "install";
  const consentAccepted =
    !terms.requiresConsent ||
    consent !== undefined ||
    inlineConsentKey === terms.acceptanceKey;
  const blockers: string[] = [];
  const host = `${hostPlatform}-${hostArch}`;
  if (!entry.platforms.includes(host)) {
    blockers.push(`${entry.name} is not supported on ${host}. Supported: ${entry.platforms.join(", ")}.`);
  }
  if (entry.storage === "builtin" || entry.storage === "embedded") {
    blockers.push(`${entry.name} is ${entry.storage} and does not require separate installation.`);
  }
  if (state.damaged) blockers.push("The component install record is damaged; repair or remove it first.");
  if (record?.removalPending) blockers.push("Finish the incomplete removal before installing or updating this component.");
  if (record?.current?.revision === release.revision) blockers.push(`${entry.name} ${release.version} is already installed.`);
  if (!consentAccepted) blockers.push(`Accept ${entry.name}'s separate companion terms (${terms.licenseId}) before installing.`);
  if (kind !== "swap") {
    if (offline) blockers.push("Work offline is on. Turn it off before downloading this component.");
    if (freeBytes !== undefined && freeBytes < release.sizeBytes + DISK_HEADROOM_BYTES) {
      blockers.push("Not enough free disk space for this acceleration component.");
    }
  }
  return {
    componentId: entry.id,
    name: entry.name,
    kind,
    channel,
    release,
    sourceUrl: entry.sourceUrl,
    installPath: store.buildDirectory(entry.id, release.revision),
    diskEstimateBytes: release.sizeBytes,
    ...(freeBytes !== undefined ? { freeBytes } : {}),
    companionTerms: terms,
    consentAccepted,
    blockers,
    notes: [
      `Verifies SHA-256 ${release.artifactSha256} before committing; corrupt or incomplete installs roll back automatically without altering existing builds.`,
      "Target model files and unrelated acceleration components are preserved.",
      "Installing a component verifies package integrity only; runtime loadability, output correctness, and speedup remain unverified until loaded.",
    ],
  };
}

export function consentReceiptFor(entry: AccelerationComponentCatalogEntry): AccelerationComponentConsentEntry {
  const terms = entry.companionTerms;
  if (!terms) throw new Error("This family has no separate package terms receipt.");
  return {
    componentId: entry.id,
    acceptanceKey: terms.acceptanceKey,
    licenseId: terms.licenseId,
    termsVersion: terms.termsVersion,
    scope: terms.scope,
    acceptedAt: new Date().toISOString(),
  };
}

export function resolveComponentRelease(
  entry: AccelerationComponentCatalogEntry,
  channelOf: (id: AccelerationComponentId) => AccelerationComponentChannel,
  revision?: string,
  channelOverride?: AccelerationComponentChannel,
): { release: AccelerationComponentRelease; channel: AccelerationComponentChannel } {
  const channel = channelOverride ?? channelOf(entry.id);
  if (revision) {
    const found = entry.releases.find((item) => item.revision === revision);
    if (!found) throw new Error(`Revision ${revision} is not in ${entry.name}'s reviewed release list.`);
    if (channelOverride && found.channel !== channelOverride) throw new Error("The reviewed channel does not match the selected revision.");
    return { release: found, channel: found.channel };
  }
  const latest = latestReleaseForChannel(entry, channel);
  if (!latest) throw new Error(`No reviewed ${channel} release is available for ${entry.name}.`);
  return { release: latest, channel };
}
