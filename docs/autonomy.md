# How much runs without you

Three questions: where does a story stop for a person, can it stop less often, and is the result good enough to stop less often?

## Where stories stop

```powershell
node scripts\autodev.mjs autonomy report --project orders
```

| Part | What it holds |
|---|---|
| `byStop` | Each kind of stop: how often, in how many stories, how long you were waited for, and how often no decision was made |
| `stories` | Per story: stops, waiting, plan reviews, failed checks, steps asked for twice, Copilot's own permission prompts, hours to the pull request |
| `findings` | What stands out in these numbers |
| `toPaste` | The same as text, with stories numbered instead of named. No ticket numbers, titles, repository names or code. Read it before you paste it anywhere |

It is worked out from the approvals, the story's history and `state\usage\`. Stories from before this version have approvals and checks but no prompts or repeated steps (`null`).

Waiting includes nights and weekends. How long a question in the chat waited is not recorded.

## What was done to stop less often

| Where | How |
|---|---|
| Questions | Everything the ticket leaves open is asked in one message: missing acceptance criteria, a missing release branch, and what is unclear. Answers given with the criteria are approved with them (`questions` in the file) and are not asked for again before the plan |
| Pull requests | A story that changes several repositories asks once: `pr create --all` checks every repository first, then puts all pull requests in one approval. If one cannot be opened, the others stay open and the same approval opens the rest, as long as nothing has changed |
| Prompts | `autodev` commands that only read are allowed without a prompt ([sessions.md](sessions.md)) |

Confirming the plan, approving pull requests, ticket updates and schema changes stay with you.

## Is the result good enough? Replay a finished ticket

Ask the agent to "replay S-01234", or start it yourself:

```powershell
node scripts\autodev.mjs replay start --project orders --story S-01234 --repo orders-api
```

The ticket is worked again from the code as it was before your team's change, through the same plan, tests and reviews, up to the commit. Then it is compared with what was shipped.

- **It does not hold the answer.** The replay has a repository of its own, `repos\.replays\S-01234-REPLAY\<repository>`, with the history up to that point and no remote. The ticket's comments are left out.
- **Nobody is asked.** Criteria and plan go through without approval, and questions are answered by assumption. The assumptions are listed in the result, because they are what an unattended run would have got wrong.
- **Nothing leaves.** It cannot be pushed, and `pr create` refuses it.
- **Your team's own tests judge it.** They are run on the replayed code. If they pass, they are also run on the code before the change, to see that they show anything; if they fail, on the shipped code, to see that they can pass here at all.
- **You give the verdict**: `same`, `better`, `worse` or `wrong`. `autodev replay report` adds them up.

Before you relax an approval, replay five to ten tickets of the kind you would relax it for. One wrong result that you would not have noticed is a reason not to.

### Its limits

- The agent can still open the project's clone, which has the later history. It is told not to; nothing prevents it.
- A rule saved from the original story may give the solution away, and for public code the model may know it.
- The shipped commit is found by the ticket number on the release branch. If several commits with other work between them name it, you are asked for the commit.
- Shipped tests that call a new class or method by name fail to compile when the replay named it differently. That is reported as `failed`; read the output.
- Pictures in the ticket are not opened, and databases and other services are as they are today, not as they were then.
- A repository whose tests need installed packages (`node_modules`) needs them installed by its own test command, otherwise the result is `inconclusive`.
