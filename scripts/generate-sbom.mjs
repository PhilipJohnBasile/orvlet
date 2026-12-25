#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// CycloneDX SBOM from the verified third-party inventory
// (specs/release-provenance-sbom.md). Pure and offline: reads
// third-party/inventory.json and the root package.json only.
//
//   node scripts/generate-sbom.mjs               SBOM JSON to stdout
//   node scripts/generate-sbom.mjs --write PATH  SBOM JSON to PATH
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const npmPurl = (name, version) =>
  `pkg:npm/${name.startsWith("@") ? "%40" + name.slice(1) : name}@${encodeURIComponent(version)}`;

export function buildSbom(inventory, rootManifest) {
  if (!inventory || !Array.isArray(inventory.packages)) {
    throw new Error("inventory.packages must be an array");
  }
  if (!rootManifest?.name || !rootManifest?.version) {
    throw new Error("root package.json must carry name and version");
  }
  const components = inventory.packages.map((entry) => {
    if (!entry?.name || !entry?.version) {
      throw new Error(`inventory package without name or version: ${JSON.stringify(entry)}`);
    }
    const component = {
      type: "library",
      "bom-ref": npmPurl(entry.name, entry.version),
      name: entry.name,
      version: entry.version,
      purl: npmPurl(entry.name, entry.version),
    };
    if (entry.license) component.licenses = [{ license: { id: entry.license } }];
    if (entry.repository) {
      component.externalReferences = [{ type: "vcs", url: entry.repository }];
    }
    const properties = (entry.notices ?? [])
      .filter((notice) => notice?.member && notice?.sha256)
      .map((notice) => ({ name: `orvlet:notice-sha256:${notice.member}`, value: notice.sha256 }));
    if (properties.length) component.properties = properties;
    return component;
  });
  components.sort((a, b) =>
    a.name === b.name ? a.version.localeCompare(b.version, "en") : a.name.localeCompare(b.name, "en"),
  );
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: {
        type: "application",
        "bom-ref": npmPurl(rootManifest.name, rootManifest.version),
        name: rootManifest.name,
        version: rootManifest.version,
        purl: npmPurl(rootManifest.name, rootManifest.version),
      },
      properties: [
        {
          name: "orvlet:sbom-scope",
          value:
            inventory.scope ??
            "Production dependency union across workspace distributions; not a per-installer SBOM.",
        },
        {
          name: "orvlet:review-required-records",
          value: String(inventory.reviewRequired?.length ?? 0),
        },
      ],
    },
    components,
  };
}

export function serializeSbom(inventory, rootManifest) {
  return `${JSON.stringify(buildSbom(inventory, rootManifest), null, 2)}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const inventory = JSON.parse(readFileSync(resolve(root, "third-party/inventory.json"), "utf8"));
  const rootManifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  const output = serializeSbom(inventory, rootManifest);
  const writeIndex = process.argv.indexOf("--write");
  if (writeIndex >= 0) {
    const target = process.argv[writeIndex + 1];
    if (!target) {
      process.stderr.write("Usage: generate-sbom.mjs [--write <path>]\n");
      process.exitCode = 2;
    } else writeFileSync(resolve(target), output);
  } else process.stdout.write(output);
}
