// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A small element tree over the saxes parser for bounded XML documents (C-CDA, USLM), plus a
// streaming element visitor for large files (Apple Health export.xml). External entities are never
// resolved: saxes does not fetch DTDs.
import { createReadStream } from "node:fs";
import { SaxesParser } from "saxes";

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: (XmlElement | string)[];
}

/** Local name without a namespace prefix (`dc:title` -> `title`). */
export const localName = (name: string): string => name.slice(name.indexOf(":") + 1);

export function parseXml(text: string): XmlElement {
  const parser = new SaxesParser({ xmlns: false });
  const root: XmlElement = { name: "#document", attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  let failure: Error | undefined;
  parser.on("error", (error) => {
    failure ??= error;
  });
  parser.on("opentag", (tag) => {
    const element: XmlElement = { name: tag.name, attrs: tag.attributes as Record<string, string>, children: [] };
    stack.at(-1)!.children.push(element);
    if (!tag.isSelfClosing) stack.push(element);
  });
  parser.on("closetag", (tag) => {
    if (!tag.isSelfClosing) stack.pop();
  });
  parser.on("text", (value) => stack.at(-1)!.children.push(value));
  parser.on("cdata", (value) => stack.at(-1)!.children.push(value));
  parser.write(text).close();
  if (failure) throw new Error(`The XML could not be parsed: ${failure.message}`);
  const top = root.children.find((c): c is XmlElement => typeof c !== "string");
  if (!top) throw new Error("The XML has no root element.");
  return top;
}

export const elements = (el: XmlElement): XmlElement[] => el.children.filter((c): c is XmlElement => typeof c !== "string");

export const child = (el: XmlElement | undefined, name: string): XmlElement | undefined =>
  el ? elements(el).find((c) => localName(c.name) === name) : undefined;

export const childrenNamed = (el: XmlElement | undefined, name: string): XmlElement[] =>
  el ? elements(el).filter((c) => localName(c.name) === name) : [];

export function descendants(el: XmlElement, name: string, out: XmlElement[] = []): XmlElement[] {
  for (const c of elements(el)) {
    if (localName(c.name) === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}

/** Text content with collapsed whitespace; `skip` names elements whose text is left out. */
export function textOf(el: XmlElement | undefined, skip: ReadonlySet<string> = new Set()): string {
  if (!el) return "";
  const parts: string[] = [];
  const walk = (node: XmlElement) => {
    for (const c of node.children) {
      if (typeof c === "string") parts.push(c);
      else if (!skip.has(localName(c.name))) walk(c);
    }
  };
  walk(el);
  return parts.join("").replace(/\s+/gu, " ").trim();
}

/** Streams a large XML file and calls `onElement` for each opening tag of the named elements. */
export async function streamXmlElements(
  path: string,
  names: ReadonlySet<string>,
  onElement: (name: string, attrs: Record<string, string>) => void,
): Promise<void> {
  const parser = new SaxesParser({ xmlns: false });
  let failure: Error | undefined;
  parser.on("error", (error) => {
    failure ??= error;
  });
  parser.on("opentag", (tag) => {
    if (names.has(tag.name)) onElement(tag.name, tag.attributes as Record<string, string>);
  });
  for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 })) {
    parser.write(chunk as string);
    if (failure) break;
  }
  if (!failure) parser.close();
  if (failure) throw new Error(`The XML could not be parsed: ${failure.message}`);
}
