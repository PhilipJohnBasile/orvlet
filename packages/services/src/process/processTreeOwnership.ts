import type { ChildProcess } from "node:child_process";
import {
  captureProcessTreeSnapshot,
  filterCurrentProcessIdentities,
} from "#src/process/processTreeSnapshot.js";
import {
  captureProcessTreeSnapshotAsync,
  createProcessTableLoader,
  filterCurrentProcessIdentitiesAsync,
  type ProcessTableLoader,
} from "#src/process/processTreeSnapshotAsync.js";
import type {
  ProcessIdentity,
  ProcessTreeOwnershipResolution,
  ProcessTreeTerminatorOptions,
} from "#src/process/processTreeTypes.js";

function hasChildExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function mergeIdentities(...groups: readonly (readonly ProcessIdentity[])[]): ProcessIdentity[] {
  const identitiesByPid = new Map<number, ProcessIdentity>();
  for (const identities of groups) {
    for (const identity of identities) {
      identitiesByPid.set(identity.pid, identity);
    }
  }
  return [...identitiesByPid.values()];
}

function captureLiveIdentities(
  child: ChildProcess,
  options: ProcessTreeTerminatorOptions,
): ProcessIdentity[] {
  if (hasChildExited(child)) {
    return [];
  }
  return [...(captureProcessTreeSnapshot(child, options)?.identities ?? [])];
}

function isSameProcessIdentity(left: ProcessIdentity, right: ProcessIdentity): boolean {
  return (
    left.pid === right.pid &&
    left.startTime === right.startTime &&
    left.processGroupId === right.processGroupId
  );
}

export function resolveCurrentOwnedIdentities(
  child: ChildProcess,
  knownIdentities: readonly ProcessIdentity[],
  options: ProcessTreeTerminatorOptions,
  allowRootDiscovery = true,
): ProcessTreeOwnershipResolution {
  const rootPid = child.pid!;
  const knownRootIdentity = knownIdentities.find((identity) => identity.pid === rootPid);
  const childHasNotExited = !hasChildExited(child);
  // root PID in exit Return to Fall JS You may also enter the delayed recycling window.
  // No fixed root When identity or pre-life identity is no longer matched, it is forbidden to go naked PID Catching fresh tree.
  if (!childHasNotExited) {
    return {
      childStillOwned: false,
      currentIdentities: filterCurrentProcessIdentities(knownIdentities, options),
      knownIdentities: [...knownIdentities],
    };
  }

  if (knownRootIdentity) {
    const rootIdentityStillCurrent =
      filterCurrentProcessIdentities([knownRootIdentity], options).length === 1;
    if (!rootIdentityStillCurrent) {
      return {
        childStillOwned: false,
        currentIdentities: filterCurrentProcessIdentities(knownIdentities, options),
        knownIdentities: [...knownIdentities],
      };
    }
  }

  if (!knownRootIdentity && !allowRootDiscovery) {
    // The first survey failed force timer The midway again rootPid establishment of identity,
    // The original PID When reused, the unrelated process tree will be recognized runtime; The recycling must be permanent fail closed.
    return {
      childStillOwned: false,
      currentIdentities: [],
      knownIdentities: [],
    };
  }

  const freshIdentities = captureLiveIdentities(child, options);
  const freshRootIdentity = freshIdentities.find((identity) => identity.pid === rootPid);
  if (!knownRootIdentity && !freshRootIdentity) {
    return {
      childStillOwned: false,
      currentIdentities: [],
      knownIdentities: [],
    };
  }
  if (
    knownRootIdentity &&
    freshRootIdentity &&
    !isSameProcessIdentity(knownRootIdentity, freshRootIdentity)
  ) {
    return {
      childStillOwned: false,
      currentIdentities: filterCurrentProcessIdentities(knownIdentities, options),
      knownIdentities: [...knownIdentities],
    };
  }
  const mergedIdentities = mergeIdentities(
    knownIdentities,
    freshRootIdentity ? freshIdentities : [],
  );
  const currentIdentities = filterCurrentProcessIdentities(mergedIdentities, options);
  return {
    // root It may be verified at the previous time fresh capture The end of the day; only the end
    // The recovery collection is included root, Can be to root PID/PGID Send signals, prohibiting trust in the expired bull state.
    childStillOwned: currentIdentities.some((identity) => identity.pid === rootPid),
    currentIdentities,
    knownIdentities: mergedIdentities,
  };
}

/**
 * Asynchronous counterpart of `resolveCurrentOwnedIdentities` with the same decisions. Every check
 * reads the one table from `loadTable`, so a resolution costs at most one `ps` call. If the child
 * exits while the resolution awaits, the result falls back to the exited-child branch (nothing is
 * treated as still owned), so the async path never signals more than the synchronous one would.
 */
export async function resolveCurrentOwnedIdentitiesAsync(
  child: ChildProcess,
  knownIdentities: readonly ProcessIdentity[],
  options: ProcessTreeTerminatorOptions,
  allowRootDiscovery = true,
  loadTable: ProcessTableLoader = createProcessTableLoader(options),
): Promise<ProcessTreeOwnershipResolution> {
  const resolution = await resolveOwnedIdentitiesFromTable(
    child,
    knownIdentities,
    options,
    allowRootDiscovery,
    loadTable,
  );
  if (resolution.childStillOwned && hasChildExited(child)) {
    return exitedChildResolution(knownIdentities, options, loadTable);
  }
  return resolution;
}

async function exitedChildResolution(
  knownIdentities: readonly ProcessIdentity[],
  options: ProcessTreeTerminatorOptions,
  loadTable: ProcessTableLoader,
): Promise<ProcessTreeOwnershipResolution> {
  return {
    childStillOwned: false,
    currentIdentities: await filterCurrentProcessIdentitiesAsync(knownIdentities, options, loadTable),
    knownIdentities: [...knownIdentities],
  };
}

async function resolveOwnedIdentitiesFromTable(
  child: ChildProcess,
  knownIdentities: readonly ProcessIdentity[],
  options: ProcessTreeTerminatorOptions,
  allowRootDiscovery: boolean,
  loadTable: ProcessTableLoader,
): Promise<ProcessTreeOwnershipResolution> {
  const rootPid = child.pid!;
  const knownRootIdentity = knownIdentities.find((identity) => identity.pid === rootPid);
  if (hasChildExited(child)) {
    return exitedChildResolution(knownIdentities, options, loadTable);
  }

  if (knownRootIdentity) {
    const rootIdentityStillCurrent =
      (await filterCurrentProcessIdentitiesAsync([knownRootIdentity], options, loadTable))
        .length === 1;
    if (!rootIdentityStillCurrent) {
      return exitedChildResolution(knownIdentities, options, loadTable);
    }
  }

  if (!knownRootIdentity && !allowRootDiscovery) {
    return { childStillOwned: false, currentIdentities: [], knownIdentities: [] };
  }

  const freshIdentities = hasChildExited(child)
    ? []
    : [...((await captureProcessTreeSnapshotAsync(child, options, loadTable))?.identities ?? [])];
  const freshRootIdentity = freshIdentities.find((identity) => identity.pid === rootPid);
  if (!knownRootIdentity && !freshRootIdentity) {
    return { childStillOwned: false, currentIdentities: [], knownIdentities: [] };
  }
  if (
    knownRootIdentity &&
    freshRootIdentity &&
    !isSameProcessIdentity(knownRootIdentity, freshRootIdentity)
  ) {
    return exitedChildResolution(knownIdentities, options, loadTable);
  }
  const mergedIdentities = mergeIdentities(
    knownIdentities,
    freshRootIdentity ? freshIdentities : [],
  );
  const currentIdentities = await filterCurrentProcessIdentitiesAsync(
    mergedIdentities,
    options,
    loadTable,
  );
  return {
    childStillOwned: currentIdentities.some((identity) => identity.pid === rootPid),
    currentIdentities,
    knownIdentities: mergedIdentities,
  };
}
