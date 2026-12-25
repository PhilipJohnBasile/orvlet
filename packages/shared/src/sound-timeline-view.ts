/** Text and SVG drawings of the timeline (specs/sound-timeline.md). Pure. */
import { projectEndSeconds, type SoundProject } from "./sound-project.js";

const COLUMNS = 64;

/** One row per track on a common axis. `/` fade-in, `\` fade-out, `~` looped body, `=` body. */
export function renderTimelineText(project: SoundProject): string {
  const end = Math.max(projectEndSeconds(project), 0.001);
  const column = (seconds: number) => Math.min(COLUMNS - 1, Math.max(0, Math.round((seconds / end) * (COLUMNS - 1))));
  const lines = [`Project "${project.name}"  ${end.toFixed(3)} s  ${project.sampleRate} Hz`, ""];
  const label = Math.max(8, ...project.tracks.map((track) => track.name.length));
  const axis = `${" ".repeat(label + 2)}0s${" ".repeat(Math.max(1, COLUMNS - 2 - end.toFixed(1).length - 1))}${end.toFixed(1)}s`;
  lines.push(axis);
  for (const track of project.tracks) {
    const row = Array.from({ length: COLUMNS }, () => ".");
    for (const clip of project.clips.filter((candidate) => candidate.trackId === track.id)) {
      const from = column(clip.startSeconds);
      const to = Math.max(from, column(clip.startSeconds + clip.durationSeconds));
      for (let index = from; index <= to; index += 1) row[index] = clip.loop ? "~" : "=";
      const fadeInCols = Math.round((clip.fadeInSeconds / end) * (COLUMNS - 1));
      const fadeOutCols = Math.round((clip.fadeOutSeconds / end) * (COLUMNS - 1));
      for (let index = 0; index < Math.max(fadeInCols, clip.fadeInSeconds > 0 ? 1 : 0); index += 1) if (from + index <= to) row[from + index] = "/";
      for (let index = 0; index < Math.max(fadeOutCols, clip.fadeOutSeconds > 0 ? 1 : 0); index += 1) if (to - index >= from) row[to - index] = "\\";
      row[from] = "[";
      if (!(clip.fadeOutSeconds > 0 && to > from)) row[to] = "]";
    }
    lines.push(`${track.name.padEnd(label)}${track.muted ? "m" : " "} |${row.join("")}|`);
  }
  lines.push("", "clip            track     start     end     dur   offset  loop  fade-in  fade-out  gain");
  for (const clip of [...project.clips].sort((a, b) => a.startSeconds - b.startSeconds || a.id.localeCompare(b.id))) {
    const cell = (value: number) => value.toFixed(3).padStart(7);
    lines.push(
      `${clip.id.padEnd(15)} ${clip.trackId.padEnd(8)} ${cell(clip.startSeconds)} ${cell(clip.startSeconds + clip.durationSeconds)} ${cell(clip.durationSeconds)} ${cell(clip.assetOffsetSeconds)}  ${(clip.loop ? "yes" : "no").padEnd(4)}  ${cell(clip.fadeInSeconds)}  ${cell(clip.fadeOutSeconds)}  ${clip.gainDb.toFixed(1)} dB`,
    );
  }
  if (project.clips.length === 0) lines.push("(no clips placed)");
  return `${lines.join("\n")}\n`;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char] ?? char);
}

/** Static SVG: one lane per track, a rectangle per clip, triangles for fades, ticks for loop repeats. */
export function renderTimelineSvg(project: SoundProject, assetDurations: ReadonlyMap<string, number>): string {
  const end = Math.max(projectEndSeconds(project), 0.001);
  const width = 960;
  const left = 110;
  const lane = 56;
  const height = 40 + project.tracks.length * lane + 30;
  const scale = (width - left - 20) / end;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(project.name)} timeline">`,
    `<rect width="100%" height="100%" fill="#ffffff"/>`,
  ];
  const step = end <= 5 ? 0.5 : end <= 20 ? 1 : 5;
  for (let t = 0; t <= end + 1e-9; t += step) {
    const x = (left + t * scale).toFixed(1);
    parts.push(`<line x1="${x}" y1="24" x2="${x}" y2="${height - 24}" stroke="#d0d7de"/><text x="${x}" y="16" font-size="10" text-anchor="middle" font-family="sans-serif">${t.toFixed(1)}s</text>`);
  }
  project.tracks.forEach((track, row) => {
    const top = 36 + row * lane;
    parts.push(`<text x="8" y="${top + lane / 2}" font-size="12" font-family="sans-serif">${escapeXml(track.name)}${track.muted ? " (muted)" : ""}</text>`);
    for (const clip of project.clips.filter((candidate) => candidate.trackId === track.id)) {
      const x = left + clip.startSeconds * scale;
      const w = Math.max(1, clip.durationSeconds * scale);
      const y = top + 4;
      const h = lane - 12;
      parts.push(`<rect x="${x.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="${h}" rx="3" fill="${clip.loop ? "#cfe8ff" : "#ffe3b3"}" stroke="#444"/>`);
      if (clip.fadeInSeconds > 0) parts.push(`<polygon points="${x.toFixed(1)},${y + h} ${x.toFixed(1)},${y} ${(x + clip.fadeInSeconds * scale).toFixed(1)},${y}" fill="#0000001f"/>`);
      if (clip.fadeOutSeconds > 0) parts.push(`<polygon points="${(x + w).toFixed(1)},${y + h} ${(x + w).toFixed(1)},${y} ${(x + w - clip.fadeOutSeconds * scale).toFixed(1)},${y}" fill="#0000001f"/>`);
      const assetDuration = assetDurations.get(clip.assetId);
      if (clip.loop && assetDuration) {
        for (let repeat = assetDuration; repeat < clip.durationSeconds - 1e-9; repeat += assetDuration) {
          const rx = (x + repeat * scale).toFixed(1);
          parts.push(`<line x1="${rx}" y1="${y}" x2="${rx}" y2="${y + h}" stroke="#2b6cb0" stroke-dasharray="3 3"/>`);
        }
      }
      parts.push(`<text x="${(x + 4).toFixed(1)}" y="${y + 16}" font-size="11" font-family="sans-serif">${escapeXml(clip.id)} ${clip.gainDb.toFixed(1)} dB</text>`);
    }
  });
  parts.push("</svg>");
  return `${parts.join("\n")}\n`;
}
