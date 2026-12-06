---
name: learning-management
description: "Saves a reusable learning in the right place: a rule about this project goes into the project's knowledge, a rule that holds wherever a skill is used goes into that skill. Stage the rule with its evidence, get the exact text approved (or saved at once where the project has opted in), and keep an audit trail. Use when a correction, pitfall or convention is worth remembering for next time."
---

# Learning management

Nothing is remembered silently. A learning is saved only through `autodev learn propose`, and every learning has a scope that decides where it goes.

Run `autodev <command>` as `node "$env:AUTODEV_HOME\scripts\autodev.mjs" <command>`; each prints one JSON envelope (`ok`, then `data` or `error.code`).

## Contract

| Step | Command |
|---|---|
| Find what is worth learning from | `autodev learn suggest --story <S-…>` (every story ends with this) |
| Propose | `autodev learn propose --scope project\|skill --skill <area> --rule "…" --evidence "…" --source "<S-… or INC-…>" [--why-project "…"] [--signal <key>]` |
| Set a signal aside | `autodev learn suggest --dismiss <key> --reason "…"` |
| See staged proposals | `autodev learn list` |
| Write an approved one | `autodev learn apply --approval <id>` |
| Check knowledge is untampered | `autodev learn verify` |

`--skill` is the knowledge area: `project-context`, `agility`, `bitbucket`, `db2`, `java-spring`, `browser-playwright`, `testing`, `code-review`, `splunk`, `dynatrace`, `authentication`, `incident-correlation`, `root-cause-analysis`, `workflow-handoff`, `plan-review`, `e2e-scenarios`. The scope decides the file.

## Project or skill: decide before you propose

| `--scope` | The rule is true because of… | Saved to | Used by |
|---|---|---|---|
| `project` | this project: its repositories, services, schemas, data, team conventions | `projects/<id>/knowledge/<area>/approved.md` | sessions of this project only |
| `skill` | how the tool or technique works, in any project | `.github/skills/<skill>/learnings.md` | every project that uses the skill |

Ask one question: **would this rule still be true, word for word, in a different project?** Yes: `skill`. No: `project`.

- "When reading APP.DISCOUNT, always join on CUSTOMER_ID." Names a table of this project: `project`.
- "When a DB2 query returns no rows, always check the schema qualifier before concluding the data is missing." True anywhere DB2 is used: `skill`.
- One lesson often has both halves. Propose them separately: the general technique to the skill, the project's particular fact to the project.

The command checks your choice and refuses a wrong one (`INVALID_ARGUMENT`):

- A `skill` rule may not name this project, its repositories, services, schemas or teams, or a ticket id. Restate it generally, or file it under `project`.
- A `project` rule that names none of those needs `--why-project "<what about this project makes it true>"`. If you cannot say, it is a skill rule.

Never reword a project fact vaguely to get it into a skill. A skill learning is followed in every project.

The evidence and source of a skill learning are kept in this project's audit record and are not written into the skill, so nothing about one project reaches another.

## Every story ends with a learning check

When `autodev next` gives the step `capture-learnings`, run `autodev learn suggest --story <S-…>`. It returns `signals`: evidence of something that went wrong, found in the recorded history.

| `kind` | What it means |
|---|---|
| `blocking-plan-finding` | This story's plan was sent back for a P0 or P1 |
| `gate-failed-repeatedly` | A gate failed more than once on this story before passing |
| `same-finding-on-several-stories` | Much the same plan finding was raised on two or more stories. The strongest signal |
| `plan-area-keeps-failing` | Plans keep getting blocking findings in one area (for example blast radius) |
| `gate-usually-fails-first` | A gate fails first time on most stories |

For each signal, answer its `question`. Then do exactly one of:

- **A general rule would have prevented it:** propose it, filed under the signal's `knowledgeArea`, passing `--signal <key>` so it is not raised again.
- **It was particular to this story, or you cannot state a rule you are sure is true:** `autodev learn suggest --dismiss <key> --reason "…"`.

Also propose a rule for any correction the user gave you during the story that will apply again. Never propose a rule just to clear a signal: a wrong rule is followed on every later story. An empty `signals` list is a normal result.

Learnings come back to you without asking: `autodev context` and `autodev project guidelines` include the ones for the task at hand, marked `approved-learning` (this project) or `skill-learning` (the skill, every project). Treat both as rules.

## Projects that save without review

A project owner may set `learning.persistence: auto-save`. `autodev learn propose` then returns `status: saved-without-review` instead of an approval id: the rule is already in the knowledge file, marked as not reviewed. When that happens:

- Tell the user, in your report, exactly which rules were saved, under which area and in which scope. They can remove one with `autodev learn remove` (add `--scope skill` for a skill learning).
- Be stricter, not looser. Nobody checks the rule before later stories follow it, so save only what the evidence shows to be true in general. When in doubt, dismiss the signal.
- There is a daily limit. `POLICY_PROHIBITED` means it is reached: report the rule to the user instead; do not look for another way to save it.
- You cannot turn this setting on or off, and you cannot remove a learning.

## Procedure

1. **Decide whether it is worth saving.** Good: a project convention that is not written down, a pitfall that cost time, a correction the user gave you that will apply again. Not worth saving: anything already in the guidelines or the code, one-off facts about a single story, anything you are not sure is true.
2. **Write one rule.** One sentence, specific and testable: "When <situation>, always/never <action>." Not a story, not a list.
3. **Propose** with the evidence (what showed this to be true) and the source (the story, incident or review it came from). The command returns the exact text, shown as a diff, the target path and an approval id. No knowledge file is touched.
4. **Show the user** the diff, the evidence, the target path, and ask for an explicit yes or no. They decide by running `autodev approvals review <id> --project <project>` in their own terminal.
5. **Apply** only after approval: `autodev learn apply --approval <id>`. It writes exactly the approved text and records it in the audit log. If they said no, leave it; do not rephrase and re-propose unless they ask.

## What is enforced, so you do not have to remember it

- The approval is bound to the hash of the target path, the file's prior content and the added text. Different text needs a new approval (`APPROVAL_MISMATCH`).
- If the knowledge file changed after the proposal, apply is refused (`CONFLICT`); propose again.
- Every approved file's hash is recorded. A knowledge file edited any other way no longer matches, is reported by `learn verify`, and is not loaded into any agent's context.
- Rules containing secrets or personal data are refused.

## Rules

- Never edit a file under `knowledge/` directly, and never write a learning into guidelines, code comments or instructions as a way around approval.
- A project learning belongs to one project and one area. Do not carry it to another project; if it is true there too, it was a skill learning.
- Never edit a skill's `SKILL.md` or `learnings.md` directly. The command adds the rule and makes the skill point at its learnings.
- Propose at the end of the work, not in the middle, and at most a few. Quality over quantity.
- Offer; do not insist. If the user is not interested, drop it.
