# Upgrading a copy you have changed

For when you download a new version and have your own edits in the copy you use. (If your copy is a git clone and your edits are committed, `git pull` does the same job.)

## Let Copilot do it

1. Download and unpack the new version **next to** your copy, not over it, for example `C:\Downloads\Copilot-CLI-Auto-Developer`.
2. Start Copilot in the new folder:

   ```powershell
   cd C:\Downloads\Copilot-CLI-Auto-Developer
   copilot
   ```

3. Say:

   > Upgrade my installed copy at C:\DevWorkspace\automation with this version. Use the upgrade skill.

It shows you what will change, settles files that both you and the new version changed, asks where the two cannot both hold, and applies the result when you agree.

## Or do it yourself

```powershell
node scripts\upgrade.mjs --into C:\DevWorkspace\automation            # what would happen; changes nothing
node scripts\upgrade.mjs --into C:\DevWorkspace\automation --apply    # do it
```

Then, in your copy: `npm ci`, `npm run check`, `node scripts\autodev.mjs discovery verify`, and a new Copilot session.

## How it knows what is yours

The download carries the text of every earlier version (`releases/history.br`). Each file in your copy is compared with it:

| Your file | What happens |
|---|---|
| Matches an earlier version | You did not change it: replaced by the new one |
| Changed by you, not by the new version | Kept |
| Changed by both, in different places | Merged, keeping both changes |
| Changed by both, in the same lines | A conflict. **Nothing at all is applied** until every conflict is settled |
| Exists only in your copy | Not touched, and not mentioned |
| No longer in the framework | Removed if you had not changed it; otherwise kept and reported |
| Missing from your copy | Added. From the second upgrade on, a file you removed since the last one stays removed, unless the new version changed it |

Files copied over by hand earlier are fine, even from different versions: the starting version is worked out for each file separately. Line endings do not count as a change. Your `projects\` and `state\` folders are not part of it.

A conflict is settled in the file named under `settleIn`, or for a whole file with `--keep-mine <path>` or `--take-new <path>`.

A merge without a conflict means the two changes are in different lines. It does not prove they work together, which is why `npm run check` comes afterwards.

## Undo

Every upgrade first saves what it replaces under `state\upgrade-backups\` and prints the command to put it back:

```powershell
node scripts\upgrade.mjs --restore C:\DevWorkspace\state\upgrade-backups\<date>
```

## For whoever publishes the framework

Run `npm run release:history` on the branch that is released, after merging, and commit `releases/history.br`. Without it, the newest version is missing from the history, and people who upgrade from it get conflicts they should not.
