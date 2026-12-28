# Keeping a session in good shape

A long session gets worse: old output crowds out what matters now. The state of a story is on disk, not in the chat, so a new session loses nothing. `autodev next` picks up where the last one stopped.

| Situation | Do |
|---|---|
| A new story, or a new kind of work | Start a new session |
| The story is long, and one stage is finished (plan confirmed, one repository done) | `/compact`, or a new session |
| The agent went down a wrong path | `/rewind` to before it, and say what to do instead. Correcting it in the same chat leaves the wrong path in view |
| The agent repeats itself or forgets a rule | New session; then "continue S-01234" |
| Two stories at once | Two terminals, one session each, with `branching.worktrees: true` (below) |

`/rewind` takes back file edits as well as the conversation. What `autodev` recorded (a plan, an approval, a gate) stays; `autodev next` compares it with the code as it is and says what has to be run again.

## What happens by itself

- **At the start** of a session the agent is told which project it is bound to and which story was last worked on.
- **At the end of a turn**, if the last step `autodev next` gave was the agent's own and it stopped anyway, it is sent back once for that step. It is never sent back while something waits for you. To turn this off, set `AUTODEV_KEEP_GOING=0` before starting.

## Fewer permission prompts

`autodev` commands that only read (`next`, `context`, `plan show`, `run show` and similar) run without Copilot asking each time. Everything that writes, and every other program, is still asked about. To be asked about these too, start with `-AskForReadCommands`. (Earlier versions had this the other way round, with `-AllowReadCommands`; that switch is still accepted.)

A command counts as reading only when it is one plain call of this copy's own `autodev.mjs`, with nothing before, after or inside it. If Copilot still asks each time, its version does not honour the hook's answer; say so in [unsupported.md](unsupported.md).

`autodev autonomy report` counts how many prompts Copilot showed per story ([autonomy.md](autonomy.md)).

Do not start a session with `--allow-all-tools` or `--yolo`. Your approvals are given at a Copilot prompt, and Copilot's documentation does not say whether that prompt still appears then.

## Several stories at once

```yaml
branching:
  worktrees: true
```

Each story then gets its own folder, `repos\.worktrees\<story>\<repository>`, and the project's clone is left alone. Stories already started stay where they are. `autodev repo tidy --story <S-…> --repo <name>` removes the folder once the pull request exists; it refuses if anything is uncommitted, and the branch stays.

Commands that look at code outside a story (`code refs`, `launch start`) use the clone unless you add `--story`.

## Which skills and agents are used

`autodev usage report` counts the skills and agents that were started, and lists those that never were. Only names are recorded.
