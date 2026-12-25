// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure JS core for Row 2926 speed-quality frontier aggregation, Pareto math, validation,
// public-boundary scrubbing, and SVG generation. Shared by scripts/build-speed-quality-frontier.mjs
// and scripts/frontier-render-row2926.mjs.

export const REQUIRED_COMPETITOR_ENGINES = [
  "mlx-lm",
  "llama.cpp",
  "lm-studio",
  "ollama",
  "splash",
  "kapitsa",
  "mtplx",
  "omlx",
];

const ENGINE_LABELS = {
  orvlet: "Orvlet Engine",
  "orvlet-mlx": "Orvlet MLX",
  "orvlet-gguf": "Orvlet GGUF",
  "orvlet-mtp": "Orvlet MTP",
  "orvlet-dflash": "Orvlet DFlash2",
  "orvlet-compiled": "Orvlet Compiled",
  "orvlet-tuned": "Orvlet Tuned",
  "mlx-lm": "mlx-lm",
  "llama.cpp": "llama.cpp",
  "lm-studio": "LM Studio",
  ollama: "Ollama",
  splash: "Splash",
  kapitsa: "Kapitsa",
  mtplx: "MTPLX",
  omlx: "oMLX",
  "rapid-mlx": "rapid-mlx",
};

const ENGINE_ALIASES = {
  mlx_lm: "mlx-lm",
  "mlx-lm-mtp-cell": "mlx-lm",
  "llama-server": "llama.cpp",
  "llama.cpp": "llama.cpp",
  "lm studio": "lm-studio",
  lmstudio: "lm-studio",
  "lm-studio": "lm-studio",
  omlx: "omlx",
  mtplx: "mtplx",
  "mtplx-mtp": "mtplx",
  "mtplx-ar": "mtplx-ar",
  ollama: "ollama",
  splash: "splash",
  kapitsa: "kapitsa",
  "rapid-mlx": "rapid-mlx",
  "orvlet-mlx-mtp-cell": "orvlet-mtp",
};

export const round1 = (value) => Math.round(value * 10) / 10;
export const round3 = (value) => Math.round(value * 1000) / 1000;

export function isOrvletVariant(engine) {
  return String(engine).toLowerCase().startsWith("orvlet");
}

export function normalizeEngineId(raw) {
  const lowered = String(raw).trim().toLowerCase();
  return ENGINE_ALIASES[lowered] ?? lowered;
}

export function engineDisplayName(engine) {
  const canonical = normalizeEngineId(engine);
  return ENGINE_LABELS[canonical] ?? String(engine);
}

export function isScoredPoint(point) {
  return (
    point &&
    Number.isFinite(point.decodeTps) &&
    point.decodeTps > 0 &&
    typeof point.quality === "number" &&
    Number.isFinite(point.quality) &&
    point.quality >= 0 &&
    point.quality <= 1
  );
}

/** True when `a` is at least as fast and as good as `b` and strictly better on one axis. */
export function dominates(a, b) {
  if (!isScoredPoint(a) || !isScoredPoint(b)) return false;
  return (
    a.decodeTps >= b.decodeTps &&
    a.quality >= b.quality &&
    (a.decodeTps > b.decodeTps || a.quality > b.quality)
  );
}

/** Non-dominated 2D Pareto frontier over scored points, fastest first. */
export function frontier(points) {
  const scored = points.filter(isScoredPoint);
  return scored
    .filter((p) => !scored.some((q) => q !== p && dominates(q, p)))
    .sort((a, b) => b.decodeTps - a.decodeTps || b.quality - a.quality);
}

function fastestPoint(points) {
  let best = null;
  for (const point of points) {
    if (!Number.isFinite(point.decodeTps) || point.decodeTps <= 0) continue;
    if (!best || point.decodeTps > best.decodeTps) best = point;
  }
  return best;
}

/** Honest standing against competing engines for one model family. */
export function standing(orvletPoints, competitorPoints) {
  const allPoints = [...orvletPoints, ...competitorPoints];
  const qualityMeasuredCount = allPoints.filter(isScoredPoint).length;
  if (allPoints.length === 0) {
    return { status: "unmeasured", frontier: [], onOrBeyond: false, qualityMeasuredCount: 0, gap: null };
  }

  const scoredOrvlet = orvletPoints.filter(isScoredPoint);
  const scoredCompetitors = competitorPoints.filter(isScoredPoint);

  if (scoredOrvlet.length > 0 && scoredCompetitors.length > 0) {
    const compEdge = frontier(scoredCompetitors);
    const orvletEdge = frontier(scoredOrvlet);
    const onOrBeyond = orvletEdge.some((o) => !scoredCompetitors.some((c) => dominates(c, o)));
    if (onOrBeyond) {
      return {
        status: "on-frontier",
        frontier: compEdge.map((p) => p.engine),
        onOrBeyond: true,
        qualityMeasuredCount,
        gap: null,
      };
    }
    const candidates = orvletEdge.flatMap((o) =>
      scoredCompetitors.filter((c) => dominates(c, o)).map((c) => ({ o, c })),
    );
    candidates.sort(
      (x, y) =>
        x.c.decodeTps - x.o.decodeTps - (y.c.decodeTps - y.o.decodeTps) ||
        x.c.quality - x.o.quality - (y.c.quality - y.o.quality),
    );
    const nearest = candidates[0];
    const decodeDelta = nearest ? round1(nearest.c.decodeTps - nearest.o.decodeTps) : 0;
    const qualityDelta = nearest ? round3(nearest.c.quality - nearest.o.quality) : 0;
    return {
      status: "trailing",
      frontier: compEdge.map((p) => p.engine),
      onOrBeyond: false,
      qualityMeasuredCount,
      gap: nearest
        ? {
            against: nearest.c.engine,
            orvletVariant: nearest.o.engine,
            decodeTps: decodeDelta,
            quality: qualityDelta,
            basis: "speed-and-quality",
            summary: `${engineDisplayName(nearest.o.engine)} trails ${engineDisplayName(nearest.c.engine)} by ${decodeDelta} tok/s and ${Math.round(qualityDelta * 100)} percentage points.`,
          }
        : null,
    };
  }

  const bestCompetitor = fastestPoint(competitorPoints);
  const bestOrvlet = fastestPoint(orvletPoints);

  if (!bestOrvlet && bestCompetitor) {
    return {
      status: "trailing",
      frontier: [bestCompetitor.engine],
      onOrBeyond: false,
      qualityMeasuredCount,
      gap: {
        against: bestCompetitor.engine,
        orvletVariant: null,
        decodeTps: round1(bestCompetitor.decodeTps),
        quality: bestCompetitor.quality,
        basis: "orvlet-missing",
        summary: `Orvlet has no successful run on this family while ${engineDisplayName(bestCompetitor.engine)} reached ${round1(bestCompetitor.decodeTps)} tok/s.`,
      },
    };
  }

  if (bestOrvlet && bestCompetitor) {
    if (bestCompetitor.decodeTps > bestOrvlet.decodeTps) {
      const decodeDelta = round1(bestCompetitor.decodeTps - bestOrvlet.decodeTps);
      return {
        status: "trailing",
        frontier: [bestCompetitor.engine],
        onOrBeyond: false,
        qualityMeasuredCount,
        gap: {
          against: bestCompetitor.engine,
          orvletVariant: bestOrvlet.engine,
          decodeTps: decodeDelta,
          quality: null,
          basis: "speed-only",
          summary: `${engineDisplayName(bestOrvlet.engine)} trails ${engineDisplayName(bestCompetitor.engine)} by ${decodeDelta} tok/s (same-Mac speed receipt; quality suite unmeasured).`,
        },
      };
    }
    return {
      status: "partial",
      frontier: [bestCompetitor.engine],
      onOrBeyond: false,
      qualityMeasuredCount,
      gap: null,
    };
  }

  return {
    status: "partial",
    frontier: [],
    onOrBeyond: false,
    qualityMeasuredCount,
    gap: null,
  };
}

export function validateSnapshot(snapshot) {
  const errors = [];
  if (!snapshot || typeof snapshot !== "object") return { ok: false, errors: ["snapshot must be an object"] };
  if (snapshot.row !== 2926) errors.push("snapshot.row must equal 2926");
  if (!Array.isArray(snapshot.families)) return { ok: false, errors: [...errors, "snapshot.families must be an array"] };

  const seenFamilies = new Set();
  for (const family of snapshot.families) {
    if (!family?.family) {
      errors.push("family missing id");
      continue;
    }
    if (seenFamilies.has(family.family)) errors.push(`duplicate family ${family.family}`);
    seenFamilies.add(family.family);

    const seenEngines = new Set();
    for (const point of family.points ?? []) {
      if (seenEngines.has(point.engine)) errors.push(`${family.family}: duplicate engine ${point.engine}`);
      seenEngines.add(point.engine);
      if (!Number.isFinite(point.decodeTps) || point.decodeTps <= 0) {
        errors.push(`${family.family}/${point.engine}: decodeTps must be finite > 0`);
      }
      if (point.prefillTps !== null && (!Number.isFinite(point.prefillTps) || point.prefillTps <= 0)) {
        errors.push(`${family.family}/${point.engine}: prefillTps must be null or finite > 0`);
      }
      if (point.quality !== null && (!Number.isFinite(point.quality) || point.quality < 0 || point.quality > 1)) {
        errors.push(`${family.family}/${point.engine}: quality must be null or in [0, 1]`);
      }
    }
    const orvlet = (family.points ?? []).filter((p) => isOrvletVariant(p.engine));
    const competitors = (family.points ?? []).filter((p) => !isOrvletVariant(p.engine));
    const computed = standing(orvlet, competitors);
    if (family.onOrBeyond !== computed.onOrBeyond) {
      errors.push(`${family.family}: onOrBeyond mismatch (${family.onOrBeyond} vs ${computed.onOrBeyond})`);
    }
    if (family.status !== computed.status) {
      errors.push(`${family.family}: status mismatch (${family.status} vs ${computed.status})`);
    }
    if (!family.onOrBeyond && (!family.plan || !family.plan.trim())) {
      errors.push(`${family.family}: missing remediation plan`);
    }
  }
  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
}

/** Scrub internal receipt paths and private development IDs for the public website dataset. */
export function sanitizeSnapshotForPublic(snapshot) {
  const scrubText = (text) =>
    text
      ? String(text)
          .replace(/\bSCARS\s+\d+\b/gi, "profile isolation guard")
          .replace(/\brow\s*#?\d{2,}\b/gi, "frontier benchmark")
          .replace(/\bscripts\/frontier-bench-row2926\.mjs\b/g, "the local frontier benchmark runner")
          .replace(/\bscripts\/build-speed-quality-frontier\.mjs\b/g, "the frontier aggregator")
          .replace(/\bdocs\/parity-workstreams\/receipts\/[^\s)]+/g, "local benchmark record")
          .replace(/\bv\d{3,}\b/gi, "current release")
      : text;

  return {
    generatedAt: snapshot.generatedAt,
    machine: snapshot.machine,
    suiteItems: snapshot.suiteItems,
    metric: snapshot.metric,
    requiredCompetitors: [...snapshot.requiredCompetitors],
    families: snapshot.families.map((family) => ({
      family: family.family,
      displayName: family.displayName,
      checkpoint: family.checkpoint,
      measuredAt: family.measuredAt,
      machine: family.machine,
      points: family.points.map((point) => ({
        engine: point.engine,
        decodeTps: point.decodeTps,
        prefillTps: point.prefillTps,
        quality: point.quality,
        qualityMetric: point.qualityMetric ?? null,
        parityNote: point.parityNote ?? null,
      })),
      notMeasured: family.notMeasured.map((entry) => ({
        engine: entry.engine,
        reason: scrubText(entry.reason),
      })),
      frontier: [...family.frontier],
      status: family.status,
      onOrBeyond: family.onOrBeyond,
      qualityMeasuredCount: family.qualityMeasuredCount,
      gap: family.gap
        ? {
            against: family.gap.against,
            orvletVariant: family.gap.orvletVariant,
            decodeTps: family.gap.decodeTps,
            quality: family.gap.quality,
            basis: family.gap.basis,
            summary: scrubText(family.gap.summary),
          }
        : null,
      plan: scrubText(family.plan),
    })),
  };
}

const escXml = (value) =>
  String(value).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");

/** Render a standalone multi-panel SVG summary (used as static asset fallback). */
export function renderFrontierSvg(snapshot) {
  const families = snapshot.families;
  const width = 380;
  const height = 250;
  const padLeft = 48;
  const padRight = 20;
  const padTop = 30;
  const padBottom = 56;
  const cols = Math.min(2, Math.max(1, families.length));
  const rows = Math.ceil(families.length / cols) || 1;
  const parts = [];

  families.forEach((f, index) => {
    const ox = (index % cols) * width;
    const oy = Math.floor(index / cols) * height;
    const maxX = Math.max(1, ...f.points.map((p) => p.decodeTps)) * 1.18;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;
    const x = (v) => ox + padLeft + (v / maxX) * plotW;
    const y = (q) => oy + padTop + (1 - q) * plotH;
    const unmeasuredY = oy + height - 28;
    const statusLabel =
      f.status === "on-frontier"
        ? "On frontier"
        : f.status === "trailing"
          ? "Gap listed"
          : f.status === "partial"
            ? "Partial"
            : "Unmeasured";
    parts.push(
      `<g><text x="${ox + padLeft}" y="${oy + 18}" class="t">${escXml(f.displayName ?? f.family)} — ${statusLabel}</text>`,
    );
    parts.push(
      `<line x1="${ox + padLeft}" y1="${y(0)}" x2="${ox + width - padRight}" y2="${y(0)}" class="a"/>`,
      `<line x1="${ox + padLeft}" y1="${y(0)}" x2="${ox + padLeft}" y2="${y(1)}" class="a"/>`,
      `<line x1="${ox + padLeft}" y1="${unmeasuredY}" x2="${ox + width - padRight}" y2="${unmeasuredY}" class="u"/>`,
    );
    parts.push(
      `<text x="${ox + padLeft - 6}" y="${y(1) + 3}" text-anchor="end" class="l">100%</text>`,
      `<text x="${ox + padLeft - 6}" y="${y(0) + 3}" text-anchor="end" class="l">0%</text>`,
      `<text x="${ox + padLeft - 6}" y="${unmeasuredY + 3}" text-anchor="end" class="l">n/a</text>`,
      `<text x="${ox + padLeft + plotW / 2}" y="${oy + height - 6}" text-anchor="middle" class="l">decode tok/s (max ${Math.round(maxX)})</text>`,
    );
    const edge = f.points
      .filter((p) => f.frontier.includes(p.engine) && isScoredPoint(p))
      .sort((a, b) => a.decodeTps - b.decodeTps);
    if (edge.length > 1) {
      parts.push(
        `<polyline class="f" points="${edge.map((p) => `${x(p.decodeTps).toFixed(1)},${y(p.quality).toFixed(1)}`).join(" ")}"/>`,
      );
    }
    for (const p of f.points) {
      const px = x(p.decodeTps);
      const py = isScoredPoint(p) ? y(p.quality) : unmeasuredY;
      const isOrvlet = isOrvletVariant(p.engine);
      const qualityText = isScoredPoint(p) ? `${Math.round(p.quality * 100)}% quality` : "quality unmeasured";
      parts.push(
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.5" class="${isOrvlet ? "o" : "c"}"><title>${escXml(`${engineDisplayName(p.engine)}: ${p.decodeTps} tok/s, ${qualityText}`)}</title></circle>`,
      );
    }
    parts.push("</g>");
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${cols * width} ${rows * height}" role="img" aria-label="Speed and quality frontier per model family">
<style>.t{font:600 12px system-ui,sans-serif;fill:currentColor}.l{font:10px system-ui,sans-serif;fill:currentColor;opacity:.75}.a{stroke:currentColor;opacity:.4}.u{stroke:currentColor;stroke-dasharray:2 3;opacity:.35}.f{fill:none;stroke:currentColor;stroke-dasharray:4 3;opacity:.55}.o{fill:#050608;stroke:#E02638;stroke-width:1.5}.c{fill:none;stroke:currentColor;stroke-width:1.6}</style>
${parts.join("\n")}
</svg>
`;
}
