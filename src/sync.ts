// One import of a flomo export into the vault. A memo imported before is
// found again by its id and updated where it is; one the user edited in the
// vault is left alone (a conflict); one the user deleted stays deleted.
// Everything it touches goes through `Io`, so the same engine runs in atomd
// and in the tests.
import type { Memo } from "./flomo";
import {
  type CardName, type Labels, cardName, cardNote, cut, dayHead, dayOf, fingerprint, join, memoIds, partDigest, partOf,
  section, slot, stitch,
} from "./notes";

/** Where new memos go: a note per day of its own, the vault's daily notes, or a note per memo. */
export type Mode = "day" | "daily" | "card";

/** What the plugin keeps of a memo it imported (vault storage, `m/<id>`). */
export type Rec = {
  /** The note it is in. */
  p: string;
  /** The digest of what the plugin wrote: the card's hash, or its section's digest in a day's note. */
  h: string;
  /** The memo's fingerprint as imported. */
  f: string;
  /** The memo's time: finds it again when an edit in flomo changed its id. */
  t: string;
  /** In a day's note, as a section. */
  d?: 1;
  /** Its saved files' links, by export entry. */
  a?: Record<string, string>;
};

export type Options = { mode: Mode; folder: string; cardName: CardName; labels: Labels };

export type Io = {
  read(path: string): Promise<{ text: string; hash: string } | null>;
  exists(path: string): Promise<boolean>;
  /** Makes the file and its folders; its hash. */
  create(path: string, text: string): Promise<string>;
  /** Replaces it, unless it changed from `ifHash` (rejects); its hash. */
  write(path: string, text: string, ifHash: string): Promise<string>;
  /** Saves export file `entry` as an attachment of note `note`; its link. */
  attach(note: string, entry: string, name: string): Promise<string>;
  /** The daily note of `day` (made when missing), or null when daily notes are off. */
  daily(day: string): Promise<string | null>;
  /** The vault's cards by `flomo_id`, wherever the user moved them. */
  cards(): Promise<Map<string, string>>;
  progress(done: number, total: number): void;
};

export type Counts = {
  created: number; updated: number; unchanged: number; conflicts: number; removed: number; failed: number;
  files: number; missing: number;
};

export type Result = {
  counts: Counts;
  /** Records to keep. */
  records: Map<string, Rec>;
  /** Records to drop: their memos' ids changed. */
  dropped: string[];
  /** The notes whose local edits kept flomo's changes out. */
  conflicts: string[];
  errors: string[];
};

export class NoDaily extends Error {}

type Item = {
  memo: Memo; id: string; fp: string; rec?: Rec;
  /** The id it was imported under, when an edit in flomo changed it. */
  was?: string;
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function importMemos(io: Io, memos: readonly Memo[], o: Options, records: ReadonlyMap<string, Rec>): Promise<Result> {
  const counts: Counts = { created: 0, updated: 0, unchanged: 0, conflicts: 0, removed: 0, failed: 0, files: 0, missing: 0 };
  const out = new Map<string, Rec>();
  const conflicts = new Set<string>();
  const errors: string[] = [];
  let done = 0;
  const step = (n = 1) => io.progress((done += n), memos.length);

  const ids = memoIds(memos);
  const items: Item[] = memos.map((memo, i) => ({ memo, id: ids[i], fp: fingerprint(memo), rec: records.get(ids[i]) }));
  // A memo edited in flomo near its start has another id: it is the one
  // imported memo of its time that no memo of this export claims.
  const claimed = new Set(ids);
  const byTime = new Map<string, string[]>();
  for (const [id, rec] of records) {
    if (!claimed.has(id)) byTime.set(rec.t, [...(byTime.get(rec.t) ?? []), id]);
  }
  const unmatched = new Map<string, number>();
  for (const item of items) if (!item.rec) unmatched.set(item.memo.time, (unmatched.get(item.memo.time) ?? 0) + 1);
  const dropped: string[] = [];
  for (const item of items) {
    const old = byTime.get(item.memo.time);
    if (item.rec || old?.length !== 1 || unmatched.get(item.memo.time) !== 1) continue;
    item.was = old[0];
    item.rec = records.get(old[0]);
  }
  const cards = await io.cards();

  /** The links of `item`'s files in `note`: kept ones, else saved now. */
  async function links(note: string, item: Item): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const m of item.memo.media) {
      if (!m.entry) {
        counts.missing++;
        continue;
      }
      const kept = item.rec?.p === note ? item.rec.a?.[m.entry] : undefined;
      if (kept) {
        map.set(m.entry, kept);
        continue;
      }
      try {
        map.set(m.entry, await io.attach(note, m.entry, m.entry.split("/").pop() ?? "file"));
        counts.files++;
      } catch (e) {
        counts.missing++;
        errors.push(`${m.entry}: ${message(e)}`);
      }
    }
    return map;
  }
  const record = (item: Item, p: string, h: string, a: Map<string, string>, d: boolean) => {
    out.set(item.id, { p, h, f: item.fp, t: item.memo.time, ...(d ? { d: 1 as const } : {}), ...(a.size ? { a: Object.fromEntries(a) } : {}) });
    if (item.was) dropped.push(item.was);
  };
  const keptLinks = (rec?: Rec) => new Map(Object.entries(rec?.a ?? {}));

  // ---------------------------------------------------------- cards

  const takenNames = new Set<string>();
  async function freeName(base: string): Promise<string> {
    for (let n = 1; ; n++) {
      const path = `${base}${n === 1 ? "" : ` ${n}`}.md`;
      if (!takenNames.has(path.toLowerCase()) && !(await io.exists(path))) {
        takenNames.add(path.toLowerCase());
        return path;
      }
    }
  }

  async function card(item: Item) {
    const { memo, id, fp, rec } = item;
    const found = cards.get(item.was ?? id);
    if (rec) {
      const path = found ?? rec.p;
      const file = await io.read(path);
      if (!file) return void counts.removed++;
      if (rec.f === fp) {
        counts.unchanged++;
        if (path !== rec.p) out.set(item.was ?? id, { ...rec, p: path, h: file.hash });
        return;
      }
      if (file.hash !== rec.h) {
        counts.conflicts++;
        conflicts.add(path);
        return;
      }
      const a = await links(path, { ...item, rec: { ...rec, p: path } });
      const hash = await io.write(path, cardNote(memo, id, a, o.labels), file.hash);
      record(item, path, hash, a, false);
      return void counts.updated++;
    }
    if (found) {
      // Imported before, its record gone: take the card as it is.
      const file = await io.read(found);
      if (file) out.set(id, { p: found, h: file.hash, f: fp, t: memo.time });
      return void counts.unchanged++;
    }
    const path = await freeName(join(o.folder, cardName(memo, o.cardName)));
    let hash: string;
    let a = new Map<string, string>();
    if (memo.media.some((m) => m.entry)) {
      // An attachment needs its note: the card first, then its files.
      const first = await io.create(path, cardNote(memo, id, a, o.labels));
      a = await links(path, item);
      hash = await io.write(path, cardNote(memo, id, a, o.labels), first);
    } else {
      hash = await io.create(path, cardNote(memo, id, a, o.labels));
      counts.missing += memo.media.length;
    }
    record(item, path, hash, a, false);
    counts.created++;
  }

  // ---------------------------------------------------------- days

  async function day(path: string, items: Item[], head: string) {
    let file = await io.read(path);
    const doc = file ? cut(file.text) : { head, parts: [] };
    const changing: { item: Item; at: number | null }[] = [];
    for (const item of items) {
      const at = partOf(doc.parts, item.was ?? item.id);
      if (item.rec) {
        if (at < 0) counts.removed++;
        else if (item.rec.f === item.fp) counts.unchanged++;
        else if (partDigest(doc.parts[at]) !== item.rec.h) {
          counts.conflicts++;
          conflicts.add(path);
        } else changing.push({ item, at });
      } else if (at >= 0) {
        // Imported before, its record gone: take the section as it is.
        out.set(item.id, { p: path, h: partDigest(doc.parts[at]), f: item.fp, t: item.memo.time, d: 1 });
        counts.unchanged++;
      } else changing.push({ item, at: null });
    }
    if (!changing.length) return;

    if (!file && changing.some(({ item }) => item.memo.media.some((m) => m.entry))) {
      // An attachment needs its note.
      const text = stitch(doc);
      file = { text, hash: await io.create(path, text) };
    }
    const saved = new Map<Item, Map<string, string>>();
    for (const { item, at } of changing) {
      const a = await links(path, item);
      saved.set(item, a);
      const text = section(item.memo, item.id, a, o.labels);
      if (at !== null) doc.parts[at] = text;
    }
    for (const { item } of changing.filter((c) => c.at === null).sort((x, y) => x.item.memo.time.localeCompare(y.item.memo.time))) {
      doc.parts.splice(slot(doc.parts, item.memo.time), 0, section(item.memo, item.id, saved.get(item)!, o.labels));
    }
    const text = stitch(doc);
    if (file) await io.write(path, text, file.hash);
    else await io.create(path, text);

    // What the vault now holds of each section (an open note is written
    // through its editor, which may say it its own way).
    const after = cut((await io.read(path))?.text ?? text).parts;
    for (const { item, at } of changing) {
      const index = partOf(after, item.id);
      record(item, path, partDigest(after[index] ?? ""), saved.get(item)!, true);
      if (at === null) counts.created++;
      else counts.updated++;
    }
  }

  // ---------------------------------------------------------- the run

  const days = new Map<string, { items: Item[]; head: string }>();
  const dailyPaths = new Map<string, string | null>();
  for (const item of items) {
    try {
      if (item.rec?.d) {
        const group = days.get(item.rec.p) ?? { items: [], head: dayHead(dayOf(item.memo)) };
        group.items.push(item);
        days.set(item.rec.p, group);
      } else if (item.rec || o.mode === "card" || cards.has(item.id)) {
        await card(item);
        step();
      } else {
        const date = dayOf(item.memo);
        let path: string | null;
        if (o.mode === "daily") {
          if (!dailyPaths.has(date)) dailyPaths.set(date, await io.daily(date));
          path = dailyPaths.get(date)!;
          if (!path) throw new NoDaily();
        } else path = join(o.folder, `${date}.md`);
        const group = days.get(path) ?? { items: [], head: o.mode === "daily" ? "" : dayHead(date) };
        group.items.push(item);
        days.set(path, group);
      }
    } catch (e) {
      if (e instanceof NoDaily) throw e;
      counts.failed++;
      errors.push(`${item.memo.time}: ${message(e)}`);
      step();
    }
  }
  for (const [path, group] of days) {
    try {
      await day(path, group.items, group.head);
    } catch (e) {
      counts.failed += group.items.length;
      errors.push(`${path}: ${message(e)}`);
    }
    step(group.items.length);
  }
  return { counts, records: out, dropped, conflicts: [...conflicts], errors };
}
