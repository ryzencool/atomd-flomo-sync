// flomo's HTML export, read into memos. The export (flomo → 账号详情 →
// 导出全部数据) is a ZIP with an HTML page that holds every memo:
//
//   <select id="tag"><option>读书/笔记</option>…</select>
//   <div class="memo">
//     <div class="time">2026-11-19 09:03:00</div>
//     <div class="content"><p>text #tag</p><ul><li>item</li></ul></div>
//     <div class="files"><img src="file/2026-11-19/123/a.png"></div>
//     <div class="audio-player"><audio src="file/…/v.m4a"></audio>
//       <div class="audio-player__content">transcript</div></div>
//   </div>
//
// Times are flomo's own (China time), kept as written.
import { type Element, type Node, descendants, find, hasClass, isElement, parse } from "./html";

export type MediaKind = "image" | "audio" | "file";

export interface Media {
  kind: MediaKind;
  /** The `src` or `href` as written. */
  ref: string;
  /** The file it names in the unpacked export, when there is one. */
  entry?: string;
  /** What the export says it is: alt text, a title, a link's text. */
  title?: string;
  /** A recording's text, as flomo transcribed it. */
  transcript?: string;
}

export interface Memo {
  /** `YYYY-MM-DD HH:MM:SS`, as flomo shows it. */
  time: string;
  /** Markdown. */
  content: string;
  /** flomo's tags in it, longest first matched (`读书/笔记`). */
  tags: string[];
  media: Media[];
}

// ------------------------------------------------------------ paths and times

const MEMO_START = /<div\b[^>]*\bclass\s*=\s*["'](?:[^"']*\s)?memo(?:\s[^"']*)?["'][^>]*>/gi;
const IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic|heif)$/i;
const AUDIO = /\.(?:m4a|mp3|aac|ogg|opus|wav|flac|amr|webm)$/i;

/** `YYYY-MM-DD HH:MM:SS` when `raw` is a real time of that form. */
export function readTime(raw: string): string | undefined {
  const value = raw.trim().replace("T", " ");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return;
  const date = new Date(value.replace(" ", "T") + "Z");
  if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19).replace("T", " ") === value) return value;
}

/** `path` without `.`, `..` or empty parts; undefined when it leaves the top. */
export function normalize(path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else if (part && part !== ".") {
      parts.push(part);
    }
  }
  return parts.join("/") || undefined;
}

/** The file of `entries` that `ref` (on page `source`) names. */
export function resolveMedia(source: string, ref: string, entries: ReadonlySet<string>): string | undefined {
  if (/^(?:\/|[a-z][a-z\d+.-]*:)/i.test(ref.replace(/\\/g, "/"))) return; // remote or absolute
  const base = source.includes("/") ? source.slice(0, source.lastIndexOf("/")) : "";
  const plain = ref.split(/[?#]/, 1)[0];
  let decoded = plain;
  try {
    decoded = decodeURIComponent(plain);
  } catch {
    // A literal % in a file name.
  }
  for (const candidate of new Set([decoded, plain])) {
    const path = normalize(base ? `${base}/${candidate}` : candidate);
    if (path && entries.has(path)) return path;
  }
}

// ------------------------------------------------------------ Markdown

/** Collapses runs of spaces in each line and drops empty lines at the ends. */
function clean(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[\t\r  ]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function wrap(mark: string, text: string): string {
  const inner = text.trim();
  return inner ? `${mark}${inner}${mark}` : text;
}

const encodeUrl = (href: string) =>
  href.replace(/[()\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));

/** Inline Markdown of `node`: emphasis, links and line breaks; media are left out. */
function inline(node: Node): string {
  if (!isElement(node)) return node.replace(/[\t\r\n ]+/g, " ");
  const children = () => node.children.map(inline).join("");
  switch (node.tag) {
    case "br":
      return "\n";
    case "img":
    case "audio":
    case "video":
    case "source":
      return "";
    case "strong":
    case "b":
      return wrap("**", children());
    case "em":
    case "i":
      return wrap("*", children());
    case "mark":
      return wrap("==", children());
    case "s":
    case "del":
    case "strike":
      return wrap("~~", children());
    case "code":
      return wrap("`", children());
    case "a": {
      const text = children().trim();
      const href = (node.attrs.href ?? "").trim();
      if (!/^https?:\/\//i.test(href)) return text; // a file of the export: it is listed with the media
      if (!text || text === href) return href;
      return `[${text.replace(/[[\]]/g, "\\$&")}](${encodeUrl(href)})`;
    }
    default:
      return children();
  }
}

function isList(node: Node): node is Element {
  return isElement(node) && (node.tag === "ul" || node.tag === "ol");
}

function listLines(list: Element, level = 0): string[] {
  const items = list.children.filter((n): n is Element => isElement(n) && n.tag === "li");
  return items.flatMap((item, index) => {
    const indent = "    ".repeat(level);
    const marker = list.tag === "ol" ? `${index + 1}.` : "-";
    const text = clean(item.children.filter((n) => !isList(n)).map(inline).join(""));
    return [
      ...(text ? [`${indent}${marker} ${text.replace(/\n/g, `\n${indent}    `)}`] : []),
      ...item.children.filter(isList).flatMap((child) => listLines(child, level + 1)),
    ];
  });
}

const BLOCKS = new Set(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "pre", "section"]);

/** The Markdown of a memo's `content`: a block per paragraph, lists kept. */
export function contentMarkdown(content: Element): string {
  const blocks: string[] = [];
  let line = "";
  const flush = () => {
    const text = clean(line);
    if (text) blocks.push(text);
    line = "";
  };
  for (const node of content.children) {
    if (isList(node)) {
      flush();
      const lines = listLines(node);
      if (lines.length) blocks.push(lines.join("\n"));
    } else if (isElement(node) && node.tag === "blockquote") {
      flush();
      const text = clean(node.children.map(inline).join(""));
      if (text) blocks.push(text.split("\n").map((l) => `> ${l}`).join("\n"));
    } else if (isElement(node) && BLOCKS.has(node.tag)) {
      flush();
      if (node.children.some(isList)) {
        blocks.push(contentMarkdown(node));
      } else {
        line = node.children.map(inline).join("");
        flush();
      }
    } else {
      line += inline(node);
    }
  }
  flush();
  return blocks.filter(Boolean).join("\n\n");
}

const BREAKS = new Set([...BLOCKS, "br", "li", "ul", "ol"]);

/** The plain text of `node`, a line per block. */
function textOf(node: Node): string {
  if (!isElement(node)) return node;
  const text = node.children.map(textOf).join("");
  return BREAKS.has(node.tag) ? `\n${text}\n` : text;
}

// ------------------------------------------------------------ memos

/** flomo's tags, from the page's tag picker: longest first. */
export function tagList(html: string): string[] {
  const picker = html.match(/<select\b[^>]*\bid\s*=\s*["']tag["'][^>]*>[\s\S]*?<\/select\s*>/i);
  if (!picker) return [];
  const tags = new Set<string>();
  for (const option of descendants(parse(picker[0]))) {
    if (option.tag !== "option") continue;
    const tag = textOf(option).trim().replace(/^#/, "").replace(/\/+$/, "");
    if (tag && tag !== "选择标签" && !/\s/.test(tag)) tags.add(tag);
  }
  return [...tags].sort((a, b) => b.length - a.length);
}

/** The known tags `text` writes as `#tag`, each once. */
export function tagsIn(text: string, known: readonly string[]): string[] {
  const found: string[] = [];
  for (let at = text.indexOf("#"); at >= 0; at = text.indexOf("#", at + 1)) {
    if (at > 0 && /[^\s([{（【，。、；：]/.test(text[at - 1])) continue; // `a#b`, a heading's `##`
    const rest = text.slice(at + 1);
    const tag = known.find((k) => rest.startsWith(k) && !/^[\p{L}\p{N}_/-]/u.test(rest.slice(k.length)));
    if (tag && !found.includes(tag)) found.push(tag);
  }
  if (!known.length) {
    // An export without a picker: what reads as a tag.
    for (const m of text.matchAll(/(?:^|[\s([{（【，。、；：])#([\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu)) {
      const tag = m[1].replace(/\/+$/, "");
      if (!found.includes(tag)) found.push(tag);
    }
  }
  return found;
}

function kindOf(element: Element, path: string): MediaKind {
  if (element.tag === "audio" || element.tag === "source" || AUDIO.test(path)) return "audio";
  if (element.tag === "img" || IMAGE.test(path)) return "image";
  return "file";
}

function mediaOf(memo: Element, source: string, entries: ReadonlySet<string>): Media[] {
  const media: Media[] = [];
  const seen = new Set<string>();
  const add = (m: Media) => {
    const key = m.entry ?? m.ref;
    if (seen.has(key)) return;
    seen.add(key);
    media.push(m);
  };
  // Recordings, with their transcripts.
  for (const player of descendants(memo)) {
    if (!hasClass(player, "audio-player")) continue;
    const audio = find(player, (e) => (e.tag === "audio" || e.tag === "source") && !!e.attrs.src?.trim());
    const ref = audio?.attrs.src.trim();
    if (!ref) continue;
    const transcript = find(player, (e) => hasClass(e, "audio-player__content"));
    add({ kind: "audio", ref, entry: resolveMedia(source, ref, entries), transcript: transcript ? clean(transcript.children.map(inline).join("")) : "" });
  }
  // Images and files, in the text and below it (a player's recording is
  // already in, and kept once).
  for (const element of descendants(memo)) {
    const ref = (element.tag === "img" || element.tag === "audio" ? element.attrs.src : element.tag === "a" ? element.attrs.href : undefined)?.trim();
    if (!ref || /^https?:/i.test(ref) || ref.startsWith("#")) continue;
    const entry = resolveMedia(source, ref, entries);
    if (element.tag === "a" && !entry) continue; // a link that names nothing of the export
    const kind = kindOf(element, entry ?? ref);
    const title = (element.attrs.alt || element.attrs.title || (element.tag === "a" ? clean(textOf(element)) : "")).trim();
    add({ kind, ref, entry, ...(title ? { title } : {}) });
  }
  return media;
}

function parseMemo(memo: Element, source: string, entries: ReadonlySet<string>, known: readonly string[]): Memo | undefined {
  const content = find(memo, (e) => e.tag === "div" && hasClass(e, "content"));
  const timeEl = find(memo, (e) => e.tag === "div" && hasClass(e, "time"));
  const time = timeEl && readTime(textOf(timeEl).trim());
  if (!content || !time) return;
  const markdown = contentMarkdown(content);
  return { time, content: markdown, tags: tagsIn(clean(textOf(content)), known), media: mediaOf(memo, source, entries) };
}

/**
 * The memos of export page `html` (its path `source`), in the order they
 * appear; `entries` are the export's files, to find images and recordings.
 * `pause` is awaited every so often, so a large export doesn't hold the
 * plugin's engine past its time limit.
 */
export async function parseExport(
  html: string, source: string, entries: ReadonlySet<string>, pause: () => Promise<void> = async () => {},
): Promise<{ memos: Memo[]; skipped: number }> {
  const known = tagList(html);
  // Templates and scripts are no memos.
  const page = html.replace(/<(template|script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
  const starts = [...page.matchAll(MEMO_START)].map((m) => m.index ?? 0);
  const memos: Memo[] = [];
  let skipped = 0;
  for (let i = 0; i < starts.length; i++) {
    // Each memo is parsed alone: a slice up to the next one.
    const root = parse(page.slice(starts[i], starts[i + 1] ?? page.length));
    const element = find(root, (e) => e.tag === "div" && hasClass(e, "memo"));
    const memo = element && parseMemo(element, source, entries, known);
    if (memo) memos.push(memo);
    else skipped++;
    if (i % 200 === 199) await pause();
  }
  return { memos, skipped };
}
