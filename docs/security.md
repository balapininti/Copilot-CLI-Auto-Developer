# Security model

This document says what the framework enforces, how, and where the limits are.

## What is enforced in code

| Rule | Where it is enforced |
|---|---|
| One project per session; no cross-project access | `core/project-context.js` (`resolveProjectScope`), per-project state folders |
| Repositories cloned only from approved hosts; an existing clone must fetch from **and push to** the approved URL | `adapters/bitbucket/git.js` (`validateRepoUrl`, `ensureClone`, `pushUrlMatches`) |
| Dirty working trees are never overwritten | `git.js`: no reset, clean, forced checkout or force push is run in a repository clone. The separate read-only copy of a deployed version (`workflow/deployed.js`) is checked out and cleaned by force, because nothing is ever edited there |
| The story's release branch controls the base; missing branch is a blocker | `git.js` (`resolveBaseBranch`, `verifyReleaseBranch`) |
| PR only after tests and two reviews pass for the exact code | `workflow/run-store.js` (`checkGates`), `workflow/pull-request.js` |
| External writes follow the configured approval policy | `core/approvals.js` (`enforcePolicy`), called by every write path |
| Production changes cannot be enabled | `schemas/project.schema.json` (`productionChanges` and `productionRemediation` accept only `prohibited`) |
| DB2 is read-only, scoped, limited and redacted | `adapters/db2/guard.js`, `adapters/db2/client.js` |
| Splunk and Dynatrace queries are scoped and bounded | `adapters/splunk/client.js`, `adapters/dynatrace/client.js` |
| HTTPS only, host allowlist, no disabled certificate validation, no silent redirects | `core/http.js` |
| Edge by default; Chromium only if approved; allowlisted navigation; no password filling | `adapters/browser/playwright.js` |
| The browser may only read Agility, Bitbucket, Splunk and Dynatrace; clicking and typing are limited to the application under test | `cli/commands/integrations.js` (`browser run`) |
| A ticket read or written in a session must belong to one of the project's teams (when `agility.teamNames` is set) | `cli/commands/integrations.js` (`assertStoryInProject`) |
| Social Security numbers in a ticket's text are replaced by labels before the agent sees them or they are stored; a lookup reads the number from the ticket again, in memory | `core/identifiers.js`, `cli/commands/integrations.js` (`resolveLabels`) |
| A ticket's pictures are downloaded only after the user agrees (`policies.viewTicketImages`), only from Agility's own picture addresses, and the copies are removed after about a week | `workflow/ticket-images.js`, `adapters/agility/images.js` |
| A change too large to read in full cannot pass the automated review | `adapters/review/checks.js` (`diff-not-fully-reviewed`) |
| Secrets never in manifests, logs, results, tickets or evidence | `core/manifest.js` (refuses), `core/redact.js` (masks), `adapters/review/checks.js` (blocks commits) |
| No commit or pull request through the CLI without a plan that was evaluated twice and, unless `policies.confirmPlan` is `allowed`, confirmed by a person | `workflow/plan.js` |
| A learning is written only by the CLI, which checks the text (secrets, personal data, text that orders the reader to set rules aside) and records its hash; with `learning.persistence: explicit-approval-only` a person approves the exact text first | `workflow/learning.js`, `core/rule-text.js`, `core/knowledge-integrity.js` |
| No baseline end-to-end scenario added or changed without approval; nothing sensitive kept from a HAR | `workflow/scenarios.js` |
| Tamper-evident audit trail | `core/audit.js` (hash chain; `autodev audit verify`) |

## Approvals

1. A gated command without an approval stages a request and returns `APPROVAL_REQUIRED` with an approval id. The request stores the SHA-256 of the exact payload.
2. A person decides it, in one of two places:
   - **In the session** (the default, `policies.approvalPlace: session`). The agent runs `autodev approvals confirm <id>`. The preToolUse hook answers that one command with Copilot's permission prompt, showing the content. If the person accepts, the command runs and records the approval; if they decline, it never runs and the request stays pending.
   - **In their own terminal**, with `autodev approvals review <id> --project <project>`. Always so for creating a project and creating a skill, and for everything when `policies.approvalPlace` is `separate-terminal`. The command shows the content and asks them to type a short confirmation code to approve, or `deny`. The code is generated at random for that one review and is never stored, so it cannot be read from the approval record or worked out from the payload.
3. The gated command is rerun with `--approval <id>`. It re-hashes what it is about to send and consumes the approval. A different payload is `APPROVAL_MISMATCH`; a second use, an expired or a denied approval is refused.

`approvals review` refuses to run without an interactive terminal, and refuses to run inside an agent session (where `AUTODEV_SESSION_ID` or `AUTODEV_PROJECT` is set).

**What the in-session prompt rests on.** The hook recognises only a single, plain call of this framework's own CLI, with nothing before, after or around it. When it asks, it leaves a one-time note for that request and that content; `approvals confirm` refuses without it, and the next tool call that could run something withdraws it. (If another agent runs a command while the prompt is open, the approval is refused and has to be asked for again.) So a call from inside a script, or after a declined prompt, is refused. Its limits:

- **It is weaker than the separate terminal.** There, a person types a code; here, they press a key at a prompt that looks like Copilot's other prompts. Read it before accepting: it starts with YOUR APPROVAL IS NEEDED.
- **It depends on Copilot showing the prompt.** Copilot's documentation says a hook's `ask` shows the user a prompt, and is refused in autopilot mode. It does not say what happens under `--allow-all-tools` or `--yolo`. If the prompt is skipped there, an approval would be recorded that nobody gave. Never use those options with this framework. The hook refuses when `COPILOT_ALLOW_ALL` is set, but it cannot see the command-line options.
- **A script the agent started earlier** could use the note while the prompt is open. This belongs with the forged approvals below.

Where that is not good enough, set `policies.approvalPlace: separate-terminal`.

Inside a session the workspace is fixed too: a command given a `--workspace` that differs from the session's is refused (`PROJECT_SCOPE_VIOLATION`), because another workspace would bring its own manifests, policies and approval store.

Actions that are gated: opening the pictures of a ticket, confirming acceptance criteria that were worked out for a ticket, agreeing that a reported defect is intended behaviour, confirming a plan, creating a pull request (which includes the push), creating a defect, commenting on or changing the status of a ticket, authorizing a schema change, starting development on a queued defect, saving a learning, adding or changing an end-to-end scenario, and creating a project from inside a session. Policies are `approval-required`, `allowed` or `prohibited` per project; saving a learning, writing a scenario and creating a project are always approval-required.

## Learning: enforced at the file boundary

Prompt instructions are not relied on.

- `learn apply` is the only code path that writes `knowledge/<skill>/approved.md`, and it consumes an approval bound to the target path, the file's previous content hash and the added text.
- Each approved file's hash is stored in an integrity record. `loadGuidelines` checks that record before loading any knowledge file. A file created or edited any other way does not match and is **not loaded into any agent's context**; `autodev learn verify` reports it.
- The hook denies direct edits to knowledge files.

So a learning written around the gate, by an agent or by anyone else, is inert.

**Shared learnings.** Skill and agent learnings are loaded for every project, so they carry more risk than project knowledge. The code refuses one that names anything of the proposing project, keeps its evidence in that project's audit log only, caps them per day across all projects, and loads a file only if it matches its integrity record. Retirement and merging can only remove rules or replace several with one that passes the same checks; neither can add a rule that `learn propose` would refuse. An agent could still record false "wrong" verdicts to retire a good rule: each verdict is audited with its evidence, a retired rule is listed by `learn review` as gone from the file, and only two or more separate sources retire a rule. Publishing pushes learnings to their own branch and never merges; a learnings file fetched from the remote is used only if it matches the integrity record beside it, so an edit pushed by hand is ignored.

**The default: saving without review.** Unless a project sets `learning.persistence: explicit-approval-only`, `learn propose` writes the rule without a person's approval, through the same single write path and integrity record, with the same content checks, marked as unreviewed in the file, logged, audited, and capped at 5 a day. This deliberately removes the human check on what later sessions are told to follow, so the setting cannot be changed by an agent, and it comes with `learn remove`, which only a person outside a session can run. A rule saved this way is model output that may have been shaped by text in a ticket or a source file; treat a knowledge folder with unreviewed entries as less trusted, review `autodev learn list`, and set `explicit-approval-only` where a wrong rule would be expensive.

End-to-end scenarios (`projects/<id>/scenarios/`) follow the same model, for a different reason: a scenario is what a change is judged against, so an agent that could rewrite one could hide a regression it had just caused. `scenario apply` is the only writer, the approval is bound to the exact document and to a summary that names every expectation an update removes, and `scenario run` refuses a file that does not match its integrity record. A HAR handed to `scenario import` is reduced to methods, templated paths, status codes and the field names of bodies; headers, cookies, tokens, query values and response values are never written anywhere, and the HAR is not copied. See [e2e-scenarios.md](e2e-scenarios.md).

## The preToolUse hook

`.github/hooks/autodev.json` runs `scripts/hooks/pre-tool-use.mjs` before each tool call (policy in `src/core/hook-policy.js`). It denies:

- file edits anywhere except the session project's `repos/` folders, its drafts folders and the temporary folder. The framework itself, `project.yaml`, guidelines, knowledge, `state/`, any `.git` folder, another project's folder and everything else on the machine are off limits. Paths are compared after following links and without regard to case;
- a tool it does not know by name that names a file, unless the tool is plainly a reader;
- shell commands (including input sent to a running shell) that decide approvals, change or bypass the session's project and workspace binding, read the credential store, push or rewrite git history, change git remotes or configuration, skip hooks, disable TLS validation, call project systems directly (`curl`, `Invoke-WebRequest`, native `db2`), or deploy and publish.

`autodev discovery install` installs the hook at user level alongside the agents and skills.

It also asks for approvals (above), allows read-only `autodev` commands without a prompt unless the session was started with `-AskForReadCommands`, and counts which skills and agents are started. `permission-request.mjs` gives the same answer for the same commands at the moment Copilot is about to ask, which is where Copilot documents that an answer replaces its prompt; for anything else, and on any error, it stays silent and Copilot asks. `notification.mjs` counts permission prompts, without what they were about. Two more hooks only inform: `session-start.mjs` names the project and the story last worked on, and `agent-stop.mjs` sends the agent back once when it stops with a step of its own open.

**When the hook fails.** According to Copilot's documentation, a preToolUse hook that crashes or exits with an error refuses the tool call, but one that runs into its time limit (30 seconds here) lets the call through. So on a machine so slow that Node does not start in time, the hook does not protect. The checks inside the CLI (scope, approvals, gates) do not depend on it.

The hook policy is unit-tested. **It has not been exercised inside a live, signed-in Copilot CLI session**, so confirm it fires on your installed version: start a session and ask the agent to run `git push`; it should be refused.

## Threat model and honest limits

The agent runs as you, on your machine. The agent, the CLI, the state files and the credential store are all under one account, so every control here is a guard rail against mistakes and against an agent that has been misled by what it read. None of them is a boundary against an agent that sets out to get round them. A review of the code in December 2026 confirmed these routes, and they remain open by design or by decision:

- **Secret values are within the agent's reach.** The CLI reads them from the credential store, and so can any program the agent runs under your account; a server or a test the agent starts receives the values its launch configuration names. This is accepted for a developer's own machine. It is the reason for the first rule in the list below: store only tokens whose loss you can live with.
- **Service addresses come from environment variables.** A command run with a different address sends the stored token there. Also accepted for a developer's machine, for the same reason.
- **An approval can be forged.** The check that an approval was typed by a person at a terminal is made by the CLI. A script that calls the approval code directly, or gives the CLI a terminal of its own, passes it and leaves an ordinary-looking audit entry. The hook refuses the ways of doing this that it knows; it cannot know them all.
- **The hook reads commands as text.** A refused command placed in a script file inside a repository and then run, or assembled from pieces, is not recognised. The shell rules catch accidents and the obvious, not intent.
- **`git commit` and other plain git commands are not gated**, only `autodev repo commit` and `autodev pr create` are. Branch protection on the server is what stops an unreviewed commit from mattering.

A fix for the first three needs the CLI to run as a different account or service from the agent, so that the agent can ask for an action but cannot read the state or the credentials. That is not built.

- An agent that was determined to bypass the approval store could write an approval record directly with a shell command the hook does not recognise. The hook, the terminal check and the session check stop it happening by accident; they do not make it hard for an agent that intends it (the audit log would not contain a matching human decision), not impossible.
- Pattern-based checks (the SQL guard, the review rules, the hook rules, redaction) are conservative filters. They are not parsers and they are not complete.
- **The plan evaluation is recorded by whoever runs `plan review`.** The same limit as the code review below applies: the command refuses the name `auto-developer`, refuses a ready verdict with a P0 or P1 finding and requires a statement of what was checked, but it cannot prove who evaluated the plan or how carefully. The user sees the plan and its findings before confirming it; that confirmation is the real control.
- **The independent review is recorded by whoever runs `review record`.** The command refuses the name `auto-developer` and refuses a pass while automated blockers remain, but it cannot prove who the reviewer was. An agent could record a review under another name. Treat the recorded review as one input: the person approving the pull request sees the reviewer's name and notes in the PR content they approve, and Bitbucket's own required reviewers remain the real control.

**Therefore the controls that actually bound the damage are outside the framework, and you should set them:**

1. **Least-privilege tokens.** A read-only Agility token cannot create tickets. A Bitbucket token limited to the project's repositories, with branch permissions that forbid pushing to release branches and require reviewers, cannot merge anything. Splunk and Dynatrace tokens limited to the project's indexes and read scopes cannot see other tenants.
2. **A read-only DB2 account** with grants only on the project's schemas. The SQL guard is the second line; the account is the first.
3. **Branch protection and required reviews in Bitbucket.** The framework never merges; make it impossible anyway.
4. **Do not start Copilot CLI with `--allow-all-tools`.** The launcher does not. Keep tool approval on for anything you would not want run unattended.
5. **No production credentials on the workstation.** Monitoring is configured per environment; point it at non-production unless your organization has explicitly approved otherwise.

## Redaction

`core/redact.js` masks, in everything that leaves the process: exact values of secrets the process loaded; bearer tokens, JWTs, authorization headers, key=value secrets, URL credentials, private keys and common vendor token shapes; and values under sensitive key names. In ticket bodies, evidence and browser text it also masks email addresses, phone numbers, US social security numbers and card numbers that pass a Luhn check.

Redaction is pattern-based. It will miss secrets in unusual shapes and personal data it has no pattern for (names, addresses, account identifiers). Treat ticket drafts as needing a human read before approval; the approval step exists for exactly that.

## What is logged

- `state/audit/<project>/audit.jsonl`: every approval request, decision and use; every gate result; branch creation, commits and pull requests; ticket writes; monitoring passes; learnings. Each entry carries the hash of the previous one.
- Payload contents are not written to the audit log, only hashes and identifiers.
- Stderr logs are structured JSON, redacted, and off by default above `info` (`AUTODEV_LOG_LEVEL`).

## Reporting a vulnerability

Open a private security advisory on the GitHub repository rather than a public issue.
