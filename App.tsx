// flomo sync: brings a flomo export (a ZIP) into the vault, and again with
// each newer export: new memos are added, changed ones updated where they
// are, notes edited in the vault are never overwritten. Nothing leaves the
// device: the ZIP is copied into the plugin's own folder, unpacked there,
// read, and removed afterwards.
import * as fs from "fs/promises";
import process from "process";
import {
  call, t, dialog, vault, settings, toast, commands, statusBar,
} from "atomd";
// Ships manifest.json, the icon and the translations in the package.
import "./atomd/assets";
import { type Memo, parseExport } from "./src/flomo";
import { type CardName, dayOf, folderPath, memoIds } from "./src/notes";
import { type Io, type Mode, NoDaily, type Rec, type Result, importMemos } from "./src/sync";

/** Where the picked ZIP and what it unpacks to stay while importing. */
const WORK = "import";

type Options = { folder: string; mode: Mode; cardName: CardName };

class Stop extends Error {}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const labels = () => ({ voice: t("note.voice"), missing: t("note.missing") });

// ------------------------------------------------------------ records

const vaultScope = { scope: "vault" as const };

/** Every memo imported before, by id (`m/<id>`). */
async function readRecords(): Promise<Map<string, Rec>> {
  const out = new Map<string, Rec>();
  for (let after: string | undefined; ; ) {
    const { entries, next } = await call("atomd.storage.list", { prefix: "m/", values: true, limit: 1000, ...(after ? { after } : {}), ...vaultScope });
    for (const e of entries) out.set(e.key.slice(2), e.value as Rec);
    if (!next) return out;
    after = next;
  }
}

async function saveRecords(records: Map<string, Rec>, dropped: string[]) {
  const ops = [
    ...dropped.map((id) => ({ op: "delete" as const, key: `m/${id}` })),
    ...[...records].map(([id, value]) => ({ op: "set" as const, key: `m/${id}`, value })),
  ];
  for (let i = 0; i < ops.length; i += 500) await call("atomd.storage.batch", { ops: ops.slice(i, i + 500), ...vaultScope });
}

async function forget() {
  const records = await readRecords();
  if (!records.size) return toast.show(t("notice.nothingToForget"));
  const ok = await dialog.confirm(t("forget.title", { count: records.size }), { message: t("forget.message"), confirmLabel: t("forget.confirm"), danger: true });
  if (!ok) return;
  const ops = [...records.keys()].map((id) => ({ op: "delete" as const, key: `m/${id}` }));
  for (let i = 0; i < ops.length; i += 500) await call("atomd.storage.batch", { ops: ops.slice(i, i + 500), ...vaultScope });
  toast.show(t("notice.forgotten", { count: records.size }));
}

// ------------------------------------------------------------ the export

/** Removes `path` of the plugin's folder, with what is in it. */
async function removeTree(path: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(path);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    for (const name of await fs.readdir(path)) await removeTree(`${path}/${name}`);
    await fs.rmdir(path);
  } else {
    await fs.unlink(path);
  }
}

const own = (path: string) => `${process.dataDir}/${path}`;

async function readExport(): Promise<{ memos: Memo[]; skipped: number } | null> {
  const picked = await call("atomd.data.pick", {
    to: WORK, title: t("pick.title"), filters: [{ name: t("pick.filter"), extensions: ["zip"] }],
  }, { timeout: 0 });
  if (!picked?.length) return null;
  statusBar.set(t("status.unpacking"), { icon: "download" });
  const { files } = await call("atomd.data.unzip", { from: picked[0].path, to: `${WORK}/export` }, { timeout: 0 });
  const entries = new Set(files.filter((f) => !f.includes("__MACOSX/")));
  const pages = [...entries].filter((f) => /\.html?$/i.test(f));
  if (!pages.length) throw new Stop(t("error.notExport"));
  statusBar.set(t("status.reading"), { icon: "download" });
  const memos: Memo[] = [];
  let skipped = 0;
  for (const page of pages) {
    const found = await parseExport(await fs.readFile(own(page), "utf8"), page, entries, pause);
    memos.push(...found.memos);
    skipped += found.skipped;
  }
  if (!memos.length) throw new Stop(t("error.notExport"));
  memos.sort((a, b) => a.time.localeCompare(b.time));
  return { memos, skipped };
}

// ------------------------------------------------------------ the vault, for the engine

function vaultIo(): Io {
  return {
    async read(path) {
      if (!(await call("atomd.vault.stat", { path }))) return null;
      const file = await vault.read(path);
      return { text: file.text ?? "", hash: file.hash };
    },
    exists: async (path) => (await call("atomd.vault.stat", { path })) != null,
    create: async (path, text) => (await vault.create(path, { text })).hash,
    write: async (path, text, ifHash) => (await vault.write(path, { text }, ifHash)).hash,
    attach: async (note, entry, name) => (await call("atomd.vault.attach", { to: note, name, from: entry }, { timeout: 0 })).link,
    async daily(day) {
      const note = await call("atomd.vault.periodicFile", { period: "day", date: day, create: true });
      return note?.exists ? note.path : null;
    },
    async cards() {
      const found = new Map<string, string>();
      for (let cursor: string | null = null, waited = 0; ; ) {
        const page = await vault.queryFiles({
          where: { field: "frontmatter.flomo_id", op: "exists" },
          select: ["path", "frontmatter.flomo_id"],
          limit: 1000,
          cursor,
        });
        if (!page.ready) {
          // Right after atomd starts, its index is still being built.
          if (++waited > 30) throw new Stop(t("error.indexing"));
          await new Promise((resolve) => setTimeout(resolve, 500));
          found.clear();
          cursor = null;
          continue;
        }
        for (const row of page.rows) {
          const id = (row as { frontmatter?: Record<string, unknown> }).frontmatter?.flomo_id;
          if (typeof id === "string" && id.trim() && !found.has(id.trim())) found.set(id.trim(), row.path);
        }
        if (!page.next) return found;
        cursor = page.next;
      }
    },
    progress: (done, total) => statusBar.set(t("status.importing", { done, total }), { icon: "download" }),
  };
}

// ------------------------------------------------------------ importing

let running = false;

function summary(r: Result): string {
  const c = r.counts;
  const parts = [t("summary.created", { count: c.created }), t("summary.updated", { count: c.updated }), t("summary.unchanged", { count: c.unchanged })];
  if (c.conflicts) parts.push(t("summary.conflicts", { count: c.conflicts }));
  if (c.removed) parts.push(t("summary.removed", { count: c.removed }));
  if (c.files) parts.push(t("summary.files", { count: c.files }));
  if (c.missing) parts.push(t("summary.missing", { count: c.missing }));
  if (c.failed) parts.push(t("summary.failed", { count: c.failed }));
  return parts.join(" · ");
}

async function run() {
  if (running) return toast.show(t("notice.running"));
  running = true;
  try {
    const o = await settings.get<Options>();
    const folder = folderPath(o.folder ?? "flomo");
    if (folder === undefined) throw new Stop(t("error.folder", { folder: o.folder }));
    const mode: Mode = o.mode === "card" || o.mode === "daily" ? o.mode : "day";
    const read = await readExport();
    if (!read) return;
    const { memos, skipped } = read;
    const records = await readRecords();
    const known = memoIds(memos).filter((id) => records.has(id)).length;
    const media = (kind: string) => memos.reduce((n, m) => n + m.media.filter((x) => x.kind === kind).length, 0);
    const ok = await dialog.confirm(t("confirm.title", { count: memos.length }), {
      message: [
        t("confirm.range", { from: dayOf(memos[0]), to: dayOf(memos[memos.length - 1]) }),
        t("confirm.media", { images: media("image"), voices: media("audio"), files: media("file") }),
        known ? t("confirm.known", { count: known }) : "",
        skipped ? t("confirm.skipped", { count: skipped }) : "",
        t(`confirm.to.${mode}`, { folder: folder || "/" }),
      ].filter(Boolean).join("\n"),
      confirmLabel: t("confirm.import"),
    });
    if (!ok) return;
    const result = await importMemos(vaultIo(), memos, { mode, folder, cardName: o.cardName === "time" ? "time" : "title", labels: labels() }, records);
    await saveRecords(result.records, result.dropped);
    for (const e of result.errors.slice(0, 20)) console.warn(`flomo-sync: ${e}`);
    const conflicts = result.conflicts.length
      ? "\n" + t("notice.conflicts", { notes: result.conflicts.slice(0, 3).map((p) => p.split("/").pop()).join("、"), more: result.conflicts.length > 3 ? "…" : "" })
      : "";
    toast.show(t("notice.done", { details: summary(result) }) + conflicts);
  } catch (e) {
    toast.show(e instanceof Stop ? e.message : e instanceof NoDaily ? t("error.noDaily") : t("notice.failed", { error: message(e) }));
  } finally {
    running = false;
    statusBar.set(null);
    await removeTree(own(WORK)).catch(() => {});
  }
}

commands.onInvoked((id) => {
  if (id === "flomo-sync.import") void run();
  else if (id === "flomo-sync.forget") void forget();
});
