// Deterministic Docs and Slides batchUpdate request builders. Docs indices are UTF-16 code units.
import { joinRuns, type GoogleDeckContent, type GoogleDocumentContent, type TextRun } from "./model.js";

export interface PlannedParagraph {
  text: string;
  start: number;
  end: number; // exclusive, includes the trailing newline
  namedStyle: "HEADING_1" | "HEADING_2" | "HEADING_3" | "HEADING_4" | "HEADING_5" | "HEADING_6" | "NORMAL_TEXT";
  bullet?: "BULLET_DISC_CIRCLE_SQUARE" | "NUMBERED_DECIMAL_ALPHA_ROMAN";
  runs: { start: number; end: number; run: TextRun }[];
}
export interface DocsPlan {
  text: string;
  paragraphs: PlannedParagraph[];
  requests: Record<string, unknown>[];
}

/** One text insertion at index 1 followed by style requests that refer to final positions. */
export function compileDocsRequests(content: GoogleDocumentContent): DocsPlan {
  const paragraphs: PlannedParagraph[] = [];
  let text = "";
  const push = (runList: readonly TextRun[], namedStyle: PlannedParagraph["namedStyle"], bullet?: PlannedParagraph["bullet"]) => {
    const start = 1 + text.length;
    const planned: PlannedParagraph["runs"] = [];
    let cursor = start;
    for (const run of runList) {
      planned.push({ start: cursor, end: cursor + run.text.length, run });
      cursor += run.text.length;
    }
    const paragraphText = joinRuns(runList) + "\n";
    text += paragraphText;
    paragraphs.push({ text: paragraphText, start, end: start + paragraphText.length, namedStyle, bullet, runs: planned });
  };
  for (const block of content.blocks) {
    if (block.type === "heading") push(block.runs, `HEADING_${block.level}` as PlannedParagraph["namedStyle"]);
    else if (block.type === "paragraph") push(block.runs, "NORMAL_TEXT");
    else for (const item of block.items) push(item, "NORMAL_TEXT", block.ordered ? "NUMBERED_DECIMAL_ALPHA_ROMAN" : "BULLET_DISC_CIRCLE_SQUARE");
  }
  const requests: Record<string, unknown>[] = [{ insertText: { location: { index: 1 }, text } }];
  for (const p of paragraphs) {
    if (p.namedStyle !== "NORMAL_TEXT") {
      requests.push({ updateParagraphStyle: { range: { startIndex: p.start, endIndex: p.end }, paragraphStyle: { namedStyleType: p.namedStyle }, fields: "namedStyleType" } });
    }
  }
  for (const p of paragraphs) {
    for (const { start, end, run } of p.runs) {
      const style: Record<string, unknown> = {};
      const fields: string[] = [];
      if (run.bold) { style.bold = true; fields.push("bold"); }
      if (run.italic) { style.italic = true; fields.push("italic"); }
      if (run.code) { style.weightedFontFamily = { fontFamily: "Courier New" }; fields.push("weightedFontFamily"); }
      if (run.link) { style.link = { url: run.link }; fields.push("link"); }
      if (fields.length) requests.push({ updateTextStyle: { range: { startIndex: start, endIndex: end }, textStyle: style, fields: fields.join(",") } });
    }
  }
  // Bullets last: createParagraphBullets removes leading tabs only, and we insert none, so
  // earlier ranges stay valid. Consecutive same-kind bullet paragraphs form one request.
  let i = 0;
  while (i < paragraphs.length) {
    const first = paragraphs[i]!;
    if (!first.bullet) { i += 1; continue; }
    let j = i;
    while (j + 1 < paragraphs.length && paragraphs[j + 1]!.bullet === first.bullet) j += 1;
    requests.push({ createParagraphBullets: { range: { startIndex: first.start, endIndex: paragraphs[j]!.end - 1 }, bulletPreset: first.bullet } });
    i = j + 1;
  }
  return { text, paragraphs, requests };
}

export interface SlidesPlanSlide { objectId: string; titleId: string; bodyId?: string; title: string; body: string[] }
export interface SlidesPlan { slides: SlidesPlanSlide[]; requests: Record<string, unknown>[] }

/** Slides are created with predefined layouts; `existingSlideIds` (the blank default slide) are removed. */
export function compileSlidesRequests(content: GoogleDeckContent, existingSlideIds: readonly string[]): SlidesPlan {
  const requests: Record<string, unknown>[] = [];
  const slides: SlidesPlanSlide[] = [];
  content.slides.forEach((slide, index) => {
    const objectId = `orv_slide_${index + 1}`;
    const titleId = `${objectId}_title`;
    const hasBody = (slide.body?.length ?? 0) > 0;
    const bodyId = hasBody ? `${objectId}_body` : undefined;
    const mappings = [{ layoutPlaceholder: { type: "TITLE", index: 0 }, objectId: titleId }];
    if (bodyId) mappings.push({ layoutPlaceholder: { type: "BODY", index: 0 }, objectId: bodyId });
    requests.push({ createSlide: { objectId, insertionIndex: index, slideLayoutReference: { predefinedLayout: hasBody ? "TITLE_AND_BODY" : "TITLE_ONLY" }, placeholderIdMappings: mappings } });
    const title = joinRuns(slide.title);
    requests.push({ insertText: { objectId: titleId, insertionIndex: 0, text: title } });
    const body = (slide.body ?? []).map((item) => joinRuns(item));
    if (bodyId) {
      requests.push({ insertText: { objectId: bodyId, insertionIndex: 0, text: body.join("\n") } });
      requests.push({ createParagraphBullets: { objectId: bodyId, textRange: { type: "ALL" }, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } });
    }
    const styleRuns = (target: string, list: readonly TextRun[], base: number) => {
      let cursor = base;
      for (const run of list) {
        const style: Record<string, unknown> = {};
        const fields: string[] = [];
        if (run.bold) { style.bold = true; fields.push("bold"); }
        if (run.italic) { style.italic = true; fields.push("italic"); }
        if (run.link) { style.link = { url: run.link }; fields.push("link"); }
        if (fields.length) requests.push({ updateTextStyle: { objectId: target, textRange: { type: "FIXED_RANGE", startIndex: cursor, endIndex: cursor + run.text.length }, style, fields: fields.join(",") } });
        cursor += run.text.length;
      }
    };
    styleRuns(titleId, slide.title, 0);
    let base = 0;
    for (const item of slide.body ?? []) { if (bodyId) styleRuns(bodyId, item, base); base += joinRuns(item).length + 1; }
    slides.push({ objectId, titleId, bodyId, title, body });
  });
  for (const id of existingSlideIds) requests.push({ deleteObject: { objectId: id } });
  return { slides, requests };
}
