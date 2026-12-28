# Copilot CLI Enterprise Auto Developer Framework

A Windows-first, locally executed, MCP-free automation framework for [GitHub Copilot CLI](https://docs.github.com/en/copilot/concepts/agents/about-copilot-cli). It gives Copilot two governed workflows:

- **Ticket to pull request.** An `auto-developer` agent takes a Digital.ai Agility story through project context, the right Bitbucket repositories and release branch, a written plan that is independently evaluated before any code, a minimal Java/Spring Boot or UI change, tests, independent review, and an approved pull request.
- **Monitoring to defect.** A scheduled worker reads scoped Splunk and Dynatrace telemetry, correlates and deduplicates it into incidents, and proposes Agility defects; an `incident-investigator` agent does the root-cause analysis; approved defects are handed to the auto-developer through a durable queue.

Copilot supplies the reasoning. The framework supplies the rules, and enforces them in code rather than in prompts: one project per session, approvals bound to the exact content, a plan evaluated before code is written, test and review results bound to the exact code, nothing merged or deployed.

> **Status: built and tested against local mocks; not yet verified against live corporate systems or in a signed-in Copilot session.**
> The Agility, Bitbucket, Splunk, Dynatrace and DB2 adapters follow the vendors' documented APIs and pass against a local mock server. None has been run against a real instance. The agents and skills are validated against GitHub's documented file formats; Copilot CLI 1.0.114 listed the skills that existed at the time, but no agent has yet run a story, an onboarding, a plan evaluation or a learning check in a real session. [docs/unsupported.md](docs/unsupported.md) lists exactly what is and is not verified and the first command to run for each. Treat every integration as unverified until a real, authorized call succeeds in your environment.

## What is in it

**Seven agents.** You talk to the first; it calls the reviewers. If you do not know which one a request needs, start `front-door`.

| Agent | What it does |
|---|---|
| `auto-developer` | Takes a story to a pull request |
| `plan-reviewer` | Evaluates the plan before any code, with findings ranked P0 (blocking) to P4 (optional). Cannot edit |
| `code-reviewer` | Reviews the finished change and records the verdict that gates the pull request. Cannot edit |
| `test-validator` | Runs and interprets test stages |
| `incident-investigator` | Investigates what monitoring found and prepares defects. Never changes code |
| `project-onboarder` | Builds a new project from repository clones, older skills and documents you point it at; you approve the result |
| `front-door` | Sorts a request that arrives with no agent chosen and hands it to the one agent that does that work. Does none of the work itself |

**Twenty-five skills**, one per capability: Agility, Bitbucket, DB2, Java/Spring, testing, plan review, code review, browser automation, end-to-end scenarios, Splunk, Dynatrace, incident correlation, root-cause analysis, handoff, authentication, project context, onboarding and learning. They are generic; everything specific to your team lives in the project folder.

**One command line, `autodev`**, which does the work and enforces the rules. Agents can act only through it.

### How a story goes

```
read the story -> prepare repositories -> write the plan -> plan-reviewer evaluates it (P0 to P4),
   again after each revision, and once more after a sign-off
   -> you confirm the plan -> implement -> tests and end-to-end scenarios -> automated review
   -> code-reviewer -> commit -> you approve the pull request -> learning check -> report
```

The agent does not keep this order in its head. Before each step it runs `autodev next`, which works out the one next step from what is recorded, and `autodev context`, which returns one trimmed bundle of what that step needs. This is what lets a smaller model follow the workflow reliably ([docs/smaller-models.md](docs/smaller-models.md)).

### Beyond the two workflows

- **Plan evaluation before code** ([docs/plan-review.md](docs/plan-review.md)). The plan is checked against the ticket and the real code in nine areas, including missing edge cases and who else uses what changes. The evaluation is repeated after every revision, and once more after a sign-off, because a second reading finds what the first missed. Nothing is committed until the same plan has been signed off twice in a row (`planning.readyPasses`).
- **Baseline end-to-end scenarios from a recording** ([docs/e2e-scenarios.md](docs/e2e-scenarios.md)). Run one journey in your browser and export a HAR; the framework keeps a sanitized outline, the agent works out the screens and selectors from the code, and you approve the scenario. Later stories re-run the scenarios they touch.
- **Onboarding from what you already have** ([docs/onboarding.md](docs/onboarding.md)). Point the onboarding agent at existing clones, an older skill or a runbook; it shows each fact with its source and proposes the project for your approval.
- **Learning on every story** ([docs/setup.md](docs/setup.md#step-13-let-it-learn)). Each story ends with a search of the recorded history for mistakes worth turning into a rule. Rules are saved without review by default and marked as such; a project can require your approval for each one.
- **Seeing how much runs without you** ([docs/autonomy.md](docs/autonomy.md)). A report shows where stories stopped and how long they waited. A finished ticket can be worked again from the code as it was before, and compared with what your team shipped.

## Try it in five minutes, with no corporate access

Requires Node.js 22.12 or later and git.

```powershell
git clone https://github.com/balapininti/Copilot-CLI-Auto-Developer.git automation
cd automation
npm ci
npm run check                        # lint, type-check, unit tests
node scripts\autodev.mjs demo e2e    # both workflows, end to end, against local mocks
```

`demo e2e` builds a throwaway workspace, a local git remote and a mock Agility/Bitbucket/Splunk/Dynatrace, then runs the real adapters, gates, approval store, monitoring worker and handoff queue through both workflows and reports each acceptance check by name.

## Set up on a Windows workstation

The short version is below; [docs/setup.md](docs/setup.md) is the full walkthrough and [docs/diagrams.md](docs/diagrams.md) shows how the pieces fit.

```powershell
# 1. Put this repository at <workspace>\automation, e.g. C:\DevWorkspace\automation
.\scripts\Bootstrap.ps1              # checks prerequisites, installs dependencies, creates projects\ and state\

# 2. Onboard a project (asks only for company-specific facts; skipped answers are reported, never guessed)
node scripts\autodev.mjs onboard-project
#    or let Copilot build it from what you already have (repository clones, an older skill, team documents);
#    it proposes, you approve:  .\scripts\Start-AutoDev.ps1 -Agent project-onboarder

# 3. Store secrets in Windows Credential Manager (typed at a hidden prompt, never on the command line)
.\scripts\Set-AutoDevCredential.ps1 -Name AGILITY_TOKEN

# 4. Check what is still missing, and that access works
node scripts\autodev.mjs project validate --project <id>
node scripts\autodev.mjs auth status      --project <id>
node scripts\autodev.mjs agility verify   --project <id>

# 5. Start Copilot CLI with the agents and skills discoverable, bound to one project
.\scripts\Start-AutoDev.ps1 -Project <id>                 # add -Model <name> to choose the model
```

Then, in the session: *"Implement story S-01234 from board 501."*

The agent reads the story, works out acceptance criteria for you to approve if it has none, asks what is unclear, writes a plan, has it evaluated, and shows you the plan and any remaining findings to confirm before it writes code.

When it reaches something that needs your approval (a pull request, a ticket, a scenario, a learning), Copilot shows you the content and asks. Nothing is approved by an answer in the chat. You can also decide in a separate terminal, which is the only way for a new project or a new skill:

```powershell
node scripts\autodev.mjs approvals review apr-1a2b3c4d5e6f --project <id>
```

To see where a story stands and what is waiting for you, at any time:

```powershell
node scripts\autodev.mjs next --story S-01234 --project <id>
```

Prerequisites: Windows 10/11, PowerShell 6 or later (a Copilot CLI requirement), Node.js 22.12+, git, GitHub Copilot CLI (`npm install -g @github/copilot` or `winget install GitHub.Copilot`), and Microsoft Edge. `playwright-core` drives the installed Edge and downloads no browser. `autodev doctor` checks all of this.

## Updating and customising

```powershell
cd C:\DevWorkspace\automation
git pull
npm ci
node scripts\autodev.mjs discovery verify
```

Start a new Copilot session afterwards. An update never touches `projects\` or `state\`, which live outside this folder.

Skills and agents are plain Markdown under `.github\skills\` and `.github\agents\`, so you can edit them; the hook stops the agents from doing so, not you. Most team-specific changes do not belong there, though:

| You want to change | Change this |
|---|---|
| How your team codes, branches, tests or reviews | `projects\<id>\guidelines\*.md` |
| URLs, repositories, schemas, test commands, policies | `projects\<id>\project.yaml` and the environment variables |
| A rule the agent should have picked up | Approve a learning it proposes |
| How an agent uses a capability, for every project | The skill or agent file |
| What a command does or enforces | The code under `src\`, with tests |

**Downloaded a new version, and have your own changes in the copy you use?** Start Copilot in the new download and say *"Upgrade my installed copy at C:\DevWorkspace\automation with this version. Use the upgrade skill."* It replaces what you did not change, merges what you did, and applies nothing while there is a conflict. See [docs/upgrading.md](docs/upgrading.md).

Commit your own edits so `git pull` can merge with them, or work from a fork. [docs/setup.md](docs/setup.md#updating-and-customising) has the details.

## Workspace layout

```
C:\DevWorkspace\
  automation\                       this repository
    .github\agents\                 auto-developer, incident-investigator, project-onboarder, plan-reviewer, code-reviewer, test-validator, front-door
    .github\skills\<name>\SKILL.md  24 shared skills
    .github\hooks\autodev.json      preToolUse hook
    scripts\                        autodev.mjs, Bootstrap.ps1, Start-AutoDev.ps1, …
    src\core\  src\adapters\  src\monitoring\  src\workflow\  src\cli\
    schemas\project.schema.json
    tests\  docs\  examples\
  projects\<project-id>\
    project.yaml                    mappings and policies; names of secrets, never values
    guidelines\*.md                 your team's standards
    knowledge\<area>\approved.md    learnings, saved unreviewed by default, or after your approval
    scenarios\<name>.json           baseline end-to-end journeys, written only after approval
    repos\<repo-name>\              clones the agent works in
  state\                            approvals, audit log, plans and run state, incidents, queue (written only by autodev)
```

Copilot CLI discovers agents and skills from `.github\agents` and `.github\skills` of the folder it is started in, or from `~\.copilot`. Being under `C:\DevWorkspace` is not enough, so either start it with `Start-AutoDev.ps1` or run `autodev discovery install`. `autodev discovery verify` checks the result.

## What is enforced, not just requested

| Guarantee | How |
|---|---|
| One explicitly selected project per session; no cross-project data | Session binding checked by every command; state stored per project |
| Repositories cloned only from approved URLs; dirty clones preserved | Host allowlist; no reset, clean or force exists in the code |
| The story's release branch is the base; a missing one is a blocker | Verified on the remote; no fallback to the default branch |
| No commit or PR until the story's plan has been independently evaluated as ready | The verdict is bound to the hash of the plan; a P0 or P1 finding cannot be signed off; the author cannot record its own evaluation (`policies.planReview`) |
| A review sign-off covers every area | A ready plan verdict and a passing code review each need a checklist (nine and ten areas) stating what was looked at; a missing or unchecked area is refused |
| A PR only after tests, automated review and independent review pass for the exact code | Gate results are bound to a git tree id |
| No PR, ticket, comment, schema change or start of defect work without the configured approval | Approvals bound to a SHA-256 of the exact payload, single-use, decided at a real terminal |
| A baseline end-to-end scenario cannot be changed without approval | Only `scenario apply` writes one; an edited scenario fails its integrity check and is not run as a baseline; an update names every expectation it removes |
| An agent cannot create a project or set its own policies | `onboard propose` stages every file for approval; `onboard apply` writes exactly what was approved; answers cannot set a policy, and the hook blocks edits to `project.yaml` |
| The workflow order does not depend on the model remembering it | `autodev next` computes the one next step from recorded state; a gate invalidated by an edit becomes the next step again |
| Every story is checked for something to learn | `autodev next` does not reach the final report until `learn suggest` has run for the story; it raises recorded evidence (plan findings, repeated gate failures, the same finding across stories) for a rule to be proposed |
| Learnings are saved only through one checked path; a project can require approval of the exact text | One write path; files changed any other way fail an integrity check and are never loaded. With `learning.persistence: auto-save` (the default), rules are marked as unreviewed, capped at 5 a day, and removable by a person (`learn remove`). With `explicit-approval-only`, nothing is written until a person approves. No agent can change that setting |
| Learnings stay true and few | Every piece of work, not only a story, ends with a learning check. Sessions say which saved rules helped and which were wrong (`learn feedback`); a rule that separate pieces of work find wrong is retired and not saved again. Rules that say the same thing are merged (`learn merge`), and a full file takes no more |
| Skill and agent learnings reach other machines | After one is saved it is pushed to its own branch (`autodev/learnings`), never to a protected branch, in a commit that holds learnings only; a person merges it. Other machines' rules and removals are taken in, and only from files that match their integrity record |
| DB2 is read-only and scoped | SQL guard, row and time limits, column redaction; no write path |
| Telemetry queries are scoped and bounded | Explicit indexes and entity selectors, capped windows and results |
| Token first, then the signed-in Edge session; never a bypass | No cookie export, no password filling, no MFA automation, no disabled TLS |
| Secrets stay in the OS credential store or injected environment | Refused in manifests, masked in logs, results and tickets, blocked in commits |
| Never merges, deploys or touches production | Not implemented; the manifest schema cannot enable it |
| Everything is auditable | Hash-chained audit log per project (`autodev audit verify`) |

These are strong guard rails on a machine where the agent runs as you. They are not a substitute for least-privilege tokens, a read-only DB2 account and Bitbucket branch protection. [docs/security.md](docs/security.md) has the threat model and the honest limits.

## The command line

Agents and skills act only through `autodev`. Every command prints one JSON envelope (`ok` + `data`, or `ok: false` + `error.code`), takes `--dry-run`, and exits with a code that says whether it succeeded (0), needs a person (3), was refused by policy (4) or hit an upstream problem (5).

```powershell
node scripts\autodev.mjs help
```

| Group | Commands |
|---|---|
| Setup | `doctor`, `discovery verify/install/uninstall`, `onboard-project`, `onboard scan/propose/apply`, `demo e2e`, `mock serve` |
| Project | `project list/show/validate/resolve/repos/schemas/guidelines`, `session status/select`, `service hosts` |
| Access | `auth status/login`, `agility verify/boards/story/comment/status` |
| Code | `repo status/refresh/prepare/diff/commit`, `legacy status/list/inbox/import/related/fetch`, `deployed environments/version/checkout`, `docs inbox/prepare/publish/published/list`, `launch status/secrets/propose/start/logs/stop`, `skill list/propose/remove`, `java detect`, `db2 tables/describe/query`, `browser run` |
| Guidance | `next` (the one next step), `context` (one trimmed bundle per task), `plan check` (looked-up facts about a plan), `code refs` (who uses an identifier) |
| Quality | `plan submit/show/review`, `test run`, `review run/record`, `run show`, `pr create` |
| Autonomy | `autonomy report`, `replay start/compare/verdict/report/remove` |
| End-to-end scenarios | `scenario import/run/propose/apply/list/show/affected` |
| Monitoring | `splunk search`, `dynatrace problems/metrics`, `monitor run/status/verify-resolution`, `incident list/show/classify/link-pr/close`, `handoff list/authorize/next/complete` |
| Governance | `approvals list/show/review`, `learn suggest/reflect/propose/apply/list/review/feedback/merge/publish/verify/remove`, `route`, `audit show/verify` |

## Documentation

| Document | Contents |
|---|---|
| [docs/setup.md](docs/setup.md) | Start here. Thirteen steps from an empty workstation to a first story: onboarding, URLs and tokens, `project.yaml`, your team's process, verifying each integration, a first-story walkthrough, scenarios, monitoring, learning, a command quick reference, and how to update and customise |
| [docs/diagrams.md](docs/diagrams.md) | Sixteen diagrams: layers, configuration, ticket to PR, the next-step loop, plan evaluation, gates, approvals, authentication, monitoring, handoff, learning, scenarios, onboarding |
| [docs/architecture.md](docs/architecture.md) | Layers, agents and skills, discovery, the principles the code is built on, both workflows |
| [docs/security.md](docs/security.md) | What is enforced and where, approvals, the hook, the opt-in exceptions, threat model and limits |
| [docs/unsupported.md](docs/unsupported.md) | Verification status of every integration; features deliberately not supported |
| [docs/onboarding.md](docs/onboarding.md) | Onboarding by answering questions or by letting Copilot read what you already have; the manifest; what to do afterwards |
| [docs/smaller-models.md](docs/smaller-models.md) | What the framework does so that a smaller model still gets the workflow right (`next`, `context`, `plan check`, `code refs`, checklists), and how to choose the model |
| [docs/plan-review.md](docs/plan-review.md) | The plan every change starts from, the evaluation prompt, the P0 to P4 scale and how the gate is enforced |
| [docs/e2e-scenarios.md](docs/e2e-scenarios.md) | Building baseline end-to-end scenarios from a recorded HAR, running them, and keeping them current as the code changes |
| [docs/monitoring.md](docs/monitoring.md) | The monitoring worker, scheduling, incident lifecycle, handoff |
| [docs/corporate-network.md](docs/corporate-network.md) | VPN, proxies, certificate authorities, SSO, allowlists, troubleshooting |
| [docs/secrets.md](docs/secrets.md) | Where secrets live, how to store and rotate them, least-privilege guidance |
| [docs/db2.md](docs/db2.md) | Driver installation, connection profiles, what the SQL guard allows |
| [docs/upgrading.md](docs/upgrading.md) | Bringing a copy with your own changes up to a new download |
| [docs/sessions.md](docs/sessions.md) | When to start a new session, fewer permission prompts, several stories at once |
| [docs/autonomy.md](docs/autonomy.md) | Where stories stop for a person, what was done about it, and replaying finished tickets to see whether the result can be trusted |
| [docs/rollback.md](docs/rollback.md) | How to undo anything the framework did |
| [docs/roadmap.md](docs/roadmap.md) | The six phases, what is built, and the exit check that verifies each |
| [docs/acceptance.md](docs/acceptance.md) | Each acceptance criterion and where it is demonstrated |

## Development

```powershell
npm run lint
npm run typecheck      # JSDoc types checked by the TypeScript compiler; there is no build step
npm test               # Node's built-in test runner
npm run check          # all three
```

Plain ESM JavaScript, no transpilation, two runtime dependencies (`yaml`, `ajv`) plus optional `playwright-core`. CI runs on Windows and Linux with Node 22 and 24, parses every PowerShell script under Windows PowerShell 5.1 and PowerShell 7, and runs the end-to-end demo.

## License

MIT. See [LICENSE](LICENSE).
