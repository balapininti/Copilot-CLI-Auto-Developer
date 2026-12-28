# Architecture

## The idea in one paragraph

GitHub Copilot CLI supplies the reasoning. This framework supplies everything around it that must not be left to reasoning: which project is in scope, how each system is reached and authenticated, what may be read, what needs a person's approval before it is written, and what has to be true before a pull request can exist. Agents and skills are Markdown; every action they take goes through one local Node.js command (`autodev`) that enforces the rules in code. There is no MCP server anywhere.

Diagrams of everything on this page are in [diagrams.md](diagrams.md). To install and configure, see [setup.md](setup.md).

## Layers

```
Copilot CLI session
  agents      .github/agents/*.agent.md       who coordinates what
  skills      .github/skills/<name>/SKILL.md  how to use one capability
  hook        .github/hooks/autodev.json      denies tool calls that go around the gates
      |
      v   node scripts/autodev.mjs <command>     one JSON result envelope per call
autodev CLI   src/cli
  workflow    src/workflow     next step, context bundle, plans and plan facts, run state and gates,
                               review checklists, pull requests, learning and learning signals,
                               scenarios, onboarding, discovery
  monitoring  src/monitoring   incident model, correlation, worker, handoff queue
  adapters    src/adapters     agility, bitbucket (git + REST), db2, java, testing, review, splunk, dynatrace, browser
  core        src/core         errors, results, redaction, logging, state, audit, approvals,
                               manifest, project scope, HTTP, secrets, authentication, hook policy
      |
      v
Agility · Bitbucket · DB2 · Splunk · Dynatrace · Microsoft Edge (Playwright)
```

A second entry point does not involve Copilot at all: Windows Task Scheduler runs `autodev monitor run` on a schedule. That is the monitoring worker.

## Agents

| Agent | Role | Tools |
|---|---|---|
| `auto-developer` | The only coordinator of development and pull requests: ticket to PR | read, search, edit, execute, agent, todo |
| `incident-investigator` | Monitoring and root-cause analysis; prepares defects; never changes code | read, search, execute, agent, todo |
| `project-onboarder` | Builds a new project from existing clones, skills and documents; proposes it for approval; never develops | read, search, edit, execute |
| `front-door` | Sorts a request that arrives with no agent chosen and hands it to one agent; does none of the work | read, search, execute, agent |
| `plan-reviewer` | Independent evaluation of the plan before any code; records the verdict that gates commits and PRs | read, search, execute |
| `code-reviewer` | Independent review; records the verdict that gates the PR | read, search, execute |
| `test-validator` | Runs and interprets test stages | read, search, execute |

Capabilities live in skills, not agents, so nothing is duplicated: `project-context`, `agility`, `bitbucket`, `db2`, `java-spring`, `browser-playwright`, `testing`, `code-review`, `splunk`, `dynatrace`, `authentication`, `learning-management`, `incident-correlation`, `root-cause-analysis`, `workflow-handoff`, `e2e-scenarios`, `onboarding`, `plan-review`, `replay`.

## Workspace

```
C:\DevWorkspace\
  automation\                  this repository
  projects\<project-id>\
    project.yaml               mappings and policies; names of secrets, never values
    guidelines\*.md            the team's standards
    knowledge\<area>\approved.md    learnings, saved unreviewed by default, or after approval
    scenarios\<name>.json       baseline end-to-end journeys, written only after approval
    repos\<repo-name>\         clones the agent works in
  state\                       written only by the autodev CLI
    approvals\ audit\ runs\ evidence\ incidents\ monitor\ handoff\ learning\ scenarios\ onboarding\ sessions\
```

Skills are generic. Everything specific to a project is under `projects/<id>/` and is loaded only for that project.

## Discovery

Copilot CLI finds custom agents in `.github/agents` of the folder it is started in and in `~/.copilot/agents`, and skills in `.github/skills` and `~/.copilot/skills`. Being somewhere under `C:\DevWorkspace` does not make them discoverable. Two supported setups:

1. `scripts\Start-AutoDev.ps1` starts Copilot CLI in the automation folder (repository-level discovery).
2. `autodev discovery install` copies agents, skills and the hook into the user-level folders, with a manifest so `discovery uninstall` removes exactly what it added. Sessions are still started through the launcher, which is what binds a session to a workspace and project.

`autodev discovery verify` validates every agent, skill and hook file against the documented format and, when the `copilot` command is installed, asks it which skills it can see.

## The principles the code is built on

**One owner per piece of state.** The project manifest owns mappings and policy. The run store owns a story's branches and gate results. The incident store owns incidents. The queue owns handoff tasks. The approval store owns decisions. Nothing is cached in two places and reconciled later.

**Scope is checked once, at the door.** A session is bound to one project (`AUTODEV_PROJECT`, or a write-once session record). Every command resolves its project through `resolveProjectScope`, and a mismatch is `PROJECT_SCOPE_VIOLATION`. State is stored per project, so project A's incidents, approvals, learnings and telemetry are not reachable from project B's session.

**Approvals are bound to content.** An approval records the SHA-256 of the exact payload. Executing the action re-hashes what is about to be sent and consumes the approval. Changed content, a reused approval and an expired one are all refused.

**The plan is evaluated before the code exists.** A story's plan is recorded and evaluated by an agent that did not write it. The verdict is bound to the hash of the plan text, so a revised plan needs a new evaluation, and a plan with a blocking finding cannot be signed off. See [plan-review.md](plan-review.md).

**The order of work is computed, not remembered.** `autodev next` derives the one next step from recorded state: who acts, the command, and why. An agent that loses track, or a session that is restarted, asks again and gets the same answer. `autodev context` gives each step one trimmed bundle of what it needs.

**Facts are looked up before anything is judged.** Whether a named file exists and who else uses a class are not matters of opinion, so `plan check` and `code refs` find them, and the reviewer starts from them.

**A sign-off names what it covered.** A ready plan verdict and a passing code review each carry a checklist (nine areas for a plan, ten for code) stating what was looked at. An area left out or unchecked is refused.

**Learning is always attempted and, by default, saved without review.** Every story ends with a search of the recorded history for evidence worth turning into a rule. A proposed rule is saved at once and marked as not reviewed, unless the project owner requires a person to approve its exact text first; either way there is one write path, an integrity record, and a way for a person to remove a rule.

**A learning goes where it is true.** `learn propose` takes a scope. A project learning is written under the project and loaded only there. A skill learning is written to `.github/skills/<skill>/learnings.md`, loaded for every project, and the skill is made to point at it. The command refuses a skill rule that names the project's repositories, services, schemas, teams or a ticket, and a project rule that names none of them unless the proposer says why it is specific; a skill learning's evidence and source stay in the proposing project's audit record. Skill learnings have their own integrity record beside the skills (`learnings-integrity.json`), so they travel with the repository, and content that does not match it is not loaded.

**Agents learn too.** A third scope, `agent`, holds rules about how an agent goes about its work in any project (`workflow` for every agent). They are written to `.github/learnings/agents/<agent>.md` under the same write path and integrity record as skill learnings, and `autodev context` gives each task the rules of the agents that do it. Shared learnings (skill and agent) do not depend on whichever project was active: their settings are in `.github/learnings/settings.json`.

**Learnings are kept true and few.** Saving is the easy half. Every piece of work ends with a learning check (`learn suggest` for a story, `learn reflect` for anything else). Sessions record whether a saved rule helped or was wrong (`learn feedback`); a rule that separate pieces of work found wrong, more often than it helped, is retired. Rules that say the same thing are replaced by one (`learn merge`), which can only reduce the number of rules, and a full file takes no more. A rule that was removed, merged away or retired is recorded by a hash of its text and is refused if proposed again.

**Shared learnings are published, not merged.** `learn publish` builds a commit from the remote learnings branch plus this machine's learnings, without touching the working folder, the index or the current branch, and pushes it to `autodev/learnings`. Protected branch names are refused as the target. Before that it takes in other machines' rules and removals, and only from files that match the integrity record published with them. A person merges the branch.

**Requests are sorted before they are worked on.** `autodev route` reads a request and returns the ticket and incident ids that are really in it and the agent its wording points to, or none. The `front-door` agent uses it, hands the request to one agent, and may not pass on an id the command did not return.

**Gates are bound to code.** Test and review results are recorded against a git tree id, a fingerprint of the entire working tree. A pull request can be created only when the committed tree has that id. "Tests passed" can never refer to an earlier version of the change.

**Write-ahead for external writes.** Before a ticket is created, the intent is saved. If the process dies mid-write, the next pass looks the ticket up by its idempotency marker before doing anything else.

**Idempotency keys come from the data.** A defect's marker is derived from project, environment, service and error fingerprint. A handoff task id is derived from project and defect. Re-running is always safe.

**The lifecycle is a table.** An incident moves between states through a pure transition function; side effects happen outside it. Invalid moves are errors.

**Explicit unsupported states.** An integration that is not available says so with a specific error code. Nothing is simulated and nothing is assumed to work.

## The result contract

Every command prints one JSON object on stdout and structured, redacted logs on stderr.

```json
{ "ok": true,  "data": { }, "meta": { "command": "...", "projectId": "...", "dryRun": false, "durationMs": 12 } }
{ "ok": false, "error": { "code": "APPROVAL_REQUIRED", "message": "...", "retryable": false, "details": { } }, "meta": { } }
```

Exit codes: `0` success, `1` unexpected, `2` usage or configuration, `3` waiting on a person (approval or sign-in), `4` refused by policy or a gate, `5` upstream or transient.

## Ticket to pull request

The agent asks `autodev next` before every step; the order below is computed from recorded state, not held in the agent's instructions.

```
project resolve -> session select
   -> agility story       the ticket; its acceptance criteria are kept with the story
   -> agility images      the ticket's pictures, once the user agrees to open them
   -> story criteria      when the ticket has none: worked out from ticket, code and data, approved by the user;
                          for a defect, what happens today against what should happen
      story not-a-defect  or: it works as intended; the user agrees, and no code is changed
   -> repo prepare        clone/reuse, verify release branch, create feature branch
   -> context, code refs  one trimmed bundle for planning; who uses what will change
   -> story clarify       what could be understood in two ways, settled with the user
   -> plan submit         the written plan: criteria, changes, edge cases, tests, risks
   -> plan check          looked-up facts: named files and identifiers, unmentioned callers,
                          criteria the plan may skip
   -> plan-reviewer       evaluates nine areas against the ticket and the code, findings P0 to P4;
                          records "ready" for that exact plan text, or sends it back; a signed-off plan is evaluated once more
                          (every evaluation counts against planning.maxRounds, six by default)
   -> plan confirm        the user confirms exactly that plan and accepts its P2 findings
                          (skipped when policies.confirmPlan is "allowed")
   -> test reproduce      a defect only: a test that fails on the code as it is
   -> edit code           the agent, inside projects/<id>/repos only; slice by slice if the plan has slices
   -> test run            records gate "tests"              (tree id)
      scenario run        affected end-to-end scenarios; evidence, not a gate
   -> review run          records gate "automated-review"   (tree id)
   -> code-reviewer       ten-area checklist; records gate "independent-review" (tree id)
   -> repo commit         refused unless the plan is ready and all three gates match the working tree
   -> pr create           gates checked against the commit, then the createPR policy,
                          then push + open PR. Never merged.
   -> learn suggest       what went wrong on this story and what keeps recurring;
                          a rule is saved (or, where the project asks, proposed for approval), or the signal is dismissed
   -> report
```

## Monitoring to development

```
Task Scheduler -> monitor run (one bounded pass)
   1. finish pending work     approved tickets, interrupted writes, unqueued handoffs
   2. read the next window    Splunk errors, Dynatrace problems and metrics, scoped and capped
   3. normalise + correlate   common incident model; trace id, else service and time
   4. deduplicate             project + environment + service + fingerprint + window
   5. map to repositories     unknown mapping -> needs-onboarding, nothing further
   6. propose a defect        approval request; no ticket yet
   7. save checkpoint
person approves -> next pass creates the ticket once -> handoff queue
person approves the start (or policy allows it) -> auto-developer claims the task,
   re-reads the ticket and runs the normal ticket-to-PR workflow
after an approved deployment -> monitor verify-resolution -> resolved only on evidence
```

## Dependencies

Runtime: `yaml`, `ajv`. Optional: `playwright-core` (drives the installed Edge; downloads no browser) and `ibm_db` (installed separately when DB2 access is wanted). Tests use Node's built-in runner. This keeps installation workable behind a corporate registry mirror.
