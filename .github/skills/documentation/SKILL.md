---
name: documentation
description: "Writes a document (root cause analysis, design, legacy analysis, runbook, release notes, how-to) and gets it published to the team's wiki through the team's own wiki skill, such as Confluence, under the project's publishing policy. Use when the user asks for something to be documented or put on the wiki, or when a finished investigation or change should be written up."
---

# Documentation

Run `autodev <command>` as `node "$env:AUTODEV_HOME\scripts\autodev.mjs" <command>`; each prints one JSON envelope (`ok`, then `data` or `error.code`).

Two things work together:

- **The wiki skill** (named in `autodev docs inbox`, usually `confluence`) creates or updates the page. It is the team's own skill and has its own instructions; follow them.
- **`autodev docs`** does what comes before and after: checks the text, fixes it, applies the project's policy on publishing, and records where the page went.

## Contract

| Step | Command |
|---|---|
| Where to write, where it will go, the policy | `autodev docs inbox` |
| Check a draft and fix its text | `autodev docs prepare --file <name> --title "…" [--kind <kind>] [--story <S-…>] [--parent "<page>"]` |
| Apply the policy; get what may be published | `autodev docs publish --name <D-…> [--approval <id>]` |
| Record the page | `autodev docs published --name <D-…> --evidence <page URL>` |
| What exists | `autodev docs list` |

Kinds: `root-cause`, `design`, `legacy-analysis`, `runbook`, `release-notes`, `how-to`, `other`.

## Procedure

1. `autodev docs inbox`. Write the document as Markdown in the `drafts` folder it returns.
2. `autodev docs prepare --file <name> --title "…" --kind <kind>`. A draft with something that looks like a secret is refused: remove it and prepare again.
3. `autodev docs publish --name <D-…>`.
   - `APPROVAL_REQUIRED`: tell the user the approval id and how to approve; stop. Run it again with `--approval <id>` after they approve.
   - `POLICY_PROHIBITED`: this project does not publish from agents. Tell the user where the prepared file is and stop.
4. It returns `file`, `title`, `space` and `parentPage`. Publish **that file, unchanged**, with the wiki skill, to that space, under that parent. If a page with that title already exists there, update it; do not create a second page.
5. `autodev docs published --name <D-…> --evidence <page URL>`, and give the user the link.

## What a good document has

- The first paragraph says what this is and the conclusion. A reader who stops there has the main point.
- What is verified and what is assumed are kept apart. Evidence is named: the log search, the commit, the legacy member and paragraph, the version and environment.
- A root cause analysis says: what happened and when, the impact, the environment and deployed version, the cause and how it was confirmed, the fix and its ticket, and what would have caught it earlier.
- A legacy analysis says what the old code does, rule by rule, with the member each rule comes from, and what is still unknown.
- Dates are written out. Names of systems are the ones the team uses.

## Rules

- **Publish only what was authorised.** The file from `docs publish`, unchanged, to the space and parent it names. Nothing else goes to the wiki, and never to another space.
- **No secrets, no personal data.** No passwords, tokens, connection strings, customer records or production data values. Describe the shape of data; do not paste rows.
- **Legacy source is quoted, not copied.** A few lines to explain a rule; never a whole member.
- **Do not delete or move pages.** You create a page or update the one with the same title. Anything else is for a person.
- **A document does not replace a gate.** Writing up a change does not stand in for its tests, review or approval.

## Errors

| `error.code` | Meaning | What to do |
|---|---|---|
| `NOT_CONFIGURED` | Publishing is not set up for this project | Tell the user; a person sets `documentation` in `project.yaml` |
| `GATE_FAILED` | The draft has something that looks like a secret | Remove it and prepare again |
| `INTEGRITY_VIOLATION` | The prepared copy changed after it was checked | Prepare again |
| `APPROVAL_REQUIRED` / `POLICY_PROHIBITED` | The project's publishing policy | As in step 3 |
