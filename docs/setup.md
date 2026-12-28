# Setup guide

From an empty Windows workstation to a first story, in order. Allow about an hour, most of it collecting facts and tokens from other teams.

| Step | What you do | Needed for |
|---|---|---|
| 1 to 2 | Install the prerequisites and the framework; run the demo | Everything |
| 3 | Onboard your project, by answering questions or by letting Copilot read what you already have | Everything |
| 4 to 5 | Set the URLs and store the tokens | Reaching your systems |
| 6 to 7 | Complete `project.yaml` and write down your team's process | Good plans, tests and reviews |
| 8 | Verify each integration with one read-only call | Trusting the setup |
| 9 to 10 | Start a session and take a first story to a pull request | Development |
| 11 | Record baseline end-to-end scenarios | Optional |
| 12 | Turn on monitoring | Optional |
| 13 | Review the rules it saves after each story, or require your approval for each one | Ongoing; learning is always on |

> Nothing here has been run against a real corporate system yet. Each "verify" step below is the first real test of that integration in your environment; [unsupported.md](unsupported.md) records what is and is not proven. If a step fails, that is a finding to report, not something to work around.

## What is in the box

Seven agents, started with `Start-AutoDev.ps1 -Agent <name>`. You normally talk to the first one; it calls the reviewers itself.

| Agent | What it does | Start it |
|---|---|---|
| `auto-developer` | Takes a story to a pull request: reads the ticket, plans, implements, tests, opens the PR | `-Project <id>` (the default agent) |
| `plan-reviewer` | Evaluates the plan before any code, with findings ranked P0 to P4. Cannot edit | Called by `auto-developer`, or on its own with `-Agent plan-reviewer` |
| `code-reviewer` | Reviews the finished change and records the verdict that gates the PR. Cannot edit | Called by `auto-developer` |
| `test-validator` | Runs and interprets test stages | Called when needed |
| `incident-investigator` | Investigates what monitoring found and prepares defects. Never changes code | `-Project <id> -Agent incident-investigator` |
| `project-onboarder` | Builds a new project from clones, old skills and documents you point it at | `-Agent project-onboarder`, with no `-Project` |
| `front-door` | Sorts a request that arrives with no agent chosen (a ticket, a problem, tests, a review, onboarding or a question) and hands it to the one agent for it | `-Agent front-door`, or as the agent another program starts |

Twenty-three skills hold the how: one per capability (Agility, Bitbucket, DB2, testing, plan review, code review, end-to-end scenarios, onboarding, Splunk, Dynatrace and so on). Agents load them as they need them.

One command line, `autodev`, does the actual work and enforces the rules. Agents can only act through it.

## How configuration works

**You never edit a skill.** The 25 skills and 7 agents are generic and identical for every team. A skill learns your URLs, boards, repositories, schemas and process from six places that you set up per project:

| What the skills need to know | Where you put it | How |
|---|---|---|
| **URLs** of Agility, Bitbucket, Splunk, Dynatrace and each repository | Windows environment variables | [Step 4](#step-4-set-the-urls) |
| **Tokens** and the DB2 connection string | Windows Credential Manager | [Step 5](#step-5-store-the-tokens) |
| **Mappings and policies**: which board, repositories, schemas and services belong to the project; what needs approval | `projects\<id>\project.yaml` | [Steps 3](#step-3-onboard-your-project) and [6](#step-6-complete-projectyaml) |
| **Process and standards**: how your team designs, codes, branches and tests | `projects\<id>\guidelines\*.md` | [Step 7](#step-7-write-down-your-process) |
| **Lessons learned** while working | `projects\<id>\knowledge\<area>\approved.md` | Proposed by the agent at the end of every story; written after you approve each one; [Step 13](#step-13-let-it-learn) |
| **Baseline end-to-end journeys** | `projects\<id>\scenarios\<name>.json` | Written by the framework after you approve each one; [Step 11](#step-11-record-baseline-end-to-end-scenarios-optional) |

`project.yaml` holds only the *names* of the variables and credential entries, never a URL with credentials and never a token. That is what lets the project folder be shared with your team.

```mermaid
flowchart LR
    y["project.yaml<br/>agility.baseUrlEnv: AGILITY_BASE_URL<br/>agility.tokenSecret: AGILITY_TOKEN"]
    e["Environment variable<br/>AGILITY_BASE_URL = https://agility.corp.example/Instance"]
    c["Credential Manager<br/>autodev/AGILITY_TOKEN = (hidden)"]
    s["Any skill:<br/>autodev agility story S-01234"]
    r["Authenticated request to<br/>agility.corp.example only"]
    s --> y
    y -- "name of the variable" --> e
    y -- "name of the secret" --> c
    e --> r
    c --> r
```

More diagrams, including both workflows end to end, are in [diagrams.md](diagrams.md).

## Before you start: what to collect

Collect these first. Onboarding accepts partial answers and reports what is missing, but each gap blocks the feature that needs it.

| You need | Example | Who usually has it | Needed for |
|---|---|---|---|
| Agility base URL | `https://agility.corp.example/Instance` | Your browser's address bar | Reading stories |
| Agility team room (board) id and team name | `501`, `Orders Team` | The team room URL | Mapping a story to the project |
| Agility attribute names for acceptance criteria and release branch | `Custom_AcceptanceCriteria` | Agility administrator | Reading those fields. If the release branch is written in the description instead, a regex |
| Agility scope for new defects | `Scope:1234` | Agility administrator | Monitoring only |
| Agility access token | | Your Agility profile, "Applications" | Token access. Without one, Edge sign-in is used |
| Bitbucket flavour, base URL, project key | `server`, `https://bitbucket.corp.example`, `ORD` | A repository URL | Pull requests |
| Clone URL of each repository | `https://bitbucket.corp.example/scm/ord/service-api.git` | Bitbucket "Clone" button | Cloning |
| Bitbucket HTTP access token | | Bitbucket, "Manage account", "HTTP access tokens" | Opening pull requests |
| Build and test commands per repository | `mvnw.cmd -B test` | The team | The tests gate |
| DB2 read-only connection details and owned schemas | `APP`, `COMMON` | DBA | Schema lookups. Optional |
| Splunk base URL (management port), indexes, token | `https://splunk.corp.example:8089`, `app_nonprod` | Splunk administrator | Monitoring. Optional |
| Dynatrace environment URL, entity selectors, token | `https://abc12345.live.dynatrace.com` | Dynatrace administrator | Monitoring. Optional |
| Service to repository mapping | `orders-service` is built from `service-api` | The team | Routing incidents |
| Proxy and corporate CA details | | Network team | Only if calls fail; [corporate-network.md](corporate-network.md) |

Ask for least-privilege tokens: [secrets.md](secrets.md#least-privilege-per-token) says exactly which permissions each one needs.

## Step 1: Install the prerequisites

| Requirement | Check |
|---|---|
| Windows 10 or 11 | |
| PowerShell 7 (`pwsh`). Copilot CLI needs PowerShell 6 or later | `pwsh --version` |
| Node.js 22.12 or later | `node --version` |
| git, already able to clone from your Bitbucket | `git ls-remote <a repo URL>` |
| GitHub Copilot CLI, signed in | `npm install -g @github/copilot` or `winget install GitHub.Copilot`, then `copilot` and `/login` |
| Microsoft Edge | Installed on Windows by default |

`git` uses your existing git credentials (Git Credential Manager or SSH). The framework does not configure them.

## Step 2: Get the framework and bootstrap

The repository must sit at `<workspace>\automation`. The workspace root is its parent folder.

```powershell
mkdir C:\DevWorkspace
cd C:\DevWorkspace
git clone https://github.com/balapininti/Copilot-CLI-Auto-Developer.git automation
cd automation
.\scripts\Bootstrap.ps1
```

`Bootstrap.ps1` prints a PASS / WARN / FAIL table, creates `C:\DevWorkspace\projects` and `C:\DevWorkspace\state`, runs `npm ci`, then runs `autodev doctor` and `autodev discovery verify`. It installs nothing else and changes no machine setting. `-CheckOnly` validates without changing anything.

If scripts are blocked, run it for this one process: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\Bootstrap.ps1`.

Behind a registry mirror or proxy, see [corporate-network.md](corporate-network.md#installing-packages-behind-a-registry-mirror) before `npm ci`.

Prove the install works, with no corporate access:

```powershell
node scripts\autodev.mjs demo e2e
```

Every check should be reported as passed. This runs both workflows against local mocks in a temporary folder.

In the rest of this guide `autodev` means `node scripts\autodev.mjs` (or `.\scripts\autodev.ps1`), run from `C:\DevWorkspace\automation`.

## Step 3: Onboard your project

There are two ways. Both produce the same folder, and neither contacts an external system.

| | Answer the questions yourself | Let Copilot read what you already have |
|---|---|---|
| Best when | You know the facts, or are starting from nothing | The repositories are already cloned, or you have an older skill, prompt file or runbook that describes the project |
| You do | Type answers, or write an answers file | Point it at files and folders, correct its findings, approve the result |
| Command | `autodev onboard-project` | `Start-AutoDev.ps1 -Agent project-onboarder` |

### Answer the questions yourself

```powershell
node scripts\autodev.mjs onboard-project
```

It asks for the facts in the table above. Press Enter to skip one. It contacts nothing and guesses nothing; a skipped answer is written as `null` and listed under `missing`.

To make the answers reviewable and repeatable, put them in a file instead ([onboarding.md](onboarding.md) lists every key):

```powershell
node scripts\autodev.mjs onboard-project --answers .\orders.answers.json --dry-run
node scripts\autodev.mjs onboard-project --answers .\orders.answers.json
```

Result:

```
C:\DevWorkspace\projects\orders\
  project.yaml
  guidelines\architecture.md  coding-standards.md  development-workflow.md  testing-standards.md
  knowledge\README.md
  repos\
```

Where it asks for a URL it wants the **name of an environment variable** (`AGILITY_BASE_URL`), not the URL. An answer that looks like a secret is refused.

### Let Copilot build it from what you already have

Copilot reads the files and folders you name and fills in most of the answers:

```powershell
.\scripts\Start-AutoDev.ps1 -Agent project-onboarder
```

Then: *"Onboard the orders project. The repositories are under C:\src\orders and my old skill is at C:\Users\me\.copilot\skills\orders."*

What happens:

1. It scans what you named: for each git clone, the remote URL, build tool, versions and test commands; from documents, the hosts they mention.
2. It shows you each fact with the file it came from, and a list of what it could not find. Correct it and answer what you can.
3. It proposes the whole project, including drafts of the guideline files. You review every file in your own terminal before anything is created:

   ```powershell
   node scripts\autodev.mjs approvals review apr-… --project orders
   ```
4. It creates the project exactly as approved, and gives you the commands for Step 4 with the URLs it found.

It reads only what you name, treats an old skill as information rather than instructions, never copies a token or password, and cannot set an approval policy. When you review, read the test commands, the allowed hosts and the drafted guideline text closely: those are what later sessions will run and follow. Details: [onboarding.md](onboarding.md#let-copilot-build-it-from-what-you-already-have).

To see what a scan would find before involving the agent: `node scripts\autodev.mjs onboard scan --path C:\src\orders`.

## Step 4: Set the URLs

Set each variable that `project.yaml` names, at user level so that new terminals and the scheduled monitoring task see them:

```powershell
[Environment]::SetEnvironmentVariable('AGILITY_BASE_URL',     'https://agility.corp.example/Instance', 'User')
[Environment]::SetEnvironmentVariable('BITBUCKET_BASE_URL',   'https://bitbucket.corp.example', 'User')
[Environment]::SetEnvironmentVariable('SERVICE_API_REPO_URL', 'https://bitbucket.corp.example/scm/ord/service-api.git', 'User')
[Environment]::SetEnvironmentVariable('WEB_UI_REPO_URL',      'https://bitbucket.corp.example/scm/ord/web-ui.git', 'User')
# only if you use monitoring:
[Environment]::SetEnvironmentVariable('SPLUNK_BASE_URL',      'https://splunk.corp.example:8089', 'User')
[Environment]::SetEnvironmentVariable('DYNATRACE_BASE_URL',   'https://abc12345.live.dynatrace.com', 'User')
```

Open a new terminal afterwards. Rules:

- `https://` only. No user name or password in a URL.
- The variable names are yours to choose; they only have to match `project.yaml`. Two projects on one machine use different names (`ORDERS_AGILITY_BASE_URL`, `BILLING_AGILITY_BASE_URL`).
- Each service is reachable only at the host of its base URL. Repositories can be cloned only from hosts in `bitbucket.allowedHosts`.

See what the project may reach:

```powershell
node scripts\autodev.mjs service hosts --project orders
```

## Step 5: Store the tokens

Run these yourself in a normal PowerShell window. Each prompts with hidden input; the value never appears on a command line, in a file or in the agent's context.

```powershell
.\scripts\Set-AutoDevCredential.ps1 -Name AGILITY_TOKEN
.\scripts\Set-AutoDevCredential.ps1 -Name BITBUCKET_TOKEN
.\scripts\Set-AutoDevCredential.ps1 -Name SPLUNK_TOKEN               # monitoring only
.\scripts\Set-AutoDevCredential.ps1 -Name DYNATRACE_TOKEN            # monitoring only
.\scripts\Set-AutoDevCredential.ps1 -Name DB2_CONN_DB2_DEV_READONLY  # DB2 only; see db2.md
.\scripts\Set-AutoDevCredential.ps1 -List                            # names and dates, never values
```

| Service | Default secret name | Without it |
|---|---|---|
| Agility | `AGILITY_TOKEN` | Falls back to your signed-in Edge session (you complete SSO and MFA yourself) unless `agility.browserFallback: false` |
| Bitbucket REST | `BITBUCKET_TOKEN` | Pull requests cannot be opened by API: the branch is pushed and a pre-filled "create pull request" link is returned |
| Splunk | `SPLUNK_TOKEN` | `AUTH_REQUIRED`. No browser fallback |
| Dynatrace | `DYNATRACE_TOKEN` | `AUTH_REQUIRED`. No browser fallback |
| DB2 | `DB2_CONN_<PROFILE>` | `AUTH_REQUIRED`. No browser fallback |

`Set-AutoDevCredential.ps1` has been parsed and linted in CI but never executed; confirm with `-List` that the entry exists. The read path is verified. Storage, rotation and revocation are in [secrets.md](secrets.md).

To use Agility with no token:

```powershell
node scripts\autodev.mjs auth login --service agility --project orders
```

## Step 6: Complete project.yaml

Open `C:\DevWorkspace\projects\orders\project.yaml`. The commented reference is [examples/projects/sample-project/project.yaml](../examples/projects/sample-project/project.yaml); the schema is `schemas/project.schema.json`.

| Section | What to fill in | Which skills depend on it |
|---|---|---|
| `agility` | `boardId` or `boardIds`, `teamNames`, `fields.acceptanceCriteria`, `fields.releaseBranch` or `releaseBranchPattern`, `defectScope` | agility, project-context, workflow-handoff |
| `bitbucket` | `flavor` (`server` or `cloud`), `projectKey`, `allowedHosts` | bitbucket |
| `repositories[]` | `name`, `urlEnv`, `type` (`java-spring` or `ui`), `schemas`, `tests`, `branchPolicy` | bitbucket, java-spring, testing, code-review |
| `services[]` | Runtime service name and aliases, the repository it is built from, its schemas | incident-correlation, root-cause-analysis, workflow-handoff |
| `database` | `connectionProfile`, `schemas`, `maxRows`, `redactColumns` | db2 |
| `observability` | Names of the Splunk and Dynatrace URL variables and token secrets | splunk, dynatrace |
| `browser` | `allowedHosts`: your identity provider's hosts for SSO, and the application under test | browser-playwright, authentication, e2e-scenarios |
| `tests` | `required` stages and `timeoutMinutes` | testing |
| `branching` | `featurePattern`, `protected` | bitbucket |
| `policies` | What needs approval, and `planReview` (below). Leave the defaults until you trust the setup | every skill that writes; plan-review |
| `learning` | `persistence`: `auto-save` (default, rules are saved without review) or `explicit-approval-only` (you approve each rule); [Step 13](#requiring-your-approval) | learning-management |
| `monitoring` | Off by default; [Step 12](#step-12-turn-on-monitoring-optional) | splunk, dynatrace, incident-correlation |

Things that are easy to get wrong:

- **Release branch.** The framework will not guess a base branch. Either name the Agility attribute that holds it (`agility.fields.releaseBranch`) or give a regex with one capture group that finds it in the description (`releaseBranchPattern: "Release branch:\\s*(\\S+)"`). A story with neither is a blocker and the agent asks you.
- **End-to-end tests** are configured the same way; see [End-to-end testing of your application](#end-to-end-testing-of-your-application).
- **Test commands are argument arrays**, run without a shell: `unit: [["mvnw.cmd", "-B", "test"]]`. Every stage in `tests.required` needs a command, or must be detectable for Maven or Gradle, otherwise the tests gate cannot pass.
- **A board maps to one project.** Two projects listing the same board make `project resolve` fail with `PROJECT_AMBIGUOUS`.
- **`services[]` drives monitoring.** An incident for a service that is not listed stops at `needs-onboarding`.
- **The plan gate is on by default.** `policies.planReview: required` means nothing is committed and no pull request is opened until the story's plan has been independently evaluated as ready. `advisory` keeps the evaluation but removes the hard stop. See [plan-review.md](plan-review.md).
- **The application under test must be listed.** End-to-end scenarios and browser checks may only click and type on hosts in `browser.allowedHosts`.
- **Three settings are yours alone.** `policies`, `learning.persistence` and `monitoring.enabled` decide how much the agents may do without you. No agent can change them. Onboarding writes the restrictive value for `policies` and `monitoring.enabled`, and `auto-save` for `learning.persistence`.
- **Policies cannot be loosened past the schema.** `productionChanges` can only be `prohibited`, and there is no setting that lets the framework merge or deploy. Keep `dbWrites: prohibited`: the DB2 adapter has no write path whatever the policy says.

## Step 7: Write down your process

The four files in `projects\orders\guidelines\` are how the agents learn your team's way of working. The agent loads the relevant ones before each kind of task:

| Task | Guidelines loaded | Approved learnings loaded with them |
|---|---|---|
| Planning a story, and evaluating the plan | architecture, development-workflow | plan-review, project-context, agility, bitbucket, db2, testing, code-review, workflow-handoff, authentication |
| Implementing | architecture, coding-standards, development-workflow, testing-standards | java-spring, bitbucket, db2, testing, plan-review |
| Testing | testing-standards, development-workflow | testing, browser-playwright, e2e-scenarios |
| Reviewing | coding-standards, architecture, testing-standards | code-review, java-spring, testing, db2 |
| Database work | architecture, coding-standards | db2 |
| Investigating an incident | architecture | splunk, dynatrace, incident-correlation, root-cause-analysis, db2, workflow-handoff, authentication |

Guidelines are what you write. Approved learnings are the rules the project has picked up along the way ([Step 13](#step-13-let-it-learn)); they start empty and are delivered with the guidelines once you have approved some.

What belongs in each:

- **architecture.md**: modules and their responsibilities, layering rules, which service owns which table, integration points, what must not be touched.
- **coding-standards.md**: naming, error handling, logging, null handling, dependency rules, things reviewers always reject.
- **development-workflow.md**: branch naming, commit message format, pull request title and description template, required reviewers, the definition of done.
- **testing-standards.md**: what needs a unit test, the test naming convention, fixtures and test data, coverage expectations, how UI tests run.

Write them as short, specific rules ("Controllers never call repositories directly"), not essays. An empty section is reported to the agent as a gap and it asks; it is not filled with generic advice. Do not put secrets or customer data in them.

Check what an agent would receive:

```powershell
node scripts\autodev.mjs project guidelines --task implement --project orders
```

If the project was onboarded by the `project-onboarder` agent, these files may already contain drafted rules, each naming the file it came from. Read them and delete what you do not recognise: later agents follow them as your team's rules.

Sections you leave empty cost nothing. The agents receive the guidelines with empty sections and template text removed.

## Step 8: Validate, then verify each integration

```powershell
node scripts\autodev.mjs project validate --project orders   # what is still missing, and what each item is needed for
node scripts\autodev.mjs auth status      --project orders   # per service: token found? fallback? never prints a secret
```

Then one read-only call per integration, in this order. Stop at the first failure and fix it before continuing.

| # | Command | Proves |
|---|---|---|
| 1 | `autodev doctor` | Node, git, Copilot CLI, Edge, proxy and TLS settings |
| 2 | `autodev agility verify --project orders` | Agility is reachable and the account is recognised |
| 3 | `autodev agility story S-01234 --project orders` | Your field names are right. Check `acceptanceCriteria`, `releaseBranch` and `gaps` |
| 4 | `autodev repo prepare --story S-01234 --repo service-api --project orders --dry-run` | The repository URL is approved and the release branch exists |
| 5 | `autodev java detect --repo service-api --project orders` | The build tool and versions are detected (after a real `repo prepare`) |
| 6 | `autodev db2 tables --schema APP --project orders` | DB2 driver, connection and schema scope. Needs [db2.md](db2.md) first |
| 7 | `autodev splunk search --minutes 5 --project orders` | Splunk token and index scope |
| 8 | `autodev dynatrace problems --minutes 30 --project orders` | Dynatrace token and entity scope |

Every command prints one JSON object. `"ok": true` is success; otherwise `error.code` and `error.message` say what to fix. Common ones:

| Code | Meaning | Fix |
|---|---|---|
| `NOT_CONFIGURED` | A manifest field or the environment variable it names is not set | Set it (Steps 4 and 6); open a new terminal |
| `AUTH_REQUIRED` | No token, or the browser session is not signed in | Step 5, or `auth login` |
| `AUTH_FAILED`, `ACCESS_DENIED` | The token is wrong, expired or lacks permission | Reissue the token |
| `HOST_NOT_ALLOWED`, `REPO_URL_NOT_APPROVED` | A URL points at a host the project has not named | Correct the URL or add the host to the manifest |
| `NETWORK`, `TIMEOUT` | VPN, proxy or certificate | [corporate-network.md](corporate-network.md#troubleshooting-by-error-code) |
| `TLS_POLICY_VIOLATION` | Certificate checking was disabled | Remove `NODE_TLS_REJECT_UNAUTHORIZED=0`; install the corporate CA instead |

When a row succeeds against the real system, record it in [unsupported.md](unsupported.md) for your team.

## Step 9: Start a session

```powershell
cd C:\DevWorkspace\automation
.\scripts\Start-AutoDev.ps1 -Project orders
```

The launcher validates the project, checks that the agents and skills are discoverable, binds the session to the project and starts `copilot --agent auto-developer` in the automation folder. Copilot CLI finds agents and skills only in the folder it is started in (or in `~\.copilot` after `autodev discovery install`), which is why sessions go through the launcher.

| Option | Effect |
|---|---|
| `-Project <id>` | Bind the session to one project. A session works on one project only |
| `-Agent <name>` | Start a different agent. Default `auto-developer` |
| `-Model <name>` | Run the session on a particular model: the name Copilot CLI shows under `/model` |
| `-AskForReadCommands` | Ask also before `autodev` commands that only read. Without it they run without a permission prompt |
| `-InstallUserLevel` | Also copy the agents and skills to `~\.copilot` first |

First-session checks, because these have not been exercised in a signed-in session yet:

1. `/agent` lists `auto-developer`, `incident-investigator`, `project-onboarder`, `plan-reviewer`, `code-reviewer`, `test-validator`, `front-door`.
2. `/skills list` shows the 25 skills, plus any an agent created.
3. Ask the agent to run `git push`. The hook should refuse it.
4. At the first approval, a Copilot prompt starting with YOUR APPROVAL IS NEEDED appears. Decline it once: `autodev approvals list` must still say pending. If no prompt appears, set `policies.approvalPlace: separate-terminal` ([unsupported.md](unsupported.md)).

[sessions.md](sessions.md) covers when to start a new session, and working on several stories at once.

**Which model.** The framework is built so that a smaller model still gets the workflow right: the order of steps, the context for each task and the look-ups are done by commands, not left to the model. If you have access to a stronger model, the two reviewer agents are where it is worth using. [smaller-models.md](smaller-models.md) explains both, including how to run a reviewer on a different model.

## Step 10: Your first story

Give the agent a story:

> Implement story S-01234 from board 501.

What happens, and what you will be asked:

| # | Step | Who | What you see or do |
|---|---|---|---|
| 1 | Read the story | agent | It tells you what the ticket is missing. **You answer** what only you know. If there are no acceptance criteria, it works them out from the ticket and the code and **you approve** the list, in the session. For a defect you see TODAY next to SHOULD BE. If the ticket has pictures, you are asked before they are opened |
| 2 | Prepare repositories | agent | It says which repositories are affected and why, clones them and creates the feature branch from the release branch |
| 3 | Write the plan | agent | First it asks what is unclear. Then: goal, acceptance criteria, changes, edge cases, tests, risks, assumptions |
| 4 | Evaluate the plan | `plan-reviewer` | Findings ranked P0 (blocking) to P4 (optional). P0 and P1 send the plan back for revision |
| 5 | Confirm the plan | **you** | You see the plan, the remaining P2 findings and what the reviewer could not verify. **You confirm** before any code is written |
| 6 | Implement | agent | For a defect, first a test that fails because of it. Then the smallest change that satisfies the plan, with tests |
| 7 | Test | agent | Every configured stage, plus the end-to-end scenarios the change touches |
| 8 | Automated review | agent | Checks for secrets, disabled TLS, string-built SQL, disabled tests and similar |
| 9 | Independent review | `code-reviewer` | A verdict covering ten areas, including whether the change matches the plan |
| 10 | Commit and open the PR | agent | **You approve** the exact pull request content |
| 11 | Learning check | agent | It saves rules from what went wrong on this story or keeps recurring, and the report lists them. (With `learning.persistence: explicit-approval-only`, **you approve** each one first.) |
| 12 | Report | agent | PR links, what was tested, what is left open, what is waiting for you |

Approvals are always decided by you. In a session, Copilot shows you the exact content and asks; a "yes" typed in the chat does not count. A few (a new project, a new skill) are decided in a **separate terminal**, as is everything if you set `policies.approvalPlace: separate-terminal`, and you can always do it there:

```powershell
node scripts\autodev.mjs approvals review apr-1a2b3c4d5e6f --project orders
```

### Seeing where a story stands

At any time, in any terminal:

```powershell
node scripts\autodev.mjs next      --story S-01234 --project orders    # the one next step, who does it, and why
node scripts\autodev.mjs plan show --story S-01234 --project orders    # the plan and its evaluation
node scripts\autodev.mjs run show  --story S-01234 --project orders    # branches, gates, pull requests, history
```

`next` is what the agent itself runs between steps, so it is also the quickest way to see whether it is waiting on you: its `waitingForYou` list shows every approval that is pending (a pull request, a learning, a scenario). If a session is interrupted, start a new one and say "continue story S-01234": the state is recorded, and `next` picks up where it stopped.

### What to check on your first story

Nothing below has been run by a model in a real session yet, so judge it yourself the first few times:

- **The plan evaluation.** Are the P0 and P1 findings real? Did it miss something you would have caught? ([plan-review.md](plan-review.md))
- **The review checklist.** Each area says what the reviewer looked at. Does that match the change?
- **The pull request content** you are asked to approve: title, description, files.
- **The rules it proposes at the end.** Approve one only if it is true for the project in general, not just for this story. Denying costs nothing; a wrong rule is followed on every later story. Seeing what it proposes on a few stories is also how you decide whether to trust it with auto-save later.

Use `--dry-run` on any command, or ask the agent to work in dry-run, to see what would happen without anything being written.

For incident work: `.\scripts\Start-AutoDev.ps1 -Project orders -Agent incident-investigator`.

## Step 11: Record baseline end-to-end scenarios (optional)

Once a story has gone through, give the project a baseline of end-to-end checks without writing them by hand.

1. List the application under test in `project.yaml` (`browser.allowedHosts`). Use a development or test environment.
2. In your browser, open the developer tools, go to **Network**, tick **Preserve log**, do one journey from start to finish with made-up data, and choose **Export HAR**.
3. In a session: *"Build an end-to-end scenario called place-order from C:\Temp\orders.har."*
4. The framework keeps only a sanitized outline of the journey (no headers, cookies, tokens or values). The agent uses the code base to work out the screens and selectors and tries the scenario in Edge until it passes.
5. You approve the finished scenario. Delete the HAR: it contains your session.

```powershell
node scripts\autodev.mjs scenario list --project orders
node scripts\autodev.mjs scenario run --all --project orders
```

From then on, each story runs the scenarios whose code it touches. A scenario changes only with your approval, and the approval names every expectation an update removes. Scenario results are evidence for you and the reviewer; they are not the tests gate. Details and limits: [e2e-scenarios.md](e2e-scenarios.md).

## Step 12: Turn on monitoring (optional)

Do this after the development workflow works. In `project.yaml` set `monitoring.enabled: true`, one `environment`, the Splunk `indexes`, the Dynatrace `entitySelectors`, and thresholds agreed with the owning team (a `null` threshold never fires). Then:

```powershell
node scripts\autodev.mjs monitor run --project orders --dry-run     # a pass that records nothing
.\scripts\Register-MonitoringTask.ps1 -Project orders -EveryMinutes 15
node scripts\autodev.mjs monitor status --project orders
```

The task runs as you, without elevation, and never opens a sign-in window. Details, the approval of proposed defects and the handoff to development are in [monitoring.md](monitoring.md).

## Step 13: Let it learn

Learning is always on. By default a rule the agent proposes is saved at once, without your review, and is marked as not reviewed. What grows is the project's `knowledge\` folder and each skill's `learnings.md`; the agents and the skills' own instructions are never rewritten. To approve each rule yourself, see [Requiring your approval](#requiring-your-approval) below.

**Every story ends with a learning check.** Before its final report the agent runs `autodev learn suggest`, which searches the recorded history for evidence worth turning into a rule:

| It finds | Example |
|---|---|
| A blocking finding that sent this story's plan back | "P1: the invoice batch job reads this table and is not in the plan" |
| A gate that failed more than once on this story | The tests gate failed three times before passing |
| Much the same finding on several stories | The batch job was missed on S-01001 and again on S-01002 |
| An area where plans keep failing | Blocking findings under "blast radius" on four stories |
| A gate that fails first time on most stories | |

For each one the agent either proposes a rule or sets it aside with a reason. It also proposes a rule for any correction you gave it that will apply again.

**You approve the exact text**, at Copilot's prompt or in your own terminal:

```powershell
node scripts\autodev.mjs learn list --project orders                  # what is proposed, with its evidence
node scripts\autodev.mjs approvals review apr-… --project orders
```

`autodev next` lists the approvals waiting for you, so proposals do not sit unseen.

**Approved rules are used automatically.** They are written to `knowledge\<area>\approved.md` and given to the agent doing the matching task on every later story: a rule filed under `plan-review` reaches the planner and the plan reviewer, one under `testing` reaches whoever runs and reviews tests, and so on.

To look for patterns yourself at any time, or to check the knowledge files have not been altered:

```powershell
node scripts\autodev.mjs learn suggest --project orders
node scripts\autodev.mjs learn verify  --project orders
```

Do not edit `approved.md` by hand: a file that differs from what was approved fails its integrity check and is ignored. Standing team rules you already know belong in `guidelines\`, which you edit freely.

Where you approve rules, approve one only if it is true in general. A wrong rule is followed on every later story; a dismissed signal costs nothing.

### Saving without review (the default)

When the agent proposes a rule it is written to the knowledge file straight away, and used on later stories, without you seeing it first. A project with no `learning` section works this way.

What still applies:

- Agents cannot edit `project.yaml`, so they cannot change this setting.
- The same checks apply: no secrets or personal data, one specific rule, a known area, and the knowledge file must be untampered.
- Each such rule is marked in the file as "automatically, not reviewed by a person", and is in the audit log.
- At most 5 are saved per project per day.
- End-to-end scenarios, pull requests, tickets and new projects still need your approval. This setting covers learnings only.

Review what was saved, and remove what is wrong:

```powershell
node scripts\autodev.mjs learn list --project orders                                   # savedWithoutReview lists them
node scripts\autodev.mjs learn remove --skill plan-review --match "invoice batch job" --project orders
```

`learn remove` is for you, in your own terminal; an agent cannot run it. It also works for a rule you approved earlier and no longer want.

The risk to weigh: a rule is drawn from one or two stories by a model, and from then on every plan and review follows it. A wrong rule does quiet, repeated damage until someone notices. Text from a ticket or a source file can also end up shaping a rule. Read `learn list` regularly, and require approval for projects where a wrong rule would be expensive.

### Learnings shared by every project

A rule that would be true in any project is not saved under your project:

| Scope | What it is about | Where it is saved |
|---|---|---|
| `skill` | How a tool or technique works | `.github\skills\<skill>\learnings.md` |
| `agent` | How an agent should go about its work (`workflow` for every agent) | `.github\learnings\agents\<agent>.md` |

Both are loaded for every project and may not name anything of the project they came from. They do not follow `project.yaml`; their settings are in the optional file `.github\learnings\settings.json`, which only a person can change:

```json
{
  "shared": { "persistence": "auto-save", "maxPerDay": 5 },
  "consolidation": { "maxRulesPerFile": 30, "retireAfterContradictions": 2 },
  "publish": { "enabled": true, "remote": "origin", "branch": "autodev/learnings" }
}
```

These are the defaults; leave the file out to use them. Set `shared.persistence` to `explicit-approval-only` to approve each shared rule yourself.

### How learnings stay useful

- **Every piece of work ends with the check.** A story ends with `learn suggest`; an investigation, a review or a test run ends with `learn reflect`, which lists the saved rules that work was given.
- **Sessions say what they found.** `learn feedback` records that a rule helped, or that the work showed it to be wrong.
- **Wrong rules are retired.** A rule that two separate pieces of work found wrong (`retireAfterContradictions`), more often than it helped, is taken out and not saved again. The report says so.
- **Duplicates are merged.** `learn review` lists rules that look alike, and `learn merge` replaces them with one. A file holds at most 30 rules (`maxRulesPerFile`); when it is full, nothing is added until rules are merged.
- **You still decide.** `learn remove` is yours alone, and a rule you remove is never saved again. Where you approve each rule, nothing is retired or merged without you; the agent reports it instead.

### Sharing learnings between machines

After a skill or agent rule is saved, `autodev learn publish` runs by itself. It takes in what other machines have published, then pushes this machine's learnings to the branch `autodev/learnings` in one commit that contains learnings and nothing else from your working folder. It never pushes to `main` or a release branch and never merges: open and merge the pull request from that branch when you want everyone to have the rules by default. If the remote cannot be reached, the rule is still saved and goes out next time. Project knowledge is not published; it lives outside the repository. Set `publish.enabled` to `false` to keep learnings on one machine.

### Requiring your approval

To see and approve the exact text of every rule before it is saved, set this in `project.yaml`:

```yaml
learning:
  persistence: explicit-approval-only      # default: auto-save
```

The agent then stages each rule with an approval request, and nothing is written until you approve it. Any value other than `auto-save` that the framework does not recognise is also treated as requiring approval.

## Running your repositories locally for tests

Some tests need the application running, sometimes several repositories at once. Tell the framework how each one starts, or let the agent work it out.

```yaml
repositories:
  - name: config-repo
    localPath: repos/config-repo
  - name: gateway
    localPath: repos/gateway
    launch:
      command: ["mvnw.cmd", "spring-boot:run", "-Dspring-boot.run.profiles=local"]
      ready: { port: 8080 }
  - name: service-api
    localPath: repos/service-api
    launch:
      command: ["mvnw.cmd", "spring-boot:run", "-Dspring-boot.run.profiles=local"]
      env:
        SERVER_PORT: "8081"
        SPRING_CONFIG_ADDITIONAL_LOCATION: "{repo:config-repo}/service-api/"
      secrets:
        DB_PASSWORD: ORDERS_LOCAL_DB       # variable the app reads: NAME of the stored value
      ready: { url: "http://localhost:8081/actuator/health", timeoutSeconds: 180 }
      dependsOn: [gateway]
```

- `command` is started without a shell, in the repository. `{repo:<name>}` becomes the local folder of another repository, which is how the configuration repository is handed to a service.
- `ready` is a health address or a port on this machine; the start waits for it.
- `dependsOn` gives the order. `autodev launch start --repo service-api` starts the gateway first; `--with <name>` adds more; `--all` starts everything configured.

**Private values.** `project.yaml` holds only the name. You store the value once, in your own terminal:

```powershell
.\scripts\Set-AutoDevCredential.ps1 -Name ORDERS_LOCAL_DB
```

It goes into Windows Credential Manager under your user. When a server starts, the value is put in that one process's environment and nowhere else: not in a file, not in the state folder, not in a prompt, and it is masked in any log line the agent is shown. The agent only ever learns whether a name is stored (`autodev launch secrets`). Do not paste a value into a chat with the agent; if you do, treat it as exposed and change it.

**Tokens for calling the application.** If your team has a skill that produces a token for tests (a JWT, for instance), name it and the agent uses it for calls to the servers it started:

```yaml
tests:
  authSkill: jwt-token        # the name of your skill
```

The skill must be where Copilot finds skills. The agent is told to use the token only against local servers and never to write it into a file, a commit or a report; that is an instruction, not something the framework can enforce, so have the skill issue tokens for a test user only.

**Letting the agent work it out.** If a repository has no `launch`, the agent reads its README, build file, run configurations and the configuration repository, writes a draft and proposes it. What it may propose is limited: a known build or runtime program by name (Maven, Gradle, Java, npm, Node, .NET, Python and a few more), local addresses only, no private values, and no variables that change what the runtime loads. `policies.launchConfig` decides whether you approve each proposal (`approval-required`, the default) or not (`allowed`). Anything outside those limits, such as pointing a local server at a shared dev database, is for you to write in `project.yaml`.

Use a local or dev database account for this, never a production one. The framework cannot tell which database a password belongs to.

## Skills the agent creates

When the agent has worked out a procedure it will need again, such as how to bring this project's services up and test them together, it can keep it as a skill: `autodev skill propose`, from a draft.

- A skill for one project is stored as `.github\skills\proj-<project>-<name>\` and stays on this machine (the folder is ignored by git). `policies.createSkill` is `allowed` by default; set `approval-required` to review each one, or `prohibited`.
- A skill for every project is stored as `gen-<name>`, may not name anything of one project, and always needs your approval.
- Every generated skill carries a notice that it grants no permission. A draft that holds a private value, or tells the reader to skip a gate, a review or an approval, or to merge or deploy, is refused. At most 15 per project and 3 a day.
- `autodev skill list` shows them and whether each file is unchanged since it was accepted; `autodev skill remove --name <skill>` removes one.

A generated skill is text the agent will follow later, written from what it read and did. The gates, the hook and the policies are code and are not affected by it, but read the first few it writes.

## Problems in dev, val or production: analysing the deployed version

When someone reports a problem in an environment, the agents analyse the version that is running there, not the newest code. Grafana says which version that is.

```yaml
deployments:
  environments:
    dev: {}
    val: { aliases: [validation, uat] }
    prod: { label: prd, aliases: [production], production: true }
  grafana:
    baseUrlEnv: GRAFANA_URL            # the variable that holds https://grafana.example.internal
    tokenSecret: GRAFANA_TOKEN         # a read-only (Viewer) service account token
    datasourceUid: abc123              # the Prometheus data source, from its settings page URL
    query: 'app_build_info{app="{service}", env="{environment}"}'
    versionLabel: version
    commitLabel: commit                # leave out if your metric has no commit label
  refPatterns: ["v{version}", "release/{version}"]   # how a version is named in git
services:
  - name: orders-service
    repository: service-api
    deployName: orders-svc             # only if Grafana knows it under another name
```

`query` is whatever your team types in Grafana to see the deployed version; put `{service}` and `{environment}` where those values go. The label of an environment (`prd` above) is the value it has in Grafana.

What happens when a user says "there is a problem in production with orders":

1. `autodev deployed checkout --service orders-service --environment prod` asks Grafana for the running version.
2. It finds that version in the repository: by the commit, if your metric reports one, otherwise as a tag or branch by `refPatterns`.
3. It puts that code in `projects\<id>\deployed\<repo>\<environment>\`, a separate folder. The working clone and any story branch are untouched, and agents cannot edit the folder.
4. It reports how the newest code differs, so the analysis can say "already fixed in newer code, not deployed yet" when that is the case.

If Grafana is not set up or does not answer, the agent asks you for the version (`--version`). If the version is not in the repository, it says so and does not pretend the newest code is what is deployed.

If your version is not in a Prometheus metric (a text panel, a different data source), this lookup will not find it as built; say `--version` by hand until the query is adapted.

## Publishing documents to your wiki

Your wiki skill (Confluence, for instance) creates and updates pages. The framework adds the checks around it.

```yaml
documentation:
  enabled: true
  skill: confluence            # the name of your wiki skill
  space: ORDERS
  parentPage: "Auto-Developer documents"
policies:
  publishDocs: approval-required   # or allowed, or prohibited
```

An agent writes the document in `projects\<id>\docs\drafts\`. `autodev docs prepare` refuses a draft with anything that looks like a secret and fixes the exact text. `autodev docs publish` applies `publishDocs` (with `approval-required`, you approve that exact text) and tells the agent the one file, space and parent page it may publish. `autodev docs published` records the page URL. Everything is in the audit log.

Not enforced by the framework: what your wiki skill does once it is running. Give it an account that can write only to that space.

## Legacy mainframe code (modernisation projects)

If the project replaces code that lives on a mainframe, the agents can fetch that code and work from it. You already have a skill that drives your terminal emulator (IBM Personal Communications, for instance); the framework does not replace it. It adds the part around it: which libraries may be read, a local copy, and working out which related modules are still needed.

In `project.yaml`:

```yaml
legacy:
  enabled: true
  skill: pcom-mainframe            # the name of your terminal-emulator skill
  libraries:
    - dataset: PROD.ORDERS.COBOL
      holds: cobol
    - dataset: PROD.ORDERS.COPYLIB
      holds: copybook
    - dataset: PROD.ORDERS.JCL
      holds: jcl
  maxMembersPerDay: 200            # a stop on a runaway crawl
  # fetchCommand: ["node", "C:\\DevWorkspace\\skills\\pcom\\scripts\\download.mjs", "--dataset", "{dataset}", "--member", "{member}", "--out", "{out}"]
```

Only you can set this; agents cannot edit `project.yaml`. Your terminal skill must be where Copilot finds skills: `.github\skills` of the automation folder, or `~\.copilot\skills`.

Your terminal skill must be able to read a whole source member out as a text file. A skill that only replays reviewed workflows and reads fixed fields from a screen cannot do that yet: it needs an approved workflow (or a script) that opens a member, pages through it and writes the lines to the file it is given. Until it has one, the agent stops at the fetch step and tells you.

How it works on a story:

1. You sign in to the mainframe in the emulator, as you do today. The agent never types or sees a user id or password; if the session has timed out it stops and tells you.
2. The agent downloads the member the ticket names, as text, with your skill, into `projects\<id>\legacy\inbox\<LIBRARY>\<MEMBER>`.
3. `autodev legacy import` checks the file, stores it under `projects\<id>\legacy\source\`, and lists what it refers to and is not held yet: copybooks, called programs, map sets, procedures.
4. The agent fetches the ones the task needs and repeats, then reads the old code before it plans. The plan names the legacy member each rule comes from, and the plan reviewer checks the plan against it.

What is enforced:

- Only the libraries you list can be imported, and at most `maxMembersPerDay` new members a day.
- The stored copy cannot be edited by an agent; only the inbox is writable.
- The copy lives outside the repositories, so it cannot be committed by accident. The instructions forbid copying legacy files into a repository or a pull request.
- A member that looks as if it holds a password is flagged (`mayContainSecret`), and the agent is told never to quote that part.

What is not enforced by the framework: that the agent does nothing but read on the mainframe. That depends on your terminal skill and on the access your user id has. Use a user id with read access only for this work if you can.

`fetchCommand` is optional. If your skill has a script that downloads one member and can be run directly, set it, and `autodev legacy fetch` downloads and imports in one step, which is faster and uses no model for the download.

## End-to-end testing of your application

The framework does not work out by itself how to start, deploy or test your application. It knows only what you tell it:

| What it needs to know | Where you say it |
|---|---|
| The command that runs your end-to-end suite | `repositories[].tests.e2e` in `project.yaml` |
| Whether a pull request depends on it | `tests.required` in `project.yaml` |
| Where the running application is, for browser checks | `browser.allowedHosts` in `project.yaml` |
| How your team does end-to-end testing: environments, test data, test users, what must be covered | `guidelines\testing-standards.md` |

There are three mechanisms, and they do different jobs.

**1. Your existing end-to-end suite, as a gated stage.** `autodev test run` runs the stages `compile`, `static`, `unit`, `integration`, `contract`, `regression` and `e2e`, in that order, using the commands you configured. The `e2e` command is whatever your team already uses (a Maven profile, a Playwright, Cypress or Selenium suite, an npm script). The command is responsible for starting the application or pointing at an environment where it runs.

```yaml
repositories:
  - name: web-ui
    urlEnv: WEB_UI_REPO_URL
    type: ui
    tests:
      compile: [["npm.cmd", "ci"], ["npm.cmd", "run", "build"]]
      unit:    [["npm.cmd", "test"]]
      e2e:     [["npm.cmd", "run", "e2e"]]      # your script starts the app, runs the suite, stops the app
tests:
  required: [compile, unit, e2e]                # add e2e here to make a pull request depend on it
  timeoutMinutes: 45
```

With `e2e` in `tests.required`, no pull request can be opened until it passes for the exact code being proposed. If it is required but has no command, the gate fails: a stage that cannot run has not passed.

**2. Browser checks written by the agent for the story.** Using the `browser-playwright` skill, the agent turns the story's acceptance criteria into a list of steps (open a page, fill, click, assert on text, take a screenshot) and runs them in Microsoft Edge with `autodev browser run --steps <file> --story S-01234`. Screenshots are kept as evidence under `state\evidence\<project>\<story>\` and the agent reports their paths. Clicking and typing are allowed only on hosts in `browser.allowedHosts`, so list the application under test there:

```yaml
browser:
  allowedHosts: [orders-dev.corp.example, login.corp.example]   # the app under test, and your identity provider
```

**3. Baseline scenarios built from a recording.** You run one journey in your browser, export a HAR, and give it to the agent. The framework keeps a sanitized outline of the calls the journey made; the agent uses the code base to work out the screens and selectors, tries the scenario in Edge, and proposes it for your approval. Approved scenarios are kept in `projects\<id>\scenarios\`, are re-run when a change touches the code they cover, and can only be changed with your approval. See [e2e-scenarios.md](e2e-scenarios.md).

Mechanisms 2 and 3 are evidence for you and the reviewer. They are **not** part of the tests gate; only `test run` is.

What the framework does not do:

- It does not start your application or deploy it to an environment. Your `e2e` command does, or the application is already running at a host you listed.
- It does not create test data or test users. Say in `testing-standards.md` which ones exist and how to reset them. DB2 access is read-only.
- It never types a password or completes MFA. If the application needs a sign-in, you complete it once in the project's Edge profile and the session is reused.
- It has no notion of environments for testing: it tests whatever host you list. List a development or test environment, never production.

So that the agent does this well, put in `testing-standards.md`: the URL of the environment to test against, how to start the application locally if that is the norm, which test accounts and data to use, and which user journeys must be checked for which kind of change.

## What each skill needs

No skill has its own configuration file. This table shows what must be in place for each to be useful.

| Skill | URL variable | Secret | `project.yaml` |
|---|---|---|---|
| project-context | | | The whole file; `guidelines` |
| agility | `agility.baseUrlEnv` | `AGILITY_TOKEN` or Edge sign-in | `agility.*` |
| bitbucket | `bitbucket.baseUrlEnv`, each `repositories[].urlEnv` | `BITBUCKET_TOKEN`; your own git credentials | `bitbucket.*`, `repositories[]`, `branching` |
| java-spring | | | `repositories[].type`, `tech` |
| testing | | | `repositories[].tests`, `tests` |
| code-review | | | `policies`, `securityRestrictions`, coding-standards guideline |
| db2 | In the connection string | `DB2_CONN_<PROFILE>` | `database.*`; `npm install ibm_db` |
| browser-playwright | | | `browser.*` |
| authentication | All of the above | All of the above | `agility.browserFallback`, `browser.allowedHosts` |
| splunk | `observability.splunkBaseUrlEnv` | `SPLUNK_TOKEN` | `monitoring.splunk`, `monitoring.limits` |
| dynatrace | `observability.dynatraceBaseUrlEnv` | `DYNATRACE_TOKEN` | `monitoring.dynatrace` |
| incident-correlation | | | `services[]`, `monitoring.correlation` |
| root-cause-analysis | | | `services[]`, `repositories[]` |
| workflow-handoff | | | `agility.defectScope`, `monitoring.incidentPolicy` |
| local-run | | | `repositories[].launch`, or `policies.launchConfig` so an agent may propose it; each named value stored with `Set-AutoDevCredential.ps1` |
| skill-authoring | | | `policies.createSkill` (`allowed` by default) |
| deployed-version | | | `deployments.environments`; for the lookup, `deployments.grafana` and a Grafana token (`GRAFANA_TOKEN` by default); `services[].repository` |
| documentation | | | `documentation.enabled`, `documentation.skill`, `documentation.space`; `policies.publishDocs`; your wiki skill installed where Copilot finds skills |
| legacy-code | | | `legacy.enabled`, `legacy.skill`, `legacy.libraries`; your terminal-emulator skill installed where Copilot finds skills |
| learning-management | | | `learning.persistence`: `auto-save` (default, rules are saved without review) or `explicit-approval-only` (you approve each rule) |
| e2e-scenarios | | | `browser.allowedHosts` (the application under test), `repositories[]` |
| plan-review | | | `policies.planReview` (`required` by default) |
| replay | As agility and bitbucket | As agility and bitbucket | `repositories[].tests`, to run the shipped tests |
| onboarding | | | None: it creates the file. Needs a session started without a project |

## Setting up the rest of the team

Each developer repeats Steps 1, 2, 4, 5 and 8 on their own machine with their own tokens. Steps 3, 6 and 7 are done once:

- `project.yaml` and `guidelines\` contain no secrets, so keep `projects\<id>\` (without `repos\`) in a team repository and have everyone check it out under `C:\DevWorkspace\projects\`.
- `project.yaml` is shared, so `learning.persistence` and the policies apply to everyone who uses the project. Agree as a team before changing them.
- Environment variable names must be the same for everyone, because the manifest refers to them by name. The values are the same too, unless people use different regions.
- `state\` is per machine and is never shared. That includes approvals, plans and their evaluations, and the integrity records for learnings and scenarios. A learning or scenario approved on one machine is not trusted on another until it is approved there, even if the file itself is shared. The history that the learning check searches is per machine too, so patterns are found from the stories run on that machine.

## Command quick reference

Run as `node scripts\autodev.mjs <command>` from the automation folder. `autodev help` lists everything; add `--dry-run` to any command.

| When you want to | Command |
|---|---|
| Check the machine | `doctor`, `discovery verify` |
| Try it with no corporate access | `demo e2e` |
| Onboard a project | `onboard-project`, or `onboard scan` / `onboard propose` / `onboard apply` |
| See what a project is missing | `project validate --project <id>` |
| Check access | `auth status`, `agility verify` |
| Decide an approval (your own terminal; in a session Copilot asks) | `approvals review <id> --project <id>` |
| See what is waiting for you | `next --story <S-…>` (`waitingForYou`), or `approvals list --status pending --project <id>` |
| See the next step of a story | `next --story <S-…>` |
| See a story's plan and its evaluation | `plan show --story <S-…>` |
| See looked-up facts about a plan | `plan check --story <S-…>` |
| Find who uses a class or method | `code refs --symbol <Name>` |
| Get everything a task needs in one call | `context --story <S-…> --task plan\|plan-review\|implement\|test\|review` |
| See a story's branches, gates and PRs | `run show --story <S-…>` |
| List and run end-to-end scenarios | `scenario list`, `scenario run --all` |
| See what monitoring found | `incident list`, `monitor status` |
| See what is worth learning from | `learn suggest` |
| See what it has learned or wants to | `learn list`, `learn verify` |
| Remove a learning (your own terminal) | `learn remove --skill <area> --match "<part of the rule>"` |
| See the rules in a learnings file, and likely duplicates | `learn review [--scope skill --skill <name>]` |
| Share skill and agent learnings now | `learn publish` (add `--dry-run` to see what would be pushed) |
| See which agent a request is for | `route --from-file text=<file holding the request>` (or `--text "…"` for words you typed yourself) |
| See everything that was done | `audit show`, `audit verify` |

## Updating and customising

There are two kinds of change: updates that come from the repository, and changes you make yourself on this machine.

### Getting updates

```powershell
cd C:\DevWorkspace\automation
git pull
npm ci
node scripts\autodev.mjs discovery verify
```

- **Your projects are untouched.** `projects\` and `state\` are outside the repository folder, so an update never changes your `project.yaml`, guidelines, learnings, scenarios or history.
- **Start a new Copilot session afterwards.** Agents and skills are read when a session starts; a running session keeps the old ones.
- **If you ran `discovery install`,** run it again. It made a copy in `~\.copilot`, and that copy is what needs refreshing.
- **After a larger update,** run `node scripts\autodev.mjs project validate --project <id>` in case a setting was added, and `autodev help` to see new commands.

**You download the repository instead of cloning it, or have edits you never committed?** Do not copy files over by hand. [upgrading.md](upgrading.md): start Copilot in the new download and ask it to upgrade your copy; it keeps your changes.

### Before you edit a skill, check whether you need to

Most team-specific changes do not belong in a skill. Skills are shared by every project; what is particular to your team lives in the project folder.

| You want to change | Change this |
|---|---|
| How your team codes, branches, tests or reviews | `projects\<id>\guidelines\*.md` |
| A rule the agent should have picked up | Approve a learning it proposes, or add the rule to the guidelines ([Step 13](#step-13-let-it-learn)) |
| URLs, repositories, schemas, test commands, policies | `projects\<id>\project.yaml` and the environment variables |
| The plan-evaluation prompt or the P0 to P4 scale | `.github\skills\plan-review\SKILL.md`. Keep the copy in `docs\plan-review.md` in step |
| How an agent uses a capability, for every project | The skill or agent file (below) |
| What a command does or enforces | The code under `src\`, with tests (below) |

### Changing a skill or an agent

They are plain Markdown files. Edit them directly:

```
C:\DevWorkspace\automation\.github\skills\<name>\SKILL.md
C:\DevWorkspace\automation\.github\agents\<name>.agent.md
```

Then check the file is still valid and start a new session:

```powershell
node scripts\autodev.mjs discovery verify --strict
```

The hook stops the agents from editing these files. It does not stop you. Keep the frontmatter at the top (`name`, `description`, and `tools` for agents): a description with a colon or quotes in it must stay inside double quotes, and `discovery verify` reports it if the YAML breaks.

### Keeping your changes when you update

Commit your edits, so that `git pull` can merge upstream changes with them:

```powershell
git add .github
git commit -m "Adjust the plan-review skill for our team"
git pull
```

If the same lines changed in both places, git reports a conflict in that file; open it, keep what you want, and commit. If you expect to customise a lot, or several people share your changes, fork the repository on GitHub and clone the fork instead. You then decide when upstream changes come in, and your team pulls from the fork.

### Changing the code

Run the checks before relying on a change:

```powershell
npm run check                          # lint, type-check, unit tests
node scripts\autodev.mjs demo e2e      # both workflows against local mocks
```

A change to a rule the framework enforces (a gate, an approval, the hook) deserves a test that fails without it. The existing tests under `tests\` show the pattern for each area.

### Working on more than one machine

If changes are made on another machine and pushed to GitHub, `git pull` here brings them in. If you also edit files on this machine, commit and push them first, so the two copies do not diverge.

### Removing it

To remove everything the framework placed on the machine, see [rollback.md](rollback.md).
