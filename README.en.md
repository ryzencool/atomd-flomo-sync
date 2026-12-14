<p align="center"><img src="icon.png" width="96" alt="flomo"></p>

# flomo Sync

Brings your [flomo](https://flomoapp.com) memos into atomd, and again with each newer export: only what changed comes in. [中文](README.md)

- **Import again and again**: new memos are added, memos changed in flomo are updated where they are, the rest is left alone.
- **Your edits are kept**: a memo you changed in atomd never gets flomo's newer version written over it; one you deleted is not added back.
- **Images, recordings and files** go to the note's attachment folder; recordings keep flomo's transcript.
- New memos go to a note per day, your daily notes, or a note per memo.
- Everything happens on your device.

## Getting started

1. In flomo on the web, open **Account → Export all data** and choose **HTML**. You get a ZIP.
2. In atomd, run **Import a flomo export** from the command palette and choose the ZIP.
3. Check the count and where the memos go, then press **Import**.

To bring in what you wrote since, export again and run the same command.

## Where memos go

Choose in **Settings → Plugins → flomo Sync**:

| New memos go to | Result |
|---|---|
| A note per day, in the folder (default) | `flomo/2026-11-19.md`, the day's memos in time order, between `---` lines |
| Your daily notes | Added after what the day's note already says (made from your daily template when missing) |
| A note per memo, in the folder | `flomo/<first words>.md`, or named by time |

A memo imported before stays in the note it is in.

Each memo in a day's note carries its block id, `^flomo-…`: the plugin finds the memo again by it, and other notes can link to it. A note per memo carries `flomo_id` in its front matter, so you can rename or move it.

## Importing again

| Case | Result |
|---|---|
| New in flomo | Added |
| Changed in flomo, untouched in atomd | Updated in place |
| Changed in both | **Your version is kept**; the notice names the notes |
| Deleted in atomd (the note or its section) | Not added again |
| Deleted in flomo | The note stays |

A memo whose start was edited in flomo is found by its time, when it is the only memo of that second.

**Forget imported flomo memos** clears what the plugin remembers: your notes stay, the next import takes the notes it finds by their ids, and adds again the memos whose notes you deleted.

The plugin's records sync with the vault, so importing on another device makes no duplicates.
