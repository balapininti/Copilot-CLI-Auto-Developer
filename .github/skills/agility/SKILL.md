---
name: agility
description: "Reads Digital.ai Agility boards, stories and defects (title, description, acceptance criteria, comments, attachments, dependencies, release branch) and, with approval, adds comments, sets status or creates defects. Use whenever work starts from or reports back to an Agility ticket."
---

# Digital.ai Agility

Run `autodev <command>` as `node "$env:AUTODEV_HOME\scripts\autodev.mjs" <command>`; each prints one JSON envelope (`ok`, then `data` or `error.code`).

Access is token-first. Without a token, and if the project allows it, the same calls go through the user's signed-in Edge profile; the user completes any SSO or MFA prompt themselves. Either way the result has the same shape (`fetchedVia` says which path was used).

## Read (no approval needed)

| Need | Command |
|---|---|
| Prove access works | `autodev agility verify` |
| List team rooms and teams | `autodev agility boards` |
| Read a story or defect | `autodev agility story <S-01234>` |
| Look at the pictures in it (the user is asked first) | `autodev agility images <S-01234>` |

`agility story` returns: `id`, `title`, `description`, `acceptanceCriteria`, `status`, `priority`, `team`, `sprint`, `owners`, `releaseBranch` (+ `releaseBranchSource`), `dependencies.upstream/downstream`, `comments[]`, `attachments[]`, `images[]`, `url`, and `gaps[]`.

Always read `gaps`. It states what the ticket did not provide (typically the release branch or acceptance criteria) and why. Missing acceptance criteria are worked out as below; every other gap is a question for the user before planning.

## Pictures in the ticket

`[image-1]` in the text marks where a picture stands. What it shows may be nowhere in the text, so look before you work out what is wanted.

1. `autodev agility images <D-…>`. The user is asked first: a picture can show personal data, and opening it sends it to the model. They say no, or tell you what it shows: `autodev agility images <D-…> --reason "what they said"`.
2. Open each `file` it returns with your file-viewing tool. If you cannot see pictures, say so and ask the user to paste them. Never guess what one shows.
3. Say what you read from it: which screen, which values, before or after. A picture without a label can be either; ask. Anything you cannot read clearly is a question, not a value.
4. `autodev agility images <D-…> --delete` when you are done. Copies older than a week are removed anyway.

Do not repeat names, numbers or other personal data from a picture in a file, a test, a ticket or the chat.

## Social Security numbers

They are shown as labels, `[SSN-1]`, the same one wherever the number occurs in the ticket. To look the record up, pass the label: `autodev db2 query --story <D-…> --sql "… WHERE T.KEY_COLUMN = ?" --param SSN-1` (`SSN-1:dashed` where the column holds dashes). Never ask the user for the number or write one down; test data uses made-up numbers.

## When the story has no acceptance criteria

Criteria written into the description under an "Acceptance criteria" heading are found and used as they are. When there are none, work them out and have the user approve them in this session:

1. **Read** the title, description, comments, attachments' names and linked items. Then `autodev repo refresh` and read what the code does today for this case: the current behaviour, its limits and its error messages are where most missing criteria are found.
2. **Write** one criterion for each thing that can be observed when the story is done: given a situation, what the user or the calling system sees. Cover the main case, what happens with bad or missing input, who may do it, and what must stay as it is. For a defect, see the next section first. Leave out how it is built.
3. **Ask** the user only what the ticket and the code leave open and what would change the work. Ask everything in one message, numbered, each with the answer you would assume, so that they can reply "1 yes, 2 no". Include a missing release branch and anything else that has to be settled before the plan. Put the questions and answers in the file below as `questions`; they are then not asked again.
4. **Propose.** Write a JSON file in the temporary folder, then `autodev story criteria --story <S-…> --file <file>`:

   ```json
   { "criteria": [
       { "criterion": "A member with an active discount sees the reduced total on the order page.", "source": "ticket", "basis": "Description: 'members should get their discount'" },
       { "criterion": "A guest sees the full price and no discount line.", "source": "assumption", "basis": "The ticket does not mention guests; PricingService.java:41 gives them no discount today" }
     ],
     "outOfScope": [ "Discounts on past orders" ],
     "questions": [ { "question": "Does the discount apply before tax?", "answer": "Yes" } ] }
   ```

   `source` is `ticket`, `comment`, `code`, `data` (rows you read), `document` (a page, contract, regulation or legacy program that states the rule), `user` or `assumption`. Mark what you assumed as an assumption; the user is shown it as one.
5. **Approve.** Show the user the list, then follow `howToApprove`. If they decline, change what they say and propose again.
6. **Offer** to add the approved list to the ticket as a comment (`autodev agility comment`), so the team sees it. The ticket is changed in no other way.

When the ticket is read again later, the approved list stays. `gaps` says so if the ticket has changed since or has got criteria of its own.

## A defect that does not say what should happen

Do not assume it used to work. The implementation may have been wrong from the first day, so neither the code nor its history nor a passing test shows what is right. They show what happens. What should happen comes from somewhere else.

1. **What happens now.** Take it from the ticket's words and pictures, then confirm it: read the code path, and where the project has a database, read the records the ticket names (skill `db2`).
2. **What should happen.** Look in this order, and stop at the first that settles it: the ticket's own words ("instead of", "should", "was before"); a document that states the rule; the story that introduced the behaviour, found through the commit messages of the lines involved; a comparable record or path the ticket or the user calls correct. Nothing settles it: ask the user.
3. **Compare values one by one.** Put the wrong record next to a right one, or the state before next to the state after. List every difference, also those the ticket does not mention. Each of those goes in `alsoSeen`, and is a question to the user: part of this defect, or not?
4. **Ask** the user what only they know: which value is right, what an abbreviation means, whether the comparison record is really correct.
5. **Propose** with `autodev story criteria`. For a defect the file also has:

   ```json
   { "checked": [ "image-1 and image-2", "BILLING.INVOICE rows of the invoice in the ticket and of a correct one", "InvoiceService.total()" ],
     "alsoSeen": [ "The due date is one day early on the wrong invoice; the ticket does not mention it" ],
     "criteria": [
       { "today": "The total of an invoice with a credit note leaves tax out.",
         "criterion": "The total of an invoice with a credit note includes tax.",
         "source": "ticket", "basis": "Description: 'tax is missing when there is a credit note'" },
       { "criterion": "The total of an invoice without a credit note stays as it is.", "source": "code", "basis": "InvoiceService.java:58" } ] }
   ```

   `source: code` is refused for a criterion with a `today`: the code cannot justify changing itself. `alsoSeen` is `[]` when you looked and found nothing. If the likely cause is only a theory, say so to the user as a theory.

**It works as intended.** When the evidence says so, propose that instead of changing code: `autodev story not-a-defect --story <D-…> --file <file>` with `{ "reported": "…", "why": "…", "evidence": [ { "source": "document", "basis": "…" } ] }`. It needs evidence from outside the code, and the user's agreement. That the code does it on purpose is not evidence.

## What is unclear, before the plan

`autodev story clarify --story <S-…> --answers <file.json>` records the questions and the user's answers: `[ { "question": "…", "answer": "…" } ]`. They are given to whoever plans, builds and reviews. Ask everything in one message. Nothing unclear: `--notes "what you checked and why"`. Look for a word with two meanings, a limit without a number, a case the ticket skips, and a clash with what the code does now.

## Write (follows the project's approval policy)

| Need | Command |
|---|---|
| Comment on a ticket | `autodev agility comment <S-01234> --text "…" [--approval <id>]` |
| Set status | `autodev agility status <S-01234> --status "<name>" [--approval <id>]` |

Defects are created by the monitoring pipeline after approval (see `workflow-handoff`), not by hand from here.

On `APPROVAL_REQUIRED`: show the user the exact text and follow `details.howToApprove` (inside a session: `autodev approvals confirm <id>`, run on its own), then rerun the same command with `--approval <id>`. The approval covers that exact text; if you change the text, a new approval is needed.

## Errors, and what to tell the user

- `AUTH_REQUIRED`: no token and no usable browser session. Say which secret is missing (`details.secretName`) or that sign-in was not completed.
- `AUTH_FAILED` / `ACCESS_DENIED`: the token is invalid, or the account cannot see that project. Say so plainly.
- `NOT_FOUND`: no such story visible to this account.
- `PROJECT_SCOPE_VIOLATION`: the ticket belongs to a team that is not one of this project's. It is outside this session; do not work on it here.
- `NOT_CONFIGURED`: a manifest field or environment variable is unset; `details.field` names it.
- `UPSTREAM_ERROR` mentioning rest-1.v1: the instance may use a different API version; see `docs/unsupported.md`.

## Rules

- Never describe a story you could not read. Report the limitation.
- Acceptance criteria and the release branch come from fields that differ per Agility instance (`agility.fields.*` in `project.yaml`). If the field for the release branch is not configured, say so; do not guess it. Acceptance criteria are never made up silently: they are proposed with their source and approved.
- Comments you write must not contain secrets, personal data or raw log payloads.
- Never set a final status ("Done", "Accepted") on your own initiative. Status changes are the user's call.
