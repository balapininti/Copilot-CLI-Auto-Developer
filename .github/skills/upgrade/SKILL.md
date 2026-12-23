---
name: upgrade
description: "Brings an installed copy of this framework up to a newer download without losing the changes made in it. Use when the user downloaded a new version and asks to copy, merge or apply it to the copy they already use, or to undo such an upgrade."
---

# Upgrade an installed copy

The user has two folders: the **download** (the new version) and the **installed copy** (in use, with their own changes). `scripts/upgrade.mjs` in the download works out, file by file, what to add, replace, merge, keep or remove. Never copy files from one to the other yourself, and never decide by reading dates or sizes.

Ask for the path of the installed copy if you do not have it. Run everything from the download folder; it needs Node and git, and no `npm ci`.

1. **Plan.** `node scripts/upgrade.mjs --into "<installed copy>"`. Nothing in the installed copy is changed.
2. **Tell the user** in a few lines: how many files are added, updated and removed; each file under `merged` and `keptYours`, with its `why`; and each conflict.
3. **Settle each conflict.** Open the file named in `settleIn` (in the temporary folder). Between `<<<<<<<` and `>>>>>>>` it shows their version, the original, and the new version. Work out what each side was for, and write one text that does both. Remove all the marker lines. When the two cannot both hold, ask the user which one they want; do not choose for them. To keep or replace a whole file: `--keep-mine <path>` or `--take-new <path>`, repeated for each file and given again on every later run.
4. **Plan again** until `conflicts` is empty. Show the user the text you wrote for each conflict.
5. **Apply** when the user says so: the same command with `--apply`. It keeps a backup and prints where.
6. **Check**, in the installed copy: `npm ci`, `npm run check`, `node scripts/autodev.mjs discovery verify`. Report the real results. If a check fails because of a merged file, show the user the failure and the file.
7. Tell the user to start a new Copilot session, and give them the undo command from the output.

## Rules

- A file under `keptYours` marked "this release's changes to it are not applied" is out of date on purpose. Say so by name.
- `projects/` and `state/` are never part of an upgrade.
- Undo: `node scripts/upgrade.mjs --restore "<backup folder>"`. It puts back the files as they were before the upgrade; edits made since to those files are lost, so ask first.
