---
name: replay
description: "Works a finished ticket again from the code as it was before and compares the result with what the team shipped, and reports where stories stop for a person. Use for \"replay S-01234\", \"how good would you have done this ticket\", \"how autonomous are we\", \"where do we lose time\"."
---

# Replay a finished ticket, and report on autonomy

Run `autodev <command>` as `node "$env:AUTODEV_HOME\scripts\autodev.mjs" <command>`; each prints one JSON envelope (`ok`, then `data` or `error.code`).

## Where stories stop

`autodev autonomy report [--story <S-…>]`. Tell the user the `findings` and the `byStop` table in a few lines. `toPaste` is the same without ticket numbers or names, for showing to somebody outside the project. Report what the numbers say. Do not advise switching off an approval because it took long; say what would make it shorter.

## Replay

Use a ticket that is finished and merged, and a session that has not worked on it. Do not read the ticket, its comments or its pull request first.

1. **Start**, once for each repository the change touched: `autodev replay start --story <S-…> --repo <name>`. The shipped change is found by the ticket number in the commit messages of the release branch. `NOT_FOUND`, `CONFLICT` or `BRANCH_MISSING`: ask the user for the merge commit (`--shipped <commit>`) or the branch (`--release-branch <name>`). Do not look for it yourself in the git log: that shows you the answer.
2. **Work** it with `autodev next --story <S-…>-REPLAY`, step by step, as any story. Nobody is asked: where you would have asked, take the answer you would have assumed and record it as an assumption.
3. **Read and change code only in the folder `replay start` names.** The project's clone, `autodev repo refresh`, the ticket and Bitbucket hold the answer. If you saw it anyway, say so; the replay is then worth nothing.
4. **Compare**: `autodev replay compare --story <S-…>`. This closes the replay. It runs the tests the team shipped on your code, with a control run. Stuck before the end: add `--reason "why it stops here"`. That is a result too.
5. **Show the user** both patches criterion by criterion: where they behave the same, where not, which assumption was wrong. `shippedTests` says `passed`, `failed`, `proves-nothing`, `inconclusive` or `not-run`; give its `meaning`, not only the word. A different set of files is not a wrong result, and the same set is not a right one.
6. **Record their verdict**, not yours: `autodev replay verdict --story <S-…> --verdict same|better|worse|wrong --notes "…"`.
7. `autodev replay remove --story <S-…>` deletes the folder. Results stay in `autodev replay report`.

## Rules

- A replay is never pushed, and never turned into a pull request by copying its code elsewhere.
- Do not save learnings from a replay while it runs. Afterwards, a rule may come from a difference the user called a mistake.
