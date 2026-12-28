/**
 * Pull request creation, the last step of the ticket-to-PR workflow.
 *
 * Order of checks, none of which can be skipped by a caller:
 *   1. the work is committed on the story's feature branch
 *   2. tests, automated review and independent review all passed for exactly
 *      the committed code
 *   3. the project's createPR policy (approval of this exact PR content)
 *   4. only then: push the branch and open the PR
 *
 * Nothing here merges or deploys.
 */

import * as bitbucket from '../adapters/bitbucket/api.js';
import * as git from '../adapters/bitbucket/git.js';
import { Actions, enforcePolicy, restoreApproval } from '../core/approvals.js';
import { appendAudit } from '../core/audit.js';
import { createTransport } from '../core/auth.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { envValue } from '../core/manifest.js';
import { redactString } from '../core/redact.js';
import { repoPathFor } from './repo-path.js';
import { checkPlan, planReviewRequired, planSettings } from './plan.js';
import { addHistory, checkGates, loadRun, repoState, updateRun } from './run-store.js';

/**
 * @param {Record<string, any>} run
 * @param {string} repoName
 * @param {Awaited<ReturnType<typeof git.diffAgainstBase>>} diff
 * @param {{ risks?: string | null, dependencies?: string | null }} notes
 */
export function buildDescription(run, repoName, diff, notes) {
  const story = run.story ?? {};
  const state = run.repos[repoName];
  const tests = state.gates.tests?.summary ?? {};
  const review = state.gates['independent-review']?.summary ?? {};
  const automated = state.gates['automated-review']?.summary ?? {};
  const otherRepos = Object.keys(run.repos).filter((name) => name !== repoName);
  const lines = [
    `## ${run.storyId}: ${story.title ?? ''}`.trim(),
    story.url ? `Story: ${story.url}` : `Story: ${run.storyId}`,
    '',
    '### Changes in this repository',
    `${diff.totals.files} file(s), +${diff.totals.added} / -${diff.totals.deleted} against \`${state.baseBranch}\`.`,
    ...diff.files.slice(0, 40).map((file) => `- \`${file.path}\` (+${file.added ?? 'bin'} / -${file.deleted ?? 'bin'})`),
    diff.files.length > 40 ? `- … and ${diff.files.length - 40} more` : '',
    '',
    '### Test evidence',
    ...(Array.isArray(tests.stages) && tests.stages.length > 0
      ? tests.stages.map((/** @type {any} */ stage) => `- ${stage.stage}: ${stage.status}${stage.junit ? ` (${stage.junit.tests} tests, ${stage.junit.failures + stage.junit.errors} failed, ${stage.junit.skipped} skipped)` : ''}`)
      : ['- No stage results recorded.']),
    ...(run.reproduction ? [run.reproduction.reproduced ? `- Defect reproduced before the fix: a ${run.reproduction.stage} test failed on the original code (${run.reproduction.repository}).` : `- Defect not reproduced by a test: ${run.reproduction.reason}`] : []),
    '',
    '### Review',
    `- Automated checks: ${automated.counts ? `${automated.counts.blocker} blocker, ${automated.counts.major} major, ${automated.counts.minor} minor` : 'not recorded'}`,
    `- Independent review: ${review.verdict ?? 'not recorded'}${review.reviewer ? ` by ${review.reviewer}` : ''}${review.notes ? ` – ${review.notes}` : ''}`,
    '',
    '### Dependencies',
    notes.dependencies ? notes.dependencies : otherRepos.length > 0 ? `Related changes for this story in: ${otherRepos.join(', ')}.` : 'None identified.',
    ...(story.dependencies?.upstream?.length ? [`Upstream stories: ${story.dependencies.upstream.join(', ')}`] : []),
    '',
    '### Risks',
    notes.risks ? notes.risks : 'None recorded.',
    '',
    '_Prepared by the auto-developer agent. Not merged or deployed automatically._',
  ];
  return redactString(lines.filter((line) => line !== undefined).join('\n'), { pii: true });
}

/**
 * @typedef {{ projectId: string, manifest: Record<string, any>, projectDir: string, storyId: string, repoName: string, approvalId?: string | null, dryRun?: boolean, risks?: string | null, dependencies?: string | null, title?: string | null, logger?: import('../core/logger.js').Logger, env?: NodeJS.ProcessEnv }} PullRequestInput
 * @typedef {{ input: PullRequestInput, repo: Record<string, any>, repoPath: string, headSha: string, payload: Record<string, any> }} Prepared
 */

/**
 * Check that the repository is ready for a pull request and work out exactly what would be sent.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {PullRequestInput} input
 * @returns {Promise<Prepared>}
 */
async function preparePullRequest(workspace, input) {
  const { manifest, projectId, storyId, repoName } = input;
  const repo = manifest.repositories.find((/** @type {any} */ candidate) => candidate.name === repoName);
  if (!repo) {
    throw new AutoDevError(ErrorCodes.PROJECT_SCOPE_VIOLATION, `Repository "${repoName}" is not part of project "${projectId}".`);
  }
  const run = loadRun(workspace, projectId, storyId);
  if (run.replay) throw new AutoDevError(ErrorCodes.POLICY_PROHIBITED, `${storyId} is a replay of ${run.replay.of}. Nothing of a replay is pushed. Compare it with what was shipped: autodev replay compare --story ${storyId}`);
  const repoPath = repoPathFor(input.projectDir, repo, run);
  const state = run.repos[repoName];
  if (!state?.featureBranch || !state.baseBranch) {
    throw new AutoDevError(ErrorCodes.GATE_FAILED, `No feature branch has been prepared for ${repoName} on story ${storyId}. Run: autodev repo prepare`);
  }

  // The text given with the first request is kept, so that asking again after the approval sends exactly what was approved.
  const kept = state.prText ?? {};
  const given = { risks: input.risks ?? null, dependencies: input.dependencies ?? null, title: input.title ?? null };
  input = { ...input, risks: given.risks ?? kept.risks ?? null, dependencies: given.dependencies ?? kept.dependencies ?? null, title: given.title ?? kept.title ?? null };
  // Kept only when a request is being made, never when an approval is being used: that call must not change what later calls send.
  if (!input.dryRun && !input.approvalId && (given.risks || given.dependencies || given.title)) {
    await updateRun(workspace, projectId, storyId, (current) => {
      repoState(current, repoName).prText = { risks: input.risks, dependencies: input.dependencies, title: input.title };
    });
  }

  const status = await git.inspectRepo(repoPath);
  if (!status.isRepo) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No clone of "${repoName}" exists.`);
  if (status.currentBranch !== state.featureBranch) {
    throw new AutoDevError(ErrorCodes.GATE_FAILED, `"${repoName}" is on branch "${status.currentBranch}", not the story branch "${state.featureBranch}".`);
  }
  if (status.dirty) {
    throw new AutoDevError(ErrorCodes.GATE_FAILED, `"${repoName}" has uncommitted changes. Commit them (autodev repo commit) so the PR contains exactly what was tested.`, {
      details: { changes: status.changes },
    });
  }
  if (git.isProtectedBranch(state.featureBranch, manifest.branching.protected)) {
    throw new AutoDevError(ErrorCodes.POLICY_PROHIBITED, `"${state.featureBranch}" is a protected branch.`);
  }

  const treeId = await git.headTreeId(repoPath);
  const codeGates = checkGates(run, repoName, treeId);
  const planBlockers = planReviewRequired(manifest) ? checkPlan(run, planSettings(manifest)).blockers : [];
  const gates = { ok: codeGates.ok && planBlockers.length === 0, blockers: [...planBlockers, ...codeGates.blockers] };
  if (!gates.ok) {
    await appendAudit(workspace, projectId, {
      action: 'bitbucket.pr.blocked',
      outcome: 'denied',
      details: { storyId, repository: repoName, blockers: gates.blockers },
    });
    throw new AutoDevError(ErrorCodes.GATE_FAILED, 'The pull request is blocked: required checks have not passed for the committed code.', {
      details: { repository: repoName, blockers: gates.blockers },
    });
  }

  const diff = await git.diffAgainstBase(repoPath, state.baseBranch);
  if (diff.totals.files === 0) {
    throw new AutoDevError(ErrorCodes.GATE_FAILED, `"${repoName}" has no changes against ${state.baseBranch}; there is nothing to open a PR for.`);
  }
  const title = redactString(input.title ?? `${storyId}: ${run.story?.title ?? 'changes'}`, { pii: true }).slice(0, 200);
  const payload = {
    repository: repoName,
    sourceBranch: state.featureBranch,
    targetBranch: state.baseBranch,
    // Shown to the approver: whether the base came from the story or was named by hand.
    targetBranchSource: state.baseBranchSource ?? 'story',
    headSha: String(status.headSha),
    title,
    description: buildDescription(run, repoName, diff, input),
  };

  return { input, repo, repoPath, headSha: String(status.headSha), payload };
}

/** @param {Prepared} prepared */
const summaryOf = ({ payload, input }) => `Push ${payload.sourceBranch} and open a pull request into ${payload.targetBranch} for ${payload.repository} (${input.storyId})`;

/**
 * Push the branch and open the pull request that was approved. Throws when either did not happen.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Prepared} prepared
 * @param {string | null} approvalId
 */
async function openPullRequest(workspace, prepared, approvalId) {
  const { input, repo, repoPath, headSha, payload } = prepared;
  const { manifest, projectId, storyId, repoName } = input;
  // What is pushed is the commit that was checked and approved, not whatever the branch points at by now.
  const now = await git.inspectRepo(repoPath);
  if (now.headSha !== headSha || now.currentBranch !== payload.sourceBranch) {
    throw new AutoDevError(ErrorCodes.GATE_FAILED, `"${repoName}" changed while the pull request was being opened. It was not pushed; run the gates for the current code and request the pull request again.`);
  }
  await git.pushBranch({
    repoPath, name: repoName, branch: payload.sourceBranch, protectedBranches: manifest.branching.protected,
    approvedUrl: git.approvedRepoUrl(manifest, repo, input.env),
  });

  /** @type {Record<string, any>} */
  let pr;
  try {
    const transport = await createTransport('bitbucket', manifest, { projectId, logger: input.logger, env: input.env });
    try {
      pr = await bitbucket.createPullRequest(transport, manifest, repo, /** @type {any} */ (payload));
    } finally {
      await transport.close();
    }
  } catch (error) {
    if (!(error instanceof AutoDevError) || (error.code !== ErrorCodes.AUTH_REQUIRED && error.code !== ErrorCodes.NOT_CONFIGURED)) {
      throw error;
    }
    // Without an API token the branch is pushed and the user opens the PR themselves.
    const baseUrl = envValue(manifest.bitbucket.baseUrlEnv, input.env);
    pr = {
      created: false,
      id: null,
      url: null,
      manualUrl: baseUrl && manifest.bitbucket.flavor && manifest.bitbucket.projectKey ? bitbucket.manualPullRequestUrl(manifest, repo, baseUrl, /** @type {any} */ (payload)) : null,
      reason: `The branch was pushed, but the PR could not be created through the API (${error.code}). Open it with the link, using the prepared title and description.`,
      title: payload.title,
      description: payload.description,
    };
  }

  await updateRun(workspace, projectId, storyId, (current) => {
    repoState(current, repoName).pr = { id: pr.id, url: pr.url ?? pr.manualUrl ?? null, created: pr.created, at: new Date().toISOString(), headSha, approvalId };
    addHistory(current, 'pr', { repo: repoName, id: pr.id, created: pr.created });
  });
  await appendAudit(workspace, projectId, {
    action: 'bitbucket.pr.created',
    outcome: pr.id ? 'success' : 'info',
    details: { storyId, repository: repoName, prId: pr.id, url: pr.url ?? pr.manualUrl ?? null, approvalId, headSha },
  });
  return { ...pr, repository: repoName, sourceBranch: payload.sourceBranch, targetBranch: payload.targetBranch, approvalId };
}

/**
 * When the push or the pull request did not happen, the approval covers the same content and can be used again.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId @param {string | null} approvalId @param {unknown} error
 */
const giveBack = (workspace, projectId, approvalId, error) => restoreApproval(workspace, { projectId, id: approvalId, reason: `not opened: ${/** @type {Error} */ (error).message}` }).catch(() => false);

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {PullRequestInput} input
 * @returns {Promise<Record<string, any>>}
 */
export async function createPullRequest(workspace, input) {
  const prepared = await preparePullRequest(workspace, input);
  const gate = await enforcePolicy(workspace, {
    projectId: input.projectId, action: Actions.CREATE_PR, policy: input.manifest.policies.createPR,
    summary: summaryOf(prepared), payload: prepared.payload, approvalId: input.approvalId, dryRun: input.dryRun,
  });
  if (!gate.proceed) return { dryRun: true, wouldCreate: prepared.payload };
  try {
    return await openPullRequest(workspace, prepared, gate.approvalId);
  } catch (error) {
    await giveBack(workspace, input.projectId, gate.approvalId, error);
    throw error;
  }
}

/** Every field that is sent, as text: the approval is bound to what the person read. @param {Record<string, any>} payload */
const asText = (payload) => [
  `${payload.title}`, `${payload.sourceBranch} -> ${payload.targetBranch} (target branch from: ${payload.targetBranchSource})`, `commit ${payload.headSha}`, '', payload.description,
].join('\n');

/**
 * Open the pull requests of every repository the story changes, on one approval that lists them all.
 *
 * If one cannot be opened, those before it stay open and the approval is given back: running the command again
 * with it opens the rest, and only as long as nothing in any of them has changed.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Omit<PullRequestInput, 'repoName' | 'title'> & { texts?: Record<string, { risks?: string, dependencies?: string, title?: string }> }} input
 * @returns {Promise<Record<string, any>>}
 */
export async function createPullRequests(workspace, input) {
  const { projectId, storyId, manifest, texts = {}, ...rest } = input;
  const run = loadRun(workspace, projectId, storyId);
  const covered = (/** @type {any} */ state) => Boolean(input.approvalId && state.pr?.approvalId === input.approvalId);
  const names = Object.keys(run.repos).filter((name) => {
    const state = run.repos[name];
    return state.featureBranch && !state.released && (!state.pr || covered(state));
  }).sort();
  if (names.every((name) => run.repos[name].pr)) throw new AutoDevError(ErrorCodes.NOT_FOUND, `${storyId} has no repository that still needs a pull request.`);
  const unknown = Object.keys(texts).filter((name) => !names.includes(name));
  if (unknown.length > 0) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `The file names repositories that get no pull request: ${unknown.join(', ')}. Those that do: ${names.join(', ')}.`);

  // Every repository is checked before anyone is asked, so that nobody approves a set that cannot be opened.
  /** @type {Prepared[]} */
  const all = [];
  for (const repoName of names) {
    all.push(await preparePullRequest(workspace, {
      ...rest, projectId, storyId, manifest, repoName, risks: texts[repoName]?.risks ?? input.risks, dependencies: texts[repoName]?.dependencies ?? input.dependencies, title: texts[repoName]?.title ?? null,
    }));
  }
  const gate = await enforcePolicy(workspace, {
    projectId, action: Actions.CREATE_PR, policy: manifest.policies.createPR,
    summary: `Push and open ${all.length} pull request${all.length === 1 ? '' : 's'} for ${storyId}: ${names.join(', ')}`,
    payload: {
      storyId, repositories: names,
      overview: `\n${all.map(({ payload }) => `- ${payload.repository}: ${payload.sourceBranch} -> ${payload.targetBranch}, commit ${payload.headSha.slice(0, 12)}, "${payload.title}"`).join('\n')}`,
      ...Object.fromEntries(all.map(({ payload }) => [`pull request for ${payload.repository}`, asText(payload)])),
    },
    approvalId: input.approvalId, dryRun: input.dryRun,
  });
  if (!gate.proceed) return { dryRun: true, wouldCreate: all.map((entry) => entry.payload) };

  /** @type {Array<Record<string, any>>} */
  const opened = [];
  for (const prepared of all) {
    const existing = run.repos[prepared.input.repoName].pr;
    if (existing) {
      opened.push({ repository: prepared.input.repoName, id: existing.id, url: existing.url, created: existing.created, note: 'Opened earlier on this approval.' });
      continue;
    }
    try {
      opened.push(await openPullRequest(workspace, prepared, gate.approvalId));
    } catch (error) {
      await giveBack(workspace, projectId, gate.approvalId, error);
      const cause = error instanceof AutoDevError ? error : new AutoDevError(ErrorCodes.INTERNAL, /** @type {Error} */ (error).message);
      const waiting = names.filter((name) => !opened.some((entry) => entry.repository === name));
      throw new AutoDevError(cause.code, `The pull request for ${prepared.input.repoName} was not opened: ${cause.message}${opened.length > 0 ? ` Already open: ${opened.map((entry) => entry.repository).join(', ')}.` : ''}`, {
        retryable: cause.retryable,
        details: { ...cause.details, opened, notOpened: waiting, ...(gate.approvalId ? { next: `When the cause is gone, the same approval opens the rest: autodev pr create --story ${storyId} --all --approval ${gate.approvalId}` } : {}) },
      });
    }
  }
  return { storyId, pullRequests: opened, approvalId: gate.approvalId };
}
