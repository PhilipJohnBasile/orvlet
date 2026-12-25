// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure domain builders for Project Parity Ledger starter templates, bundle import parsing,
 * and lossless delta-encoded source-audit shard decoding (specs/project-parity-ledger.md).
 */
import type {
  ParityComparatorMapping,
  ParityComparatorProduct,
  ParityLedgerMeta,
  ParityRow,
  ParityTemplateId,
  ParityVersion,
} from "@orvlet/shared/parity-ledger";

export interface TemplateSeed {
  meta: ParityLedgerMeta;
  baseRows: ParityRow[];
  versions: ParityVersion[];
  comparators: ParityComparatorProduct[];
  mappings: ParityComparatorMapping[];
}

export function slugifyProjectName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "project-parity-ledger";
}

export function isoDateUTC(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function buildDefaultMeta(params: {
  projectName: string;
  subtitle?: string;
  description?: string;
  ownerLabel?: string;
  now: Date;
  groups?: Record<string, string>;
  appAliases?: Record<string, string>;
  appDisplayNames?: Record<string, string>;
}): ParityLedgerMeta {
  const iso = params.now.toISOString();
  return {
    schemaVersion: 1,
    projectName: params.projectName.trim() || "Project Parity Ledger",
    subtitle: params.subtitle?.trim() || "Capability audit & source-verified parity matrix",
    description:
      params.description?.trim() ||
      "Append-only feature parity, evidence, and byte-pinned source audit ledger.",
    ownerLabel: params.ownerLabel?.trim() || "Project owner",
    createdUTC: iso,
    updatedUTC: iso,
    groups: params.groups ?? {
      core: "Core workflows",
      dx: "Developer experience",
      sec: "Security & governance",
      perf: "Performance & reliability",
    },
    ...(params.appAliases && Object.keys(params.appAliases).length > 0 ? { appAliases: params.appAliases } : {}),
    ...(params.appDisplayNames && Object.keys(params.appDisplayNames).length > 0
      ? { appDisplayNames: params.appDisplayNames }
      : {}),
  };
}

export function buildTemplateSeed(params: {
  projectName: string;
  subtitle?: string;
  description?: string;
  ownerLabel?: string;
  templateId: ParityTemplateId;
  now: Date;
}): TemplateSeed {
  const date = isoDateUTC(params.now);
  const name = params.projectName.trim() || "Project Parity Ledger";

  if (params.templateId === "blank") {
    const meta = buildDefaultMeta({ ...params, projectName: name });
    return {
      meta,
      baseRows: [],
      versions: [
        {
          id: "v1",
          date,
          title: "Initial baseline",
          notes: [`Initialized empty parity ledger for ${name}.`],
          changes: [],
        },
      ],
      comparators: [],
      mappings: [],
    };
  }

  if (params.templateId === "client-delivery") {
    const meta = buildDefaultMeta({
      ...params,
      projectName: name,
      subtitle: params.subtitle || "Client deliverable acceptance & sign-off ledger",
      ownerLabel: params.ownerLabel || "Client stakeholder",
      groups: {
        m1: "Milestone 1 · Foundation",
        m2: "Milestone 2 · Core product",
        qa: "QA & security sign-off",
        ops: "Launch & handover",
      },
    });
    const baseRows: ParityRow[] = [
      {
        app: "Core Web App",
        g: "m1",
        feature: "Authentication, role isolation, and session expiry",
        what: "Sign-in, role-based access enforcement, and idle session revocation pass automated integration tests.",
        status: "Have",
        size: "M",
        evidence: "Initial architecture review and baseline auth test suite green.",
      },
      {
        app: "Core Web App",
        g: "m2",
        feature: "End-to-end data export with audit trail",
        what: "Users export CSV/JSON reports without blocking the UI thread and each export writes an immutable audit entry.",
        status: "Partial",
        size: "M",
        evidence: "CSV serializer and audit table implemented in local staging.",
        notes: "Remaining: add streaming JSON export for >50k rows and verify download integrity checksum.",
      },
      {
        app: "Launch & Ops",
        g: "ops",
        feature: "Production DNS cutover and TLS certificate verification",
        what: "Custom domain resolves to production ingress with HSTS enabled and zero mixed-content warnings.",
        status: "Blocked on owner",
        size: "S",
        evidence: "Staging TLS certificate verified.",
        ownerPrerequisite: "Client infrastructure owner must add the TXT/CNAME DNS records and confirm cutover window.",
      },
    ];
    return {
      meta,
      baseRows,
      versions: [
        {
          id: "v1",
          date,
          title: "Initial client delivery baseline",
          notes: [`Seeded ${baseRows.length} milestone acceptance rows for ${name}.`],
          changes: [],
        },
      ],
      comparators: [
        { name: "Core Web App", group: "m2" },
        { name: "Launch & Ops", group: "ops" },
      ],
      mappings: [],
    };
  }

  if (params.templateId === "release-readiness") {
    const meta = buildDefaultMeta({
      ...params,
      projectName: name,
      subtitle: params.subtitle || "Release readiness & verification gate ledger",
      groups: {
        func: "Functional completeness",
        sec: "Security & privacy",
        a11y: "Accessibility & UX",
        rel: "Packaging & rollback",
      },
    });
    const baseRows: ParityRow[] = [
      {
        app: "Release Gate",
        g: "func",
        feature: "Zero critical regressions across core user journeys",
        what: "All smoke and end-to-end scenarios pass cleanly against the release candidate build.",
        status: "Have",
        size: "M",
        evidence: "Automated CI matrix green on candidate commit.",
      },
      {
        app: "Release Gate",
        g: "sec",
        feature: "Dependency audit and secret scanning clean",
        what: "Zero high/critical advisories in lockfile and zero credentials present in release artifacts.",
        status: "Partial",
        size: "S",
        evidence: "Static secret scan completed with 0 findings.",
        notes: "Remaining: resolve transitive dependency advisory and attach signed SBOM artifact.",
      },
      {
        app: "Release Gate",
        g: "a11y",
        feature: "Keyboard navigation and WCAG AA contrast across light & dark themes",
        what: "Every primary workflow is keyboard operable with visible focus rings and >= 4.5:1 text contrast.",
        status: "Missing",
        size: "M",
        evidence: "Audit not yet executed on release candidate.",
        notes: "Remaining: verify modal focus traps, screen-reader landmarks, and dark/light contrast pairs.",
      },
      {
        app: "Release Gate",
        g: "rel",
        feature: "Signed production artifact and verified rollback playbook",
        what: "Notarized/signed release package installs cleanly on a fresh machine and rollback script restores prior version.",
        status: "Blocked on owner",
        size: "S",
        evidence: "Unsigned build tested locally.",
        ownerPrerequisite: "Release owner must sign artifacts with production certificate and confirm rollback drill.",
      },
    ];
    return {
      meta,
      baseRows,
      versions: [
        {
          id: "v1",
          date,
          title: "Release readiness baseline",
          notes: [`Created ${baseRows.length} release-readiness gates for ${name}.`],
          changes: [],
        },
      ],
      comparators: [{ name: "Release Gate", group: "rel" }],
      mappings: [],
    };
  }

  // Default: "competitive-parity"
  const meta = buildDefaultMeta({
    ...params,
    projectName: name,
    subtitle: params.subtitle || "Competitive capability parity & evidence ledger",
  });
  const baseRows: ParityRow[] = [
    {
      app: "Reference App A",
      g: "core",
      feature: "Instant keyboard command palette across all views",
      what: "Single shortcut opens fuzzy search over every navigation view, action, and recent workspace item.",
      status: "Have",
      size: "S",
      evidence: "Implemented and verified with keyboard focus and accessibility tests.",
    },
    {
      app: "Reference App A",
      g: "dx",
      feature: "Offline-first local persistence with conflict-free export",
      what: "All project state persists locally without requiring cloud login and exports cleanly to portable files.",
      status: "Partial",
      size: "M",
      evidence: "Local persistence complete; atomic lock protection verified.",
      notes: "Remaining: verify round-trip re-import from exported bundle on a clean workspace.",
    },
    {
      app: "Reference App B",
      g: "sec",
      feature: "Fail-closed path containment and cryptographic artifact verification",
      what: "Every external path stays inside the workspace root and pinned file SHA-256 hashes verify before promotion.",
      status: "Missing",
      size: "M",
      evidence: "Design spec approved; implementation queued.",
      notes: "Remaining: add symlink escape tests and SHA-256 verification report.",
    },
    {
      app: "Reference App B",
      g: "perf",
      feature: "Measured startup and memory ceiling on target hardware",
      what: "Cold start completes under budget with reproducible hardware benchmark receipts.",
      status: "Blocked on owner",
      size: "S",
      evidence: "Synthetic CI checks pass.",
      ownerPrerequisite: "Owner must run physical hardware benchmark harness and archive raw timing receipt.",
    },
  ];
  return {
    meta,
    baseRows,
    versions: [
      {
        id: "v1",
        date,
        title: "First parity audit",
        notes: [`Initialized competitive parity ledger for ${name} with ${baseRows.length} starter rows.`],
        changes: [],
      },
    ],
    comparators: [
      { name: "Reference App A", group: "core" },
      { name: "Reference App B", group: "sec" },
    ],
    mappings: [
      {
        app: "Reference App B",
        g: "core",
        feature: "Quick command launcher",
        what: "Keyboard launcher overlapping Reference App A command palette.",
        ledgerRow: 0,
      },
    ],
  };
}
