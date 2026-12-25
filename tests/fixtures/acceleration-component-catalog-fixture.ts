import { createHash } from "node:crypto";
import {
  ACCELERATION_COMPONENT_CATALOG,
  companionTermsCanonicalPayload,
  type AccelerationComponentCatalogEntry,
  type AccelerationComponentRelease,
} from "../../packages/shared/src/acceleration-components.js";

const url = "https://acceleration-fixture.invalid";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export const TEST_ACCELERATION_CATALOG = ACCELERATION_COMPONENT_CATALOG
  .filter((entry) => entry.id !== "external-draft")
  .map((entry) => {
    const downloadable = entry.storage === "companion";
    const terms = {
      licenseId: "Fixture terms",
      termsVersion: "test-v1",
      scope: downloadable ? "companion-card" as const : "bundled-engine" as const,
      summary: "Synthetic terms used to exercise local transaction controls.",
      url,
      requiresConsent: downloadable,
      evidenceSha256: sha256(`Synthetic terms for ${entry.id}`),
    };
    const releases = downloadable ? ["2.0.0", "2.1.0", "2.2.0-rc1"].map((version, index): AccelerationComponentRelease => ({
      version, tag: `v${version}`,
      revision: createHash("sha1").update(`${entry.id}:${version}`).digest("hex"),
      channel: index === 2 ? "preview" : "stable",
      publishedAt: "2026-11-20T00:00:00.000Z",
      artifactUrl: `${url}/${entry.id}/${version}`,
      artifactSha256: sha256(`${entry.id}:${version}`),
      sizeBytes: 1024,
      manifestFileName: "fixture.json",
    })) : [];
    return {
      ...entry,
      storage: downloadable ? "standalone" as const : entry.storage,
      sourceUrl: url,
      compatibleModelHints: ["qwen"],
      companionTerms: { ...terms, acceptanceKey: sha256(companionTermsCanonicalPayload(entry.id, terms)) },
      releases,
    } satisfies AccelerationComponentCatalogEntry;
  });
