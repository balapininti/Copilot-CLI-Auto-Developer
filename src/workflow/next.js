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

import { firstOpenSlice } from './slices.js';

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
 * @property {{ url?: string | null, created?: boolean, approvalId?: string | null } | null} pr
 *
 * @typedef {object} StoryFacts
 * @property {string} storyId
 * @property {boolean} storyRead
 * @property {string[]} storyGaps
 * @property {string[]} projectRepositories
 * @property {boolean} [defect]
 * @property {boolean} [notADefect] the user agreed that the reported behaviour is intended
 * @property {boolean} [database] the project has a database that can be read
 * @property {'none' | 'unseen' | 'settled'} [images] pictures in the ticket: not opened yet, or opened or left closed for a stated reason
 * @property {string[]} [imagesNotSeen] pictures nobody has looked at, each with the reason
 * @property {boolean} planRequired
 * @property {{ exists: boolean, evaluated: boolean, stale: boolean, verdict: string | null, rounds: number, readyPasses?: number, passesRequired?: number, maxRounds?: number, confirmRequired?: boolean, confirmed?: boolean, blocking: string[], shouldFix: string[] }} plan
 * @property {RepoFacts[]} repos
 * @property {string | null} [planHash]
 * @property {boolean} [clarified] false: nothing recorded yet about what is unclear in the story
 * @property {'needed' | 'recorded' | 'not-applicable'} [reproduction] whether a defect still has to be shown by a failing test
 * @property {Array<{ number: number, repositories: string[], what: string, done: boolean }>} [slices]
 * @property {{ planReviewer?: string | null, planConfirmer?: string | null, codeReviewer?: string | null }} [models]
 * @property {(action: string) => boolean} [canAskHere] whether the user can decide this kind of approval in the running session
 * @property {boolean} [learningChecked] the learning check has been run for this story
 * @property {Array<{ id: string, action: string, summary: string }>} [pendingApprovals] requests waiting for a person
 * @property {Array<{ id: string, action: string, summary: string, status: string, storyId?: string | null, planHash?: string | null, repositories?: string[] | null }>} [approvals] requests that are pending, or approved and not yet used
 * @property {boolean} [legacyEnabled]
 * @property {{ of: string, compared: boolean } | null} [replay] a finished ticket worked again, to compare with what was shipped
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
 * @property {string} [model] the model to start the reviewer with, when the project names one
 * @property {boolean} [asksUser] running the command puts a decision in front of the user
 */

const GATE_ORDER = ['tests', 'automated-review', 'independent-review'];
const MAX_GATE_FAILURES = 4;

const ASK_ONCE = 'Ask everything in one message: number the questions, and give each the answer you would assume, so that the user can reply "1 yes, 2 no, …". Leave out what the ticket and the code answer.';

/**
 * What else is missing, to be asked in the same message as the rest.
 * @param {StoryFacts} facts
 */
const otherGaps = (facts) => facts.storyGaps.filter((gap) => !/acceptance criteria/.test(gap)).map((gap) => `Also ask: ${gap}.`);

/** @param {string | null | undefined} model */
const withModel = (model) => (model ? { model } : {});

/**
 * How the user decides a pending approval: at a prompt here, or in their own terminal.
 * @param {StoryFacts} facts
 * @param {{ id: string, action: string }} approval
 * @returns {{ actor: 'auto-developer' | 'user', command: string, asksUser: true, how: string }}
 */
function decide(facts, approval) {
  return facts.canAskHere?.(approval.action)
    ? { actor: 'auto-developer', command: `autodev approvals confirm ${approval.id}`, asksUser: true, how: 'Show the user what they would be approving, then run this command on its own: Copilot asks them for the decision. If they decline, do not run it again; ask what should change.' }
    : { actor: 'user', command: `autodev approvals review ${approval.id}`, asksUser: true, how: 'The user decides it in their own terminal. Tell them, and stop until they have.' };
}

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
    ...withModel(facts.models?.codeReviewer),
  };
}

/**
 * The approval that covers the pull requests of several repositories, when it fits the ones that are still open:
 * it names them all, and any other it names was opened on it.
 * @param {StoryFacts} facts
 * @param {RepoFacts[]} active
 */
function sharedApproval(facts, active) {
  return [...(facts.approvals ?? [])].reverse().find((approval) => approval.action === 'bitbucket.createPullRequest' && approval.storyId === facts.storyId && approval.repositories
    && active.every((repo) => approval.repositories?.includes(repo.name))
    && approval.repositories.every((name) => active.some((repo) => repo.name === name) || facts.repos.find((repo) => repo.name === name)?.pr?.approvalId === approval.id));
}

/** Steps that would ask somebody, or send something. A replay ends where the first of them would come. */
const AFTER_THE_WORK = new Set(['not-a-defect', 'open-pull-request', 'wait-for-approval', 'capture-learnings', 'report']);

/**
 * The same workflow for a replay: nobody is asked, the answer is not looked at, and it ends with the comparison.
 * @param {StoryFacts} facts
 * @param {Step} step
 * @returns {Step}
 */
function forReplay(facts, step) {
  const story = facts.storyId;
  const of = facts.replay?.of;
  if (facts.replay?.compared) {
    return {
      step: 'report-replay', title: 'Show the user the comparison', actor: 'auto-developer', skill: 'replay', repository: null, command: `autodev replay compare --story ${story}`,
      why: 'The replay has been compared with what was shipped, and is closed. The command shows the stored result.',
      details: ['Read both patches it names, and tell the user where they behave differently, criterion by criterion. Do not call the replay right because it is yours.', `Ask for their verdict and record it: autodev replay verdict --story ${story} --verdict same|better|worse|wrong --notes "…"`],
    };
  }
  if (AFTER_THE_WORK.has(step.step)) {
    return {
      step: 'compare-replay', title: 'Compare the replay with what was shipped', actor: 'auto-developer', skill: 'replay', repository: null, command: `autodev replay compare --story ${story}`,
      why: 'The work is done, and nothing of a replay is pushed or put on the ticket. Comparing shows what was shipped and closes the replay, so change nothing more after it.',
    };
  }
  const apart = `This is a replay of ${of}. Read and change code only in the replay's folder. The project's clone, the ticket, its comments and its pull request hold the answer: do not open them.`;
  if (step.step === 'draft-acceptance-criteria' || step.step === 'clarify-story') {
    return {
      ...step, title: step.step === 'clarify-story' ? 'Settle what is unclear by assumption' : 'Work out the acceptance criteria', why: 'Nobody is asked in a replay. Decide what you would have asked, take the answer you would have assumed, and record it as an assumption; the comparison shows whether it held.',
      details: [apart, ...(step.details ?? []).filter((line) => !/repo refresh|[Aa]sk the user|Ask in the session|Ask everything/.test(line)), ...(step.step === 'clarify-story' ? ['In the answers file, begin each answer with "ASSUMED: ".'] : [])],
    };
  }
  if (step.step === 'prepare-repositories') return { ...step, command: `autodev replay start --story ${of} --repo ${step.repository ?? '<name>'}`, details: [apart] };
  const stuck = step.actor === 'user' ? [`Or end the replay here: autodev replay compare --story ${story} --reason "why it stops"`] : [];
  return { ...step, details: [apart, ...(step.details ?? []), ...stuck] };
}

/**
 * @param {StoryFacts} facts
 * @returns {Step}
 */
export function nextStep(facts) {
  const step = decideStep(facts);
  return facts.replay ? forReplay(facts, step) : step;
}

/**
 * @param {StoryFacts} facts
 * @returns {Step}
 */
function decideStep(facts) {
  const story = facts.storyId;
  if (!facts.storyRead) {
    return { step: 'read-story', title: 'Read the story', actor: 'auto-developer', skill: 'agility', repository: null, command: `autodev agility story ${story}`, why: 'Nothing is recorded for this story yet. Everything else depends on its acceptance criteria and release branch.' };
  }
  const waiting = (/** @type {string} */ action) =>
    // The newest: one the user declined stays pending, and the revised request comes after it.
    [...(facts.approvals ?? [])].reverse().find((approval) => approval.action === action
      && (approval.storyId ? approval.storyId === story : approval.summary.includes(story))
      && (!approval.planHash || !facts.planHash || approval.planHash === facts.planHash));
  // The newer of the two proposals counts: one the user turned down stays pending.
  const newest = [...(facts.approvals ?? [])].reverse().find((approval) => approval.storyId === story && ['story.notADefect', 'story.acceptanceCriteria'].includes(approval.action));
  if (facts.notADefect && newest?.action !== 'story.acceptanceCriteria') {
    return {
      step: 'not-a-defect', title: 'Report that this is the intended behaviour', actor: 'auto-developer', skill: 'agility', repository: null, command: null,
      why: 'The user agreed that what the ticket reports is what should happen. No code is changed.',
      details: [`Offer to put the reason on the ticket: autodev agility comment ${story}`, 'The ticket\'s status is the user\'s decision.', `If the user changes their mind, propose what should happen: autodev story criteria --story ${story} --file <criteria.json>`],
    };
  }
  if (facts.images === 'unseen' && !facts.plan.exists) {
    const asked = waiting('agility.viewImages');
    if (asked && asked.status === 'pending') {
      const { how, ...way } = decide(facts, asked);
      return {
        step: 'approve-ticket-images', title: 'Ask the user whether you may open the ticket\'s pictures', ...way, skill: 'agility', repository: null, why: how,
        details: [`They say no, or describe the pictures instead: autodev agility images ${story} --reason "what they said"`],
      };
    }
    return {
      step: 'view-ticket-images', title: 'Look at the pictures in the ticket', actor: 'auto-developer', skill: 'agility', repository: null,
      command: `autodev agility images ${story}${asked ? ` --approval ${asked.id}` : ''}`,
      why: asked ? 'The user approved opening them. Run the command again to download them, then look at each one.' : 'The ticket has pictures, and what they show may be nowhere in its text. The user is asked first, because a picture can show personal data.',
    };
  }
  const notDefect = newest?.action === 'story.notADefect' ? newest : null;
  if (notDefect && !facts.plan.exists) {
    if (notDefect.status === 'pending') {
      const { how, ...way } = decide(facts, notDefect);
      return {
        step: 'approve-not-a-defect', title: 'Ask the user whether this is the intended behaviour', ...way, skill: 'agility', repository: null, why: `You proposed that this is not a defect. ${how}`,
        details: [`They disagree: ask what should happen, and propose it: autodev story criteria --story ${story} --file <criteria.json>`],
      };
    }
    return {
      step: 'record-not-a-defect', title: 'Record that this is the intended behaviour', actor: 'auto-developer', skill: 'agility', repository: null,
      command: `autodev story not-a-defect --story ${story} --file <reason.json> --approval ${notDefect.id}`, why: 'The user agreed. Run the command again with the same file to record it.',
    };
  }
  if (facts.storyGaps.some((gap) => /acceptance criteria/.test(gap))) {
    const asked = waiting('story.acceptanceCriteria');
    if (asked && asked.status === 'pending') {
      const { how, ...way } = decide(facts, asked);
      return { step: 'approve-acceptance-criteria', title: 'Have the user approve the acceptance criteria', ...way, skill: 'agility', repository: null, why: `Acceptance criteria are proposed and wait for the user. ${how}` };
    }
    return {
      step: 'draft-acceptance-criteria', title: 'Work out the acceptance criteria and have the user approve them', actor: 'auto-developer', skill: 'agility', repository: null,
      command: `autodev story criteria --story ${story} --file <criteria.json>${asked ? ` --approval ${asked.id}` : ''}`,
      why: asked ? 'The user approved these criteria. Run the command again with the same file to record them.' : 'The story has no acceptance criteria, so there is nothing to plan or test against. Work them out from the title, description, comments and the code as it is today; ask the user here about what the ticket leaves open; then propose them.',
      details: asked ? [] : [
        ...(facts.imagesNotSeen ?? []).map((item) => `Not seen: ${item}. If it may matter, ask the user to paste it here or describe it.`),
        'To read the code: autodev repo refresh, then look at what does this today.',
        ...(facts.database ? ['To see the records the ticket is about: autodev db2 describe, then autodev db2 query (skill db2). Compare one that is wrong with one that is right.'] : []),
        ...otherGaps(facts),
        ASK_ONCE,
        'Put the questions and answers in the same file, as "questions". Then nothing has to be asked again before the plan.',
        'Say for each criterion where it comes from (ticket, comment, code, data, document, user, assumption). An assumption is shown to the user as one.',
        ...(facts.defect ? [
          'This is a defect: for each criterion that changes something, say what happens today and what should happen. The code, now or in the past, does not show what is right; it may have been wrong from the start.',
          'Report anything else that looks wrong in "alsoSeen", and ask the user whether it belongs to this ticket.',
          `The evidence says it works as intended: autodev story not-a-defect --story ${story} --file <reason.json>`,
        ] : []),
      ],
    };
  }
  const prepared = facts.repos.filter((repo) => repo.prepared);
  if (prepared.length === 0 && facts.storyGaps.length > 0 && facts.clarified === false && !facts.plan.exists) {
    // Something has to be asked anyway, so everything is asked now and not once more after the branch exists.
    return {
      step: 'clarify-story', title: 'Ask the user everything the ticket leaves open, once', actor: 'auto-developer', skill: 'agility', repository: null,
      command: `autodev story clarify --story ${story} --answers <answers.json>`,
      why: `The work cannot start without the user: ${facts.storyGaps.join('; ')}. Read the story against the code first, so that whatever else is unclear is asked in the same message.`,
      details: ['To read the code before there is a story branch: autodev repo refresh', ...otherGaps(facts), ASK_ONCE],
    };
  }
  if (prepared.length === 0) {
    return {
      step: 'prepare-repositories', title: 'Decide which repositories are affected and prepare them', actor: 'auto-developer', skill: 'bitbucket', repository: null,
      command: `autodev repo prepare --story ${story} --repo <name>`,
      why: 'No repository has a story branch yet. Preparing one clones it and creates the feature branch from the release branch, so the plan can be written from the real code.',
      details: [`Repositories of this project: ${facts.projectRepositories.join(', ') || '(none configured)'}`, ...facts.storyGaps.map((gap) => (facts.clarified ? `Use what the user answered, or ask if they have not: ${gap}${/release branch/.test(gap) ? ' (--release-branch <name>)' : ''}` : `Ask the user first: ${gap}`))],
    };
  }

  const { plan } = facts;
  const planNote = facts.planRequired ? '' : ' (This project sets planReview to advisory: the step is expected but does not block a commit.)';
  if (!plan.exists && facts.clarified === false) {
    return {
      step: 'clarify-story', title: 'Settle what is unclear with the user before planning', actor: 'auto-developer', skill: 'agility', repository: null,
      command: `autodev story clarify --story ${story} --answers <answers.json>`,
      why: 'A question asked now costs a minute; found after the plan is evaluated or the code is written, it costs the work. Read the story against the code, and ask the user what could be understood in two ways.',
      details: [ASK_ONCE, `Nothing unclear: autodev story clarify --story ${story} --notes "what you checked and why nothing is unclear"`],
    };
  }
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
    const asked = waiting('plan.extendRounds');
    return {
      step: 'plan-disagreement', title: 'Take the plan to the user', actor: asked?.status === 'pending' ? decide(facts, asked).actor : 'user', skill: 'plan-review', repository: null, asksUser: true,
      command: asked ? (asked.status === 'approved' ? `autodev plan extend --story ${story} --approval ${asked.id}` : decide(facts, asked).command) : `autodev plan extend --story ${story}`,
      why: `The plan is still not ready after ${plan.rounds} evaluations. A person decides: allow more rounds (autodev plan extend asks them), change the story, or stop.`,
      details: plan.blocking,
    };
  }
  if (!plan.evaluated || plan.stale) {
    return {
      step: 'evaluate-plan', title: 'Hand the plan to the plan-reviewer agent', actor: 'plan-reviewer', skill: 'plan-review', repository: null,
      command: `autodev plan check --story ${story}`,
      why: `${plan.stale ? 'The plan changed after it was evaluated.' : 'The plan has not been evaluated.'} The author cannot evaluate its own plan.${planNote}`,
      ...withModel(facts.models?.planReviewer),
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
      ...withModel(facts.models?.planConfirmer ?? facts.models?.planReviewer),
      details: plan.shouldFix.length > 0 ? ['Do not edit the plan for the P2 findings now: an edit starts the evaluations again. They are accepted or sent back when the plan is confirmed.'] : [],
    };
  }
  if (plan.confirmRequired && !plan.confirmed) {
    const asked = waiting('plan.confirm');
    if (asked && asked.status === 'pending') {
      const { how, ...way } = decide(facts, asked);
      return {
        step: 'wait-for-plan-confirmation', title: 'Have the user confirm the plan', ...way, skill: 'plan-review', repository: null,
        why: `The plan is evaluated as ready. The user confirms it, seeing the plan and the P2 findings they would be accepting. ${how}`,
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
        command: repo.dirty ? `autodev repo status --story ${story} --repo ${repo.name}` : `autodev repo prepare --story ${story} --repo ${repo.name}`,
        why: repo.dirty
          ? `The clone is on "${repo.currentBranch}", not "${repo.featureBranch}", and has uncommitted changes. A person decides what happens to them; work is never moved between branches automatically.`
          : `The clone is on "${repo.currentBranch}", not "${repo.featureBranch}". Preparing it again switches back to the story branch and keeps what was recorded.`,
      };
    }
  }
  if (facts.reproduction === 'needed' && active.length > 0) {
    return {
      step: 'reproduce-defect', title: 'Show the defect with a failing test before fixing it', actor: 'auto-developer', skill: 'testing', repository: active.length === 1 ? active[0].name : null,
      command: `autodev test reproduce --story ${story} --repo ${active.length === 1 ? active[0].name : '<the repository with the defect>'}`,
      why: 'Write the test first and run it on the code as it is. A test that fails now and passes after the fix shows both that the cause was found and that it was fixed.',
      details: ['Change only test files until this is recorded.', `No test can show it: the same command with --reason "what was tried and why". The reviewer and the pull request show the reason.`],
    };
  }
  const slice = active.length > 0 ? firstOpenSlice(facts.slices ?? [], (name) => prepared.some((repo) => repo.name === name && (repo.released || repo.pr))) : null;
  const unprepared = slice?.repositories.find((name) => !prepared.some((repo) => repo.name === name));
  if (slice && unprepared) {
    return {
      step: 'prepare-repositories', title: `Prepare ${unprepared} for slice ${slice.number}`, actor: 'auto-developer', skill: 'bitbucket', repository: unprepared,
      command: `autodev repo prepare --story ${story} --repo ${unprepared}`, why: `Slice ${slice.number} of the plan changes ${unprepared}, which has no story branch yet.`,
    };
  }
  if (slice) {
    return {
      step: 'implement-slice', title: `Build slice ${slice.number}: ${slice.what}`.slice(0, 200), actor: 'auto-developer', skill: 'java-spring', repository: slice.repositories.length === 1 ? slice.repositories[0] : null,
      command: `autodev plan slice-done --story ${story} --slice ${slice.number}`,
      why: `The plan is built in slices, each working from end to end before the next is started. Write this one with its tests in ${slice.repositories.join(' and ')}, then run the command: it compiles and unit-tests them and records the slice.`,
      details: [`What it needs: autodev context --story ${story} --task implement`, ...plan.shouldFix.map((finding) => `Accepted with the plan, keep in mind: ${finding}`)],
    };
  }
  for (const repo of active) {
    if (repo.changedFiles === 0 && !repo.dirty) {
      return {
        step: 'implement', title: `Implement the plan in ${repo.name}`, actor: 'auto-developer', skill: 'java-spring', repository: repo.name,
        command: `autodev context --story ${story} --task implement --repo ${repo.name}`,
        why: 'The plan is ready and this repository has no changes yet.',
        details: [
          ...plan.shouldFix.map((finding) => `Accepted with the plan, keep in mind: ${finding}`),
          `If the plan needs no change in ${repo.name} after all: autodev repo release --story ${story} --repo ${repo.name} --reason "…"`,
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
  const shared = sharedApproval(facts, active);
  const alone = (/** @type {RepoFacts} */ repo) => [...(facts.approvals ?? [])].reverse().find((approval) => approval.action === 'bitbucket.createPullRequest' && !approval.repositories
    && approval.summary.endsWith(` for ${repo.name} (${story})`)); // the whole name: "orders" is not "orders-api"
  if (shared?.status === 'pending') {
    const { how, ...way } = decide(facts, shared);
    return {
      step: 'wait-for-approval', title: `Have the user approve the pull requests for ${shared.repositories?.join(', ')}`, ...way, skill: 'bitbucket', repository: null,
      why: `The pull requests have been requested together and wait for the user. ${how} Do not request them again.`,
    };
  }
  // One that was approved on its own, before the others were ready, is opened on that approval.
  if (shared || (active.length > 1 && !active.some((repo) => alone(repo)?.status === 'approved'))) {
    return {
      step: 'open-pull-request', title: `Open the pull requests for ${active.map((repo) => repo.name).join(', ')}`, actor: 'auto-developer', skill: 'bitbucket', repository: null,
      command: shared ? `autodev pr create --story ${story} --all --approval ${shared.id}` : `autodev pr create --story ${story} --all --file <texts.json>`,
      why: shared ? 'The user approved these pull requests. Run the command as written: the texts given the first time are reused, and one that is open already is left as it is.' : 'Every repository is committed and every gate matches its commit. They are asked for together, so that the user decides once.',
      details: shared ? [] : ['The file: { "<repository>": { "risks": "…", "dependencies": "…" } }, saying for each which of the others has to be merged or deployed first.'],
    };
  }
  for (const repo of [...active].sort((a, b) => Number(alone(b)?.status === 'approved') - Number(alone(a)?.status === 'approved'))) {
    const asked = alone(repo);
    if (asked && asked.status === 'pending') {
      const { how, ...way } = decide(facts, asked);
      return {
        step: 'wait-for-approval', title: `Have the user approve the pull request for ${repo.name}`, ...way, skill: 'bitbucket', repository: repo.name,
        why: `The pull request has been requested and waits for the user. ${how} Do not request it again.`,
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
      ...(facts.pendingApprovals ?? []).map((approval) => `Waiting for the user: ${approval.summary} (${decide(facts, approval).command})`),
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
