// A small HTML parser for flomo's export: enough for its well-formed
// markup, without a DOM (QuickJS has none). It builds a tree of elements
// and text, never runs or loads anything, and skips scripts, styles and
// templates with their content.

export type Node = Element | string;

export interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}

const VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr",
]);
/** Their content is not markup, and not shown. */
const SKIPPED = new Set(["script", "style", "template", "noscript", "iframe", "textarea", "title"]);

const TOKEN =
  /<!--[\s\S]*?-->|<![^>]*>|<\?[^>]*>|<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", middot: "·", copy: "©",
};

/** Decodes character references (`&amp;`, `&#20013;`, `&#x4e2d;`). */
export function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

function attributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

/** Parses `html` into a root element (`tag` `#root`). */
export function parse(html: string): Element {
  const root: Element = { tag: "#root", attrs: {}, children: [] };
  const stack: Element[] = [root];
  let at = 0;
  const text = (end: number) => {
    if (end > at) stack[stack.length - 1].children.push(decode(html.slice(at, end)));
  };
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(html); m; m = TOKEN.exec(html)) {
    text(m.index);
    at = TOKEN.lastIndex;
    const [whole, closing, opening, rawAttrs, selfClosing] = m;
    if (whole.startsWith("<!") || whole.startsWith("<?")) continue;
    if (closing) {
      const tag = closing.toLowerCase();
      // Close up to the matching element; a stray end tag is ignored.
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const tag = opening.toLowerCase();
    if (SKIPPED.has(tag)) {
      const end = html.toLowerCase().indexOf(`</${tag}`, at);
      const close = end < 0 ? -1 : html.indexOf(">", end);
      at = close < 0 ? html.length : close + 1;
      TOKEN.lastIndex = at;
      continue;
    }
    // A new paragraph or list item ends an open one, as HTML does.
    if (tag === "p" || tag === "li") {
      const top = stack[stack.length - 1];
      if (top.tag === tag) stack.pop();
    }
    const element: Element = { tag, attrs: attributes(rawAttrs ?? ""), children: [] };
    stack[stack.length - 1].children.push(element);
    if (!VOID.has(tag) && !selfClosing) stack.push(element);
  }
  text(html.length);
  return root;
}

export function isElement(node: Node): node is Element {
  return typeof node !== "string";
}

export function hasClass(element: Element, name: string): boolean {
  return (element.attrs.class ?? "").split(/\s+/).includes(name);
}

/** The elements below `parent`, in document order. */
export function* descendants(parent: Element): Generator<Element> {
  for (const child of parent.children) {
    if (!isElement(child)) continue;
    yield child;
    yield* descendants(child);
  }
}

export function find(parent: Element, matches: (element: Element) => boolean): Element | undefined {
  for (const element of descendants(parent)) if (matches(element)) return element;
}
