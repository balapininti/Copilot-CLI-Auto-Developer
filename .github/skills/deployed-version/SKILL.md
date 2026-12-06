---
name: deployed-version
description: "Finds which version of a service is running in an environment (dev, val, production) from Grafana and puts exactly that version of the code in a read-only folder. Use at the start of any root cause analysis of a problem reported in an environment, before reading code, because the newest code is often not what is deployed."
---

# Deployed version (read-only)

Run `autodev <command>` as `node "$env:AUTODEV_HOME\scripts\autodev.mjs" <command>`; each prints one JSON envelope (`ok`, then `data` or `error.code`).

A problem in an environment is a problem in the version deployed there. The newest code may already contain the fix, or may not contain the fault yet. Analyse what is running.

## Contract

| Step | Command |
|---|---|
| The project's environments and services, and the names people use for them | `autodev deployed environments` |
| Which version is running | `autodev deployed version --service <name> --environment <dev\|val\|prod>` |
| Put that version in its own folder | `autodev deployed checkout --service <name> --environment <dev\|val\|prod> [--version <as deployed>]` |

`checkout` returns `path` (the folder to read), `version`, `commit`, and how the working code differs: `latestIsAheadBy`, `filesChangedSince`, `sameAsLatest`.

## Procedure

1. **Which environment and which service.** Take them from what the user said. "Production", "prod", "val" and the like are matched to the project's own names; `autodev deployed environments` lists them. If the user did not say which environment, or the problem could be in more than one service, ask. Do not assume production, and do not assume the newest code.
2. **Check out what is running.** `autodev deployed checkout --service <name> --environment <env>`. It asks Grafana, finds that version in the repository and puts it in `path`. Your working clone and any story branch are not touched.
3. **Read the code in `path`** for the whole analysis. Line numbers in a stack trace refer to this version.
4. **Compare before you conclude.** If `sameAsLatest` is false, look at `filesChangedSince`. If the code path you blame has changed since, read the newer version too (in the clone) and say which is true: the fault is already fixed in newer code and not yet deployed; the fault is still there; or the fault was introduced by a change that is deployed.
5. **Report the version.** Every finding names the environment, the version and the commit it was made on.

## When it does not work

- `versions` has more than one entry: a rollout is in progress or instances disagree. Say so. Analyse the version the failing instance runs if the evidence tells you which; otherwise the one most instances run, and say that you chose it.
- `NOT_CONFIGURED` for Grafana, or Grafana returns nothing: ask the user which version is deployed and pass it with `--version`. Never fall back to the newest code without saying so.
- `NOT_FOUND` for the version: it is not in the repository as a commit, tag or branch by the project's patterns (`deployments.refPatterns`). Tell the user the version and what was tried. If you go on with the newest code, every finding must say it was made on code that may differ from what is deployed.

## Rules

- **Read-only.** The folder in `path` is never edited (the hook refuses it). A fix is made on a story branch, by the `auto-developer`, from the release branch.
- **Nothing is changed in any environment.** You look up a version. You never deploy, restart, roll back or change configuration.
- **One environment at a time.** A different environment is a different version; check it out separately.
