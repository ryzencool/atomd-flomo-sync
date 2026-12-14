// How memos become notes: their identity across exports, file names, and
// the Markdown of a card (a note per memo) or of a day's note, where each
// memo is a section that carries its id (`^flomo-<id>`).
import type { Media, Memo } from "./flomo";

// ------------------------------------------------------------ identity

/** cyrb53, base 36: a short, stable digest. */
export function digest(text: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const plain = (text: string) => text.replace(/\s+/g, " ").trim();
const mediaSignature = (media: readonly Media[]) => media.map((m) => `${m.kind}:${m.entry ?? m.ref}`).sort().join("\n");

/**
 * A memo's id across exports: its time, the start of its text and its
 * files. An edit past the first 160 characters keeps the id, so the note
 * is updated rather than made again.
 */
export function memoId(memo: Memo): string {
  return digest([memo.time, plain(memo.content).slice(0, 160), mediaSignature(memo.media)].join("\u0000"));
}

/** What a memo says: another fingerprint means flomo's memo changed. */
export function fingerprint(memo: Memo): string {
  return digest([
    memo.time, plain(memo.content), [...memo.tags].sort().join(" "), mediaSignature(memo.media),
    memo.media.map((m) => `${m.title ?? ""}\u0001${m.transcript ?? ""}`).join("\u0002"),
  ].join("\u0000"), 1);
}

/** The memos' ids, in order: a second memo of one id gets `-2`, and on. */
export function memoIds(memos: readonly Memo[]): string[] {
  const seen = new Map<string, number>();
  return memos.map((memo) => {
    const id = memoId(memo);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    return n === 1 ? id : `${id}-${n}`;
  });
}

// ------------------------------------------------------------ names

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³])(?:\.|$)/i;

export const dayOf = (memo: Memo) => memo.time.slice(0, 10);

/** The first line of a memo, without Markdown marks, at most `max` characters. */
export function memoTitle(memo: Memo, max = 20): string {
  const first = memo.content.split("\n").find((l) => l.trim()) ?? "";
  const line = first
    .replace(/^\s*(?:[-*>]|\d+\.)\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~=]+/g, "")
    .replace(/(^|\s)#(\S+)/g, "$1$2")
    .trim();
  const chars = Array.from(line);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : line;
}

/** `name` as a file name on every system: no separators or reserved names. */
export function safeName(name: string, fallback = "flomo"): string {
  const clean = name
    .normalize("NFC")
    .replace(/[<>:"/\\|?*#[\]^\x00-\x1f]/g, "-")
    .replace(/…$/, "")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[ .]+$/, "");
  if (!clean) return fallback;
  return WINDOWS_DEVICE.test(clean) ? `_${clean}` : clean;
}

/** A vault folder from what the user typed; undefined when it isn't one. */
export function folderPath(raw: string): string | undefined {
  const value = raw.trim().normalize("NFC").replace(/^\/+|\/+$/g, "");
  if (!value) return "";
  const parts = value.split("/");
  if (parts.some((p) => !p || p.startsWith(".") || /[ .]$/.test(p) || WINDOWS_DEVICE.test(p) || /[<>:"\\|?*\x00-\x1f]/.test(p))) return;
  return parts.join("/");
}

export type CardName = "title" | "time";

/** A card's file name, without `.md`. */
export function cardName(memo: Memo, style: CardName): string {
  const time = memo.time.replace(/:/g, "").replace(" ", "-");
  if (style === "time") return time;
  return safeName(memoTitle(memo, 40), time);
}

export const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

// ------------------------------------------------------------ Markdown

export type Labels = { voice: string; missing: string };

/** The links of a memo's saved files, by export entry. */
export type Links = ReadonlyMap<string, string>;

function mediaMarkdown(media: Media, links: Links, labels: Labels): string | undefined {
  const link = media.entry ? links.get(media.entry) : undefined;
  const name = media.title || (media.entry ?? media.ref).split("/").pop() || media.ref;
  if (media.kind === "audio") {
    if (!link && !media.transcript) return `> ${labels.missing}: ${name}`;
    const body = [link && `![](${link})`, media.transcript].filter(Boolean).join("\n");
    return `> [!tip]+ ${labels.voice}\n${body.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n")}`;
  }
  if (!link) return `> ${labels.missing}: ${name}`;
  return media.kind === "image" ? `![](${link})` : `[${name.replace(/[[\]]/g, "\\$&")}](${link})`;
}

/** A memo's text and its files. */
export function memoBody(memo: Memo, links: Links, labels: Labels): string {
  const images = memo.media.filter((m) => m.kind === "image").map((m) => mediaMarkdown(m, links, labels));
  const rest = memo.media.filter((m) => m.kind !== "image").map((m) => mediaMarkdown(m, links, labels));
  return [memo.content, images.join("\n"), ...rest].filter(Boolean).join("\n\n");
}

const yamlString = (value: string) => (/^[\p{L}\p{N}_/-]+$/u.test(value) && !/^\d/.test(value) ? value : JSON.stringify(value));

/** A card: a note of one memo. */
export function cardNote(memo: Memo, id: string, links: Links, labels: Labels): string {
  const tags = memo.tags.length ? `tags: [${memo.tags.map(yamlString).join(", ")}]\n` : "";
  return `---\ncreated: ${memo.time}\nsource: flomo\nflomo_id: ${id}\n${tags}---\n\n${memoBody(memo, links, labels)}\n`;
}

/** A memo's section of a day's note: its title, time and id, then the memo. */
export function section(memo: Memo, id: string, links: Links, labels: Labels): string {
  const title = memoTitle(memo);
  return [title && `## ${title}`, `${memo.time.slice(11)} ^flomo-${id}`, memoBody(memo, links, labels)].filter(Boolean).join("\n\n");
}

/** A day's note of the plugin's own, before its sections. */
export const dayHead = (day: string) => `---\ncreated: ${day}\nsource: flomo\n---\n`;

// ------------------------------------------------------------ a day's note, in sections

/** A day's note cut at its `---` lines: front matter, then the parts between. */
export type Parts = { head: string; parts: string[] };

const RULE = /\n[ \t]*---[ \t]*(?=\n|$)/g;

export function cut(text: string): Parts {
  const fm = text.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  const head = fm ? fm[0].replace(/\s+$/, "") + "\n" : "";
  const body = text.slice(fm ? fm[0].length : 0);
  const parts = ("\n" + body).split(RULE).map((p) => p.trim());
  while (parts.length && !parts[0]) parts.shift();
  while (parts.length && !parts[parts.length - 1]) parts.pop();
  return { head, parts };
}

export function stitch({ head, parts }: Parts): string {
  const body = parts.join("\n\n---\n\n");
  return `${head}${head && body ? "\n" : ""}${body}\n`;
}

/** The index of the part holding memo `id`, or -1. */
export function partOf(parts: readonly string[], id: string): number {
  const mark = new RegExp(`\\^flomo-${id.replace(/[-]/g, "\\-")}(?![\\w-])`);
  return parts.findIndex((p) => mark.test(p));
}

/** A part's digest, as the plugin compares it: what it says, not its spaces. */
export const partDigest = (part: string) => digest(part.split("\n").map((l) => l.trimEnd()).join("\n").trim());

/** Where a section of `time` goes: before the first later section. */
export function slot(parts: readonly string[], time: string): number {
  const at = parts.findIndex((p) => {
    const m = p.match(/^(\d{2}:\d{2}:\d{2}) \^flomo-/m);
    return !!m && m[1] > time.slice(11);
  });
  return at < 0 ? parts.length : at;
}
