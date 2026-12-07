/**
 * The next step of a story, worked out from what has been recorded.
 *
 * The ticket-to-pull-request workflow has a fixed order. Holding that order
 * in a model's context for a whole session is where steps get skipped or
 * repeated, so the order lives here instead: given the recorded facts, this
 * returns the one thing to do now, who does it, the command, and why.
 *
 * nextStep() is pure. The command layer gathers the facts.
 */

/**
 * @typedef {object} RepoFacts
 * @property {string} name
 * @property {boolean} prepared a feature branch has been recorded for the story
 * @property {boolean} cloneExists
 * @property {string | null} featureBranch
 * @property {string | null} currentBranch
 * @property {boolean} dirty uncommitted changes
 * @property {number} changedFiles files that differ from the release branch (committed or not)
 * @property {Array<{ gate: string, reason: string, failedForThisCode?: boolean, notes?: string | null }>} worktreeBlockers gates not valid for the working tree
 * @property {Array<{ gate: string, reason: string, failedForThisCode?: boolean, notes?: string | null }>} headBlockers gates not valid for the last commit
 * @property {boolean} [released] prepared, then found to need no change for this story
 * @property {Record<string, number>} [failures] consecutive failures per gate
 * @property {{ url?: string | null, created?: boolean } | null} pr
 *
 * @typedef {object} StoryFacts
 * @property {string} storyId
 * @property {boolean} storyRead
 * @property {string[]} storyGaps
 * @property {string[]} projectRepositories
 * @property {boolean} planRequired
 * @property {{ exists: boolean, evaluated: boolean, stale: boolean, verdict: string | null, rounds: number, readyPasses?: number, passesRequired?: number, maxRounds?: number, confirmRequired?: boolean, confirmed?: boolean, blocking: string[], shouldFix: string[] }} plan
 * @property {RepoFacts[]} repos
 * @property {boolean} [learningChecked] the learning check has been run for this story
 * @property {Array<{ id: string, action: string, summary: string }>} [pendingApprovals] requests waiting for a person
 * @property {Array<{ id: string, action: string, summary: string, status: string }>} [approvals] requests that are pending, or approved and not yet used
 * @property {boolean} [legacyEnabled]
 *
 * @typedef {object} Step
 * @property {string} step
 * @property {string} title
 * @property {'auto-developer' | 'plan-reviewer' | 'code-reviewer' | 'user'} actor who acts now
 * @property {string | null} command the command to run, when there is one
 * @property {string | null} skill the skill that explains this step
 * @property {string} why
 * @property {string | null} repository
 * @property {string[]} [details]
 */

const GATE_ORDER = ['tests', 'automated-review', 'independent-review'];
const MAX_GATE_FAILURES = 4;

/**
 * @param {StoryFacts} facts
 * @param {RepoFacts} repo
 * @param {Array<{ gate: string, reason: string, failedForThisCode?: boolean, notes?: string | null }>} blockers
 * @returns {Step | null}
 */
function gateStep(facts, repo, blockers) {
  const story = facts.storyId;
  const first = GATE_ORDER.map((gate) => blockers.find((blocker) => blocker.gate === gate)).find(Boolean);
  if (!first) return null;
  const failures = repo.failures?.[first.gate] ?? 0;
  if (first.failedForThisCode && failures >= MAX_GATE_FAILURES) {
    return {
      step: 'gate-disagreement', title: `Take ${repo.name} to the user`, actor: 'user', skill: first.gate === 'tests' ? 'testing' : 'code-review', repository: repo.name,
      command: `autodev run show --story ${story}`,
      why: `The ${first.gate} gate has failed ${failures} times in a row for ${repo.name}. A person decides how to go on.`,
      details: first.notes ? [first.notes] : [],
    };
  }
  if (first.failedForThisCode) {
    // Running the same gate again on the same code gives the same answer. The code changes first.
    const what = first.gate === 'tests' ? ['fix-tests', 'Fix what the tests found', 'testing'] : first.gate === 'automated-review' ? ['fix-review-findings', 'Fix what the automated review found', 'code-review'] : ['address-review', 'Address the code reviewer\'s findings', 'code-review'];
    return {
      step: what[0], title: `${what[1]} in ${repo.name}`, actor: 'auto-developer', skill: what[2], repository: repo.name,
      command: `autodev run show --story ${story}`,
      why: `The ${first.gate} gate did not pass for the code as it is now. Change the code to resolve what was found, then run the gates again. Disagree with a finding by saying so with evidence, never by running the gate again unchanged.`,
      details: first.notes ? [first.notes] : [],
    };
  }
  if (first.gate === 'tests') {
    return {
      step: 'test', title: `Run the tests for ${repo.name}`, actor: 'auto-developer', skill: 'testing', repository: repo.name,
      command: `autodev test run --story ${story} --repo ${repo.name}`,
      why: `Tests gate: ${first.reason}`,
      details: [`Also run the end-to-end scenarios this change touches: autodev scenario affected --story ${story} --repo ${repo.name}`],
    };
  }
  if (first.gate === 'automated-review') {
    return {
      step: 'automated-review', title: `Run the automated review for ${repo.name}`, actor: 'auto-developer', skill: 'code-review', repository: repo.name,
      command: `autodev review run --story ${story} --repo ${repo.name}`,
      why: `Automated review gate: ${first.reason}`,
    };
  }
  return {
    step: 'independent-review', title: `Hand ${repo.name} to the code-reviewer agent`, actor: 'code-reviewer', skill: 'code-review', repository: repo.name,
    command: `autodev context --story ${story} --task review --repo ${repo.name}`,
    why: `Independent review gate: ${first.reason} The author cannot record this review.`,
  };
}

/**
 * @param {StoryFacts} facts
 * @returns {Step}
 */
export function nextStep(facts) {
  const story = facts.storyId;
  if (!facts.storyRead) {
    return { step: 'read-story', title: 'Read the story', actor: 'auto-developer', skill: 'agility', repository: null, command: `autodev agility story ${story}`, why: 'Nothing is recorded for this story yet. Everything else depends on its acceptance criteria and release branch.' };
  }
  if (facts.storyGaps.some((gap) => /acceptance criteria/.test(gap))) {
    return { step: 'complete-story', title: 'Ask the user for the acceptance criteria', actor: 'user', skill: 'agility', repository: null, command: `autodev agility story ${story}`, why: 'The story has no acceptance criteria, so there is nothing to plan or test against. A person adds them to the ticket; read the story again afterwards.' };
  }
  const prepared = facts.repos.filter((repo) => repo.prepared);
  if (prepared.length === 0) {
    return {
      step: 'prepare-repositories', title: 'Decide which repositories are affected and prepare them', actor: 'auto-developer', skill: 'bitbucket', repository: null,
      command: `autodev repo prepare --story ${story} --repo <name>`,
      why: 'No repository has a story branch yet. Preparing one clones it and creates the feature branch from the release branch, so the plan can be written from the real code.',
      details: [`Repositories of this project: ${facts.projectRepositories.join(', ') || '(none configured)'}`, ...facts.storyGaps.map((gap) => `Ask the user first: ${gap}`)],
    };
  }

  const { plan } = facts;
  const planNote = facts.planRequired ? '' : ' (This project sets planReview to advisory: the step is expected but does not block a commit.)';
  const waiting = (/** @type {string} */ action, /** @type {string | null} */ repoName) =>
    (facts.approvals ?? []).find((approval) => approval.action === action && approval.summary.includes(story) && (!repoName || approval.summary.includes(repoName)));
  if (!plan.exists) {
    return {
      step: 'write-plan', title: 'Write the plan and submit it', actor: 'auto-developer', skill: 'plan-review', repository: null,
      command: `autodev plan submit --story ${story} --file <plan.md>`,
      why: `No plan is recorded. Code is written only against an evaluated plan.${planNote}`,
      details: [
        `Get the ticket, guidelines and repository layout in one call: autodev context --story ${story} --task plan`,
        ...(facts.legacyEnabled ? ['This project modernises mainframe code. Before planning, fetch and read the legacy members this story replaces or must match (skill legacy-code), and name them in the plan.'] : []),
      ],
    };
  }
  const maxRounds = plan.maxRounds ?? 6;
  const passesRequired = plan.passesRequired ?? 1;
  const readyPasses = plan.readyPasses ?? passesRequired;
  const evaluationDue = !plan.evaluated || plan.stale || plan.verdict !== 'ready' || readyPasses < passesRequired;
  if (evaluationDue && plan.rounds >= maxRounds) {
    // Every evaluation counts, so a plan that keeps collecting new findings stops here too.
    const asked = waiting('plan.extendRounds', null);
    return {
      step: 'plan-disagreement', title: 'Take the plan to the user', actor: 'user', skill: 'plan-review', repository: null,
      command: asked ? (asked.status === 'approved' ? `autodev plan extend --story ${story} --approval ${asked.id}` : `autodev approvals review ${asked.id}`) : `autodev plan extend --story ${story}`,
      why: `The plan is still not ready after ${plan.rounds} evaluations. A person decides: allow more rounds (autodev plan extend asks them), change the story, or stop.`,
      details: plan.blocking,
    };
  }
  if (!plan.evaluated || plan.stale) {
    return {
      step: 'evaluate-plan', title: 'Hand the plan to the plan-reviewer agent', actor: 'plan-reviewer', skill: 'plan-review', repository: null,
      command: `autodev plan check --story ${story}`,
      why: `${plan.stale ? 'The plan changed after it was evaluated.' : 'The plan has not been evaluated.'} The author cannot evaluate its own plan.${planNote}`,
    };
  }
  if (plan.verdict !== 'ready') {
    return {
      step: 'revise-plan', title: 'Revise the plan to resolve the blocking findings', actor: 'auto-developer', skill: 'plan-review', repository: null,
      command: `autodev plan submit --story ${story} --file <plan.md>`,
      why: `The plan was evaluated as not ready.${planNote}`,
      details: plan.blocking,
    };
  }
  if (readyPasses < passesRequired) {
    return {
      step: 'confirm-plan', title: 'Hand the plan to the plan-reviewer agent for a confirming evaluation', actor: 'plan-reviewer', skill: 'plan-review', repository: null,
      command: `autodev plan check --story ${story}`,
      why: `The plan has passed ${readyPasses} of ${passesRequired} evaluations. A second, fresh reading of the same plan regularly finds what the first missed, so start the plan-reviewer agent again; do not reuse the earlier answer.${planNote}`,
      details: plan.shouldFix.length > 0 ? ['Do not edit the plan for the P2 findings now: an edit starts the evaluations again. They are accepted or sent back when the plan is confirmed.'] : [],
    };
  }
  if (plan.confirmRequired && !plan.confirmed) {
    const asked = waiting('plan.confirm', null);
    if (asked && asked.status === 'pending') {
      return {
        step: 'wait-for-plan-confirmation', title: 'Wait for the user to confirm the plan', actor: 'user', skill: 'plan-review', repository: null,
        command: `autodev approvals review ${asked.id}`,
        why: 'The plan is evaluated as ready. The user confirms it in their own terminal, seeing the plan and the P2 findings they would be accepting. Tell them, and stop until they have.',
        details: plan.shouldFix,
      };
    }
    return {
      step: 'request-plan-confirmation', title: 'Ask the user to confirm the plan', actor: 'auto-developer', skill: 'plan-review', repository: null,
      command: `autodev plan confirm --story ${story}${asked ? ` --approval ${asked.id}` : ''}`,
      why: asked ? 'The user has confirmed the plan. Record it, then implement.' : 'The plan is evaluated as ready. Show the user the plan, the P2 findings and what the reviewer could not verify; this command asks for their confirmation of exactly that.',
      details: plan.shouldFix.map((finding) => `They would be accepting: ${finding}`),
    };
  }

  // Work on every repository of the story moves forward together: all implemented, then tested
  // and reviewed, then committed, then the pull requests. A consumer can then be tested against its provider.
  const active = prepared.filter((repo) => !repo.released && !repo.pr);
  for (const repo of active) {
    if (!repo.cloneExists) {
      return { step: 'prepare-repositories', title: `Prepare ${repo.name} again`, actor: 'auto-developer', skill: 'bitbucket', repository: repo.name, command: `autodev repo prepare --story ${story} --repo ${repo.name}`, why: 'A story branch is recorded but the clone is missing.' };
    }
    if (repo.currentBranch !== repo.featureBranch) {
      return {
        step: 'wrong-branch', title: `Put ${repo.name} back on the story branch`, actor: repo.dirty ? 'user' : 'auto-developer', skill: 'bitbucket', repository: repo.name,
        command: repo.dirty ? `autodev repo status --repo ${repo.name}` : `autodev repo prepare --story ${story} --repo ${repo.name}`,
        why: repo.dirty
          ? `The clone is on "${repo.currentBranch}", not "${repo.featureBranch}", and has uncommitted changes. A person decides what happens to them; work is never moved between branches automatically.`
          : `The clone is on "${repo.currentBranch}", not "${repo.featureBranch}". Preparing it again switches back to the story branch and keeps what was recorded.`,
      };
    }
  }
  for (const repo of active) {
    if (repo.changedFiles === 0 && !repo.dirty) {
      return {
        step: 'implement', title: `Implement the plan in ${repo.name}`, actor: 'auto-developer', skill: 'java-spring', repository: repo.name,
        command: `autodev context --story ${story} --task implement --repo ${repo.name}`,
        why: 'The plan is ready and this repository has no changes yet.',
        details: [
          ...plan.shouldFix.map((finding) => `Accepted with the plan, keep in mind: ${finding}`),
          `If the plan needs no change in ${repo.name} after all: autodev repo release --story ${story} --repo ${repo.name}`,
        ],
      };
    }
  }
  for (const repo of active) {
    const blockers = repo.dirty ? repo.worktreeBlockers : repo.headBlockers;
    const step = gateStep(facts, repo, blockers);
    if (step) return step;
    if (repo.dirty) {
      return { step: 'commit', title: `Commit the change in ${repo.name}`, actor: 'auto-developer', skill: 'bitbucket', repository: repo.name, command: `autodev repo commit --story ${story} --repo ${repo.name} --message "${story}: <what and why>"`, why: 'Tests and both reviews pass for exactly this code.' };
    }
  }
  for (const repo of active) {
    const asked = waiting('bitbucket.createPullRequest', repo.name);
    if (asked && asked.status === 'pending') {
      return {
        step: 'wait-for-approval', title: `Wait for the user to approve the pull request for ${repo.name}`, actor: 'user', skill: 'bitbucket', repository: repo.name,
        command: `autodev approvals review ${asked.id}`,
        why: 'The pull request has been requested and waits for the user, who approves it in their own terminal. Tell them, and stop until they have. Do not request it again.',
      };
    }
    return {
      step: 'open-pull-request', title: `Open the pull request for ${repo.name}`, actor: 'auto-developer', skill: 'bitbucket', repository: repo.name,
      command: asked ? `autodev pr create --story ${story} --repo ${repo.name} --approval ${asked.id}` : `autodev pr create --story ${story} --repo ${repo.name} --risks "…" --dependencies "…"`,
      why: asked ? 'The user approved this pull request. Run the command as written: the risks and dependencies text given the first time is reused.' : 'The change is committed and every gate matches the commit. This usually needs the user\'s approval (APPROVAL_REQUIRED).',
    };
  }
  if (!facts.learningChecked) {
    return {
      step: 'capture-learnings', title: 'Look for what this story should teach the project', actor: 'auto-developer', skill: 'learning-management', repository: null,
      command: `autodev learn suggest --story ${story}`,
      why: 'Every story ends with this check. It lists what went wrong on the way (plan findings, gates that failed) and what keeps recurring across stories, so that a rule can be saved for later stories.',
      details: [
        'Also propose a rule for any correction the user gave you during this story that will apply again.',
        'File each rule where it belongs: --scope project, --scope skill, or --scope agent for a rule about how an agent should work in any project.',
        'Say which saved rules helped on this story and which it showed to be wrong: autodev learn feedback (the learning-management skill explains it).',
        'If autodev learn review shows a learnings file with rules that say the same thing, merge them: autodev learn merge.',
      ],
    };
  }
  return {
    step: 'report', title: 'Report to the user', actor: 'auto-developer', skill: null, repository: null, command: `autodev run show --story ${story}`,
    why: 'Every repository this story changes has a pull request.',
    details: [
      'Report the pull request links, what was tested stage by stage, the review outcome, risks and anything left open.',
      ...(facts.pendingApprovals ?? []).map((approval) => `Waiting for the user: ${approval.summary} (autodev approvals review ${approval.id})`),
    ],
  };
}

/**
 * Where a story stands, as a short list for a status line.
 * @param {StoryFacts} facts
 */
export function progress(facts) {
  const { plan } = facts;
  return {
    story: facts.storyRead ? 'read' : 'not read',
    plan: !plan.exists ? 'none' : plan.stale ? 'changed since evaluation' : !plan.evaluated ? 'not evaluated' : String(plan.verdict),
    repositories: facts.repos.filter((repo) => repo.prepared).map((repo) => ({
      name: repo.name,
      changedFiles: repo.changedFiles,
      uncommitted: repo.dirty,
      gatesOutstanding: (repo.dirty ? repo.worktreeBlockers : repo.headBlockers).map((blocker) => blocker.gate),
      pullRequest: repo.pr?.url ?? (repo.pr ? 'pushed, to be opened manually' : null),
    })),
  };
}
