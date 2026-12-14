import { expect, test } from "nsh/test";
import { type Memo, parseExport, tagList, tagsIn } from "./src/flomo";
import { cut, digest, memoIds, partOf, section, stitch } from "./src/notes";
import { type Io, type Options, type Rec, importMemos } from "./src/sync";

// ------------------------------------------------------------ an export

const page = (memos: string) => `<!DOCTYPE html><html><head><title>flomo</title><style>.memo{}</style></head><body>
<select id="tag"><option>选择标签</option><option>读书</option><option>读书/笔记</option></select>
<div class="memos">${memos}</div></body></html>`;

const memoHtml = (time: string, content: string, files = "") =>
  `<div class="memo"><div class="time">${time}</div><div class="content">${content}</div><div class="files">${files}</div></div>`;

const entries = new Set(["export/file/2026-11-19/1/a.png", "export/file/2026-11-19/1/v.m4a", "export/file/2026-11-19/1/doc.pdf"]);

test("reads memos: Markdown, tags, images, recordings and files", async () => {
  const html = page(
    memoHtml("2026-11-19 09:03:00", "<p>Hello <strong>world</strong> #读书/笔记 and #读书</p><ul><li>one</li><li>two<ul><li>deep</li></ul></li></ul>",
      `<img src="file/2026-11-19/1/a.png"><div class="audio-player"><audio src="file/2026-11-19/1/v.m4a"></audio><div class="audio-player__content">said this</div></div><a href="file/2026-11-19/1/doc.pdf">doc.pdf</a>`) +
    memoHtml("2026-11-20 10:00:00", "<p>Second <a href=\"https://flomoapp.com\">link</a></p><blockquote>quoted</blockquote>") +
    `<div class="memo"><div class="time">nope</div><div class="content">x</div></div>`,
  );
  const { memos, skipped } = await parseExport(html, "export/index.html", entries);
  expect(skipped).toBe(1);
  expect(memos.length).toBe(2);
  expect(memos[0].content).toBe("Hello **world** #读书/笔记 and #读书\n\n- one\n- two\n    - deep");
  expect(memos[0].tags).toEqual(["读书/笔记", "读书"]);
  expect(memos[0].media.map((m) => [m.kind, m.entry, m.transcript ?? m.title ?? ""])).toEqual([
    ["audio", "export/file/2026-11-19/1/v.m4a", "said this"],
    ["image", "export/file/2026-11-19/1/a.png", ""],
    ["file", "export/file/2026-11-19/1/doc.pdf", "doc.pdf"],
  ]);
  expect(memos[1].content).toBe("Second [link](https://flomoapp.com)\n\n> quoted");
});

test("tags: the picker's longest first, else what reads as one", () => {
  expect(tagList(page(""))).toEqual(["读书/笔记", "读书"]);
  expect(tagsIn("a #读书/笔记x b", ["读书/笔记", "读书"])).toEqual([]);
  expect(tagsIn("#读书 x#读书", ["读书"])).toEqual(["读书"]);
  expect(tagsIn("#a/b and #c.", [])).toEqual(["a/b", "c"]);
});

test("ids stay when a memo is edited past its start, and repeat with a suffix", () => {
  const long = "x".repeat(200);
  const a: Memo = { time: "2026-01-01 08:00:00", content: long, tags: [], media: [] };
  expect(memoIds([a])[0]).toBe(memoIds([{ ...a, content: long + " more" }])[0]);
  expect(memoIds([a])[0]).not.toBe(memoIds([{ ...a, content: "y" + long }])[0]);
  const [x, y] = memoIds([a, a]);
  expect(y).toBe(`${x}-2`);
});

test("a day's note cuts at its rules and stitches back", () => {
  const text = "---\ncreated: 2026-01-01\n---\n\nintro\n\n---\n\n## A\n\n08:00:00 ^flomo-abc\n\nbody\n";
  const doc = cut(text);
  expect(doc.parts).toEqual(["intro", "## A\n\n08:00:00 ^flomo-abc\n\nbody"]);
  expect(partOf(doc.parts, "abc")).toBe(1);
  expect(partOf(doc.parts, "ab")).toBe(-1);
  expect(stitch(doc)).toBe(text);
  expect(cut("plain\n").parts).toEqual(["plain"]);
});

// ------------------------------------------------------------ an in-memory vault

function world(files: Record<string, string> = {}) {
  const vault = new Map(Object.entries(files));
  const hash = (text: string) => digest(text, 7);
  const attached: string[] = [];
  let daily = true;
  const io: Io = {
    read: async (path) => (vault.has(path) ? { text: vault.get(path)!, hash: hash(vault.get(path)!) } : null),
    exists: async (path) => vault.has(path),
    async create(path, text) {
      if (vault.has(path)) throw new Error("exists");
      vault.set(path, text);
      return hash(text);
    },
    async write(path, text, ifHash) {
      if (hash(vault.get(path) ?? "") !== ifHash) throw new Error("ERR_CONFLICT");
      vault.set(path, text);
      return hash(text);
    },
    async attach(note, entry, name) {
      if (!vault.has(note)) throw new Error("no note");
      attached.push(`${note}:${entry}`);
      return `${note.split("/").pop()!.replace(/\.md$/, "")}.assets/${name}`.replace(/ /g, "%20");
    },
    async daily(day) {
      if (!daily) return null;
      const path = `Daily/${day}.md`;
      if (!vault.has(path)) vault.set(path, "# Today\n\n- [ ] plan\n");
      return path;
    },
    async cards() {
      const out = new Map<string, string>();
      for (const [path, text] of vault) {
        const id = text.match(/^flomo_id: (\S+)$/m)?.[1];
        if (id) out.set(id, path);
      }
      return out;
    },
    progress() {},
  };
  return { vault, io, attached, offDaily: () => (daily = false) };
}

const labels = { voice: "Voice", missing: "Missing" };
const opts = (over: Partial<Options> = {}): Options => ({ mode: "day", folder: "flomo", cardName: "title", labels, ...over });
const m = (time: string, content: string, media: Memo["media"] = []): Memo => ({ time, content, tags: [], media });

async function twice(w: ReturnType<typeof world>, first: Memo[], second: Memo[], o = opts()) {
  const records = new Map<string, Rec>();
  const one = await importMemos(w.io, first, o, records);
  for (const [k, v] of one.records) records.set(k, v);
  const two = await importMemos(w.io, second, o, records);
  for (const [k, v] of two.records) records.set(k, v);
  return { one, two, records };
}

test("day notes: made in time order, then updated in place", async () => {
  const w = world();
  const a = m("2026-01-01 09:00:00", "Morning");
  const b = m("2026-01-01 08:00:00", "Early #idea");
  const c = m("2026-01-01 12:00:00", "Noon");
  const { one, two } = await twice(w, [a, b], [a, { ...b, content: "Early #idea, revised" }, c]);
  expect(one.counts).toMatchObject({ created: 2, updated: 0 });
  expect(two.counts).toMatchObject({ created: 1, updated: 1, unchanged: 1, conflicts: 0 });
  const text = w.vault.get("flomo/2026-01-01.md")!;
  expect(text.startsWith("---\ncreated: 2026-01-01\nsource: flomo\n---\n\n## Early idea, revised\n\n08:00:00 ^flomo-")).toBe(true);
  expect(cut(text).parts.map((p) => p.split("\n")[0])).toEqual(["## Early idea, revised", "## Morning", "## Noon"]);
});

test("day notes: a section edited here is kept, the rest still updated", async () => {
  const w = world();
  const a = m("2026-01-01 09:00:00", "A");
  const b = m("2026-01-01 10:00:00", "B");
  const records = new Map<string, Rec>();
  for (const [k, v] of (await importMemos(w.io, [a, b], opts(), records)).records) records.set(k, v);
  w.vault.set("flomo/2026-01-01.md", w.vault.get("flomo/2026-01-01.md")!.replace("\nA\n", "\nA, with my note\n"));
  const r = await importMemos(w.io, [{ ...a, content: "A2" }, { ...b, content: "B2" }], opts(), records);
  expect(r.counts).toMatchObject({ updated: 1, conflicts: 1 });
  expect(r.conflicts).toEqual(["flomo/2026-01-01.md"]);
  const text = w.vault.get("flomo/2026-01-01.md")!;
  expect(text.includes("A, with my note")).toBe(true);
  expect(text.includes("\nB2\n")).toBe(true);
});

test("day notes: a section deleted here stays deleted", async () => {
  const w = world();
  const a = m("2026-01-01 09:00:00", "A");
  const b = m("2026-01-01 10:00:00", "B");
  const records = new Map<string, Rec>();
  for (const [k, v] of (await importMemos(w.io, [a, b], opts(), records)).records) records.set(k, v);
  const doc = cut(w.vault.get("flomo/2026-01-01.md")!);
  doc.parts.shift();
  w.vault.set("flomo/2026-01-01.md", stitch(doc));
  const r = await importMemos(w.io, [a, b], opts(), records);
  expect(r.counts).toMatchObject({ removed: 1, unchanged: 1, created: 0 });
});

test("daily notes: memos follow what the note already says", async () => {
  const w = world();
  const r = await importMemos(w.io, [m("2026-01-02 07:30:00", "Run")], opts({ mode: "daily" }), new Map());
  expect(r.counts.created).toBe(1);
  const text = w.vault.get("Daily/2026-01-02.md")!;
  expect(text.startsWith("# Today\n\n- [ ] plan\n\n---\n\n## Run\n\n07:30:00 ^flomo-")).toBe(true);
  w.offDaily();
  let error = "";
  await importMemos(w.io, [m("2026-01-03 07:30:00", "x")], opts({ mode: "daily" }), new Map()).catch((e) => (error = e.constructor.name));
  expect(error).toBe("NoDaily");
});

test("cards: made with their files, updated, moved, or kept when edited", async () => {
  const w = world();
  const img = { kind: "image" as const, ref: "file/a.png", entry: "export/file/a.png" };
  const a = m("2026-01-01 09:00:00", "First card", [img]);
  const b = m("2026-01-01 10:00:00", "First card");
  const { one, records } = await twice(w, [a, b], [a, b], opts({ mode: "card" }));
  expect(one.counts).toMatchObject({ created: 2, files: 1 });
  expect([...w.vault.keys()].sort()).toEqual(["flomo/First card 2.md", "flomo/First card.md"]);
  expect(w.vault.get("flomo/First card.md")!.includes("![](First%20card.assets/a.png)")).toBe(true);
  expect(w.attached.length).toBe(1);

  // flomo changed both; one was moved and is updated where it is, the other edited here.
  w.vault.set("cards/Moved.md", w.vault.get("flomo/First card.md")!);
  w.vault.delete("flomo/First card.md");
  w.vault.set("flomo/First card 2.md", w.vault.get("flomo/First card 2.md")! + "my words\n");
  const r = await importMemos(w.io, [{ ...a, tags: ["x"] }, { ...b, tags: ["y"] }], opts({ mode: "card" }), records);
  expect(r.counts).toMatchObject({ updated: 1, conflicts: 1, files: 0 });
  expect(w.vault.get("cards/Moved.md")!.includes("tags: [x]")).toBe(true);
  expect(w.vault.get("cards/Moved.md")!.includes("![](First%20card.assets/a.png)")).toBe(true);
  expect(r.records.get(memoIds([a])[0])!.p).toBe("cards/Moved.md");
});

test("without records, notes made before are found by their ids, not made again", async () => {
  const w = world();
  const a = m("2026-01-01 09:00:00", "Card");
  const b = m("2026-01-02 09:00:00", "Day");
  await importMemos(w.io, [a], opts({ mode: "card" }), new Map());
  await importMemos(w.io, [b], opts(), new Map());
  const before = new Map(w.vault);
  const r = await importMemos(w.io, [a, b], opts(), new Map());
  expect(r.counts).toMatchObject({ unchanged: 2, created: 0 });
  expect(r.records.size).toBe(2);
  expect(new Map(w.vault)).toEqual(before);
});

test("a missing file is said in the note", () => {
  const memo = m("2026-01-01 09:00:00", "x", [{ kind: "image", ref: "file/gone.png" }, { kind: "audio", ref: "v.m4a", transcript: "hi" }]);
  expect(section(memo, "id", new Map(), labels)).toBe("## x\n\n09:00:00 ^flomo-id\n\nx\n\n> Missing: gone.png\n\n> [!tip]+ Voice\n> hi");
});
