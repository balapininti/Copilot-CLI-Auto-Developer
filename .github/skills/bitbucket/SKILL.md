---
name: bitbucket
description: "Works with the project's Bitbucket repositories: clone or reuse a clone from the approved URL, verify the story's release branch, create the story feature branch, inspect diffs, commit, and open pull requests after the gates pass. Use for any git or pull request step of a story."
---

# Bitbucket and git

Run `autodev <command>` as `node "$env:AUTODEV_HOME\scripts\autodev.mjs" <command>`; each prints one JSON envelope (`ok`, then `data` or `error.code`).

Use these commands for repository operations instead of raw `git` for anything that fetches, switches branch, commits or pushes. Reading with `git status`, `git log`, `git diff` and `git show` is fine.

## Contract

| Step | Command |
|---|---|
| State of a clone | `autodev repo status --repo <name>` |
| Get the latest code before reading it | `autodev repo refresh [--repo <name>]` |
| Clone/reuse, verify release branch, create feature branch | `autodev repo prepare --story <S-…> --repo <name>` |
| Go back to a story's branch after the clone was used for something else | `autodev repo prepare --story <S-…> --repo <name>` again: it switches back and keeps the commits and recorded checks (`resumed: true`). `--new-branch` starts a fresh one instead |
| Drop a prepared repository that needs no change after all | `autodev repo release --story <S-…> --repo <name> --reason "…"` |
| Full diff against the release branch | `autodev repo diff --story <S-…> --repo <name>` |
| Commit on the feature branch | `autodev repo commit --story <S-…> --repo <name> --message "<S-…>: …"` |
| Push and open the pull requests of a story that changed several repositories, on one approval | `autodev pr create --story <S-…> --all --file <texts.json> [--approval <id>]`, the file being `{ "<repo>": { "risks": "…", "dependencies": "…" } }` |
| Push and open one pull request | `autodev pr create --story <S-…> --repo <name> [--risks "…"] [--dependencies "…"] [--approval <id>]` |
| What is done and what is still gating | `autodev run show --story <S-…>` |

**Always work from the latest code.** `repo prepare` fetches from the remote every time and creates the story's own branch from the release branch as it is on the remote at that moment; one story, one new branch, never a branch left over from other work. When a story is picked up again it reports `releaseBranchMovedBy`: if that is not 0, tell the user and check the plan against the new commits. For work that is not a story (an investigation, a question, a review of what is there), run `repo refresh` first; if it reports a repository as not up to date, say so in your report.

`CONFLICT` from `repo prepare` means the clone holds another story's unfinished work (its branch, no pull request yet). One clone serves every story of the project, so finish or hand off that story first; never move its changes yourself.

`repo prepare` needs the story to have been read first (`autodev agility story <S-…>`), because the release branch comes from the story.

## What the commands guarantee

- **Approved source and destination only.** A repository is cloned only from the URL named by its `urlEnv`, and only if the host is in `bitbucket.allowedHosts`. An existing clone whose `origin` fetch or push URL differs is refused. Do not run `git remote` or `git config` in a clone.
- **Dirty clones are preserved.** Existing uncommitted changes are reported and left alone. No reset, no clean, no checkout over them.
- **The release branch rules.** The feature branch starts from the story's release branch, which must exist on the remote. If it does not, the result is `BRANCH_MISSING` and nothing falls back to `main`.
- **Unique feature branches.** Named from the project pattern (default `feature/{storyId}-{slug}`), with a numeric suffix if the name is taken.
- **Commits are gated.** `repo commit` is refused until tests, the automated review and the independent review have all passed for the current code.
- **Pull requests are gated twice.** First by those same checks against the committed code, then by the `createPR` policy (normally a person's approval of the exact title, description and branch). Only then is the branch pushed and the PR opened. Nothing is ever merged.

## Errors

| Code | Meaning | What to do |
|---|---|---|
| `DIRTY_WORKTREE` | Uncommitted changes in the clone | Show `details.changes` to the user; they decide |
| `BRANCH_MISSING` | Story names no release branch, or it is not on the remote | Blocker. Ask the user. `--release-branch <name>` is accepted only when the story names none and the user named one; it cannot replace a branch the story names |
| `REPO_URL_NOT_APPROVED` | URL host not allow-listed, or the clone points elsewhere | Stop and report |
| `GATE_FAILED` | A check is missing, failed, or stale | `details.blockers` says which; rerun that check |
| `APPROVAL_REQUIRED` | The PR needs a person's approval | Give the user `details.approvalId`; rerun with `--approval <id>` after they approve |
| `APPROVAL_MISMATCH` | The PR content changed after approval | Request approval again |
| `POLICY_PROHIBITED` | Protected branch, or policy forbids it | Stop |

If no Bitbucket API token is available, `pr create` still pushes the approved branch and returns `manualUrl` plus the prepared title and description for the user to open the PR themselves.

## Rules

- One commit message format: start with the story number.
- Never `git push`, `git reset --hard`, `git clean`, `--force` or `--no-verify`. The hook refuses them and so should you.
- Multiple repositories for one story: prepare, test and review each, then open all pull requests together with `--all`, and name the dependency order in each one's `dependencies`. If it fails half way, `details.opened` and `details.notOpened` say where it stands, and the same approval opens the rest.
