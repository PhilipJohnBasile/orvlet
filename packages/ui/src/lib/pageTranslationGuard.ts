// Translators replace React-owned text nodes with FONT elements between commits.
export function installPageTranslationGuard(proto = globalThis.Node?.prototype): void {
  const installed = Symbol.for("orvlet.pageTranslationGuard");
  if (!proto || Reflect.has(proto, installed)) return;
  const remove = proto.removeChild;
  const insert = proto.insertBefore;
  const displaced = (parent: Node, child: Node) =>
    child?.nodeType === 3 && child.parentNode !== parent &&
    (child.parentElement?.tagName === "FONT" ||
     (parent.nodeType === 1 && Boolean((parent as Element).querySelector("font"))));
  proto.removeChild = function <T extends Node>(child: T): T {
    return displaced(this, child) ? child : remove.call(this, child) as T;
  };
  proto.insertBefore = function <T extends Node>(node: T, reference: Node | null): T {
    return insert.call(this, node, reference && displaced(this, reference) ? null : reference) as T;
  };
  Object.defineProperty(proto, installed, { value: true });
}
