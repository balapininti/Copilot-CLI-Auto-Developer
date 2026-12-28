/**
 * Working a finished ticket again, to see whether the result can be trusted.
 *
 * A replay starts from the code as it was before the team's change and goes
 * through the same steps up to the commit. It works in a repository of its own
 * that holds no later history and has no remote, so the answer is not in it and
 * nothing can be pushed from it. Nobody is asked for approvals on the way: what
 * the agent would have asked, it answers with its best assumption and says so.
 * Then the result is compared with what was shipped.
 *
 *   projects/<id>/repos/.replays/<replay>/<repo>   the code
 *   state/runs/<project>/<replay>.json             the story's state, like any other
 *   state/replays/<project>/<replay>.json          which commits were shipped; a session cannot read it
 *   state/replays/<project>/results/<replay>-<n>.json
 */

import fs from 'node:fs';
import path from 'node:path';

import * as git from '../adapters/bitbucket/git.js';
import { isTestFile } from '../adapters/review/checks.js';
import { runStages } from '../adapters/testing/runner.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { labelsKey } from '../core/identifiers.js';
import { redactString } from '../core/redact.js';
import { atomicWriteFile, atomicWriteJson, ensureDir, readJson, resolveInside, safeId } from '../core/state-store.js';
import { stateDirFor } from '../core/workspace.js';
import { repoPathFor } from './repo-path.js';
import { addHistory, checkGates, loadRun, repoState, updateRun } from './run-store.js';

const SUFFIX = '-REPLAY';
const BASE = 'replay-base';
export const REPLAY_VERDICTS = Object.freeze(['same', 'better', 'worse', 'wrong']);

/** @param {string} storyId */
export const replayIdOf = (storyId) => (storyId.endsWith(SUFFIX) ? storyId : `${storyId}${SUFFIX}`);

/** @param {import('../core/workspace.js').Workspace} workspace @param {string} projectId @param {string} replayId */
const shippedFile = (workspace, projectId, replayId) => path.join(stateDirFor(workspace, 'replays', projectId), `${safeId(replayId, 'story id')}.json`);
/** @param {import('../core/workspace.js').Workspace} workspace @param {string} projectId */
const resultsDir = (workspace, projectId) => path.join(stateDirFor(workspace, 'replays', projectId), 'results');

/** @param {Record<string, any>} repo @param {string} replayId */
function replayFolder(repo, replayId) {
  const parts = String(repo.localPath).split(/[\\/]+/).filter((part) => part && part !== '.');
  return [...parts.slice(0, -1), '.replays', replayId, repo.name].join('/');
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId @param {string} replayId
 */
function loadReplay(workspace, projectId, replayId) {
  const run = loadRun(workspace, projectId, replayId);
  if (!run.replay) throw new AutoDevError(ErrorCodes.NOT_FOUND, `${replayId} is not a replay. Start one: autodev replay start --story <S-01234> --repo <name>`);
  return run;
}

/**
 * Which commits the team shipped: named by the user, or found by the ticket number.
 * @param {string} mainPath
 * @param {{ storyId: string, branch: string | null, shipped?: string | null, base?: string | null }} given
 */
async function findShipped(mainPath, given) {
  if (given.shipped) {
    const shipped = await git.commitOf(mainPath, given.shipped);
    const base = shipped ? await git.commitOf(mainPath, given.base ?? `${shipped}^1`) : null;
    if (!shipped || !base) throw new AutoDevError(ErrorCodes.NOT_FOUND, `The repository has no commit ${shipped ? given.base ?? 'before the shipped one' : given.shipped}.`);
    if (base === shipped || !(await git.isAncestor(mainPath, base, shipped))) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, '--base is a commit before --shipped: the code as it was before the work began.');
    return { shipped, base };
  }
  if (!given.branch) throw new AutoDevError(ErrorCodes.BRANCH_MISSING, 'The ticket names no release branch. Give the one it was merged into (--release-branch), or the commit itself (--shipped).');
  const found = await git.commitsNaming(mainPath, given.branch, given.storyId);
  if (found.length === 0) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No commit on "${given.branch}" names ${given.storyId}. Ask the user for the merge commit (--shipped <commit>), and for the commit before the work where that is not its first parent (--base <commit>).`);
  const inOneRun = found.every((commit, index) => index === found.length - 1 || commit.parent === found[index + 1].sha);
  if (!inOneRun) {
    throw new AutoDevError(ErrorCodes.CONFLICT, `${found.length} commits on "${given.branch}" name ${given.storyId}, with other work between them. Ask the user which one to compare with (--shipped <commit>).`, { details: { commits: found.slice(0, 20).map(({ sha, date }) => ({ commit: sha.slice(0, 12), date })) } });
  }
  const base = found[found.length - 1].parent;
  if (!base) throw new AutoDevError(ErrorCodes.UNSUPPORTED, 'The work begins with the first commit of the repository, so there is no code to start from.');
  return { shipped: found[0].sha, base };
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, dir: string, repo: Record<string, any>, story: Record<string, any>, shipped?: string | null, base?: string | null, releaseBranch?: string | null, dryRun?: boolean, env?: NodeJS.ProcessEnv }} input
 */
export async function startReplay(workspace, input) {
  const { projectId, manifest, dir, repo, story } = input;
  const replayId = replayIdOf(story.id);
  const existing = loadRun(workspace, projectId, replayId);
  if (existing.replay?.comparedAt) throw new AutoDevError(ErrorCodes.CONFLICT, `${replayId} has been compared already. To work it again: autodev replay remove --story ${replayId}. Its result is kept.`);
  if (existing.repos[repo.name]) throw new AutoDevError(ErrorCodes.CONFLICT, `${replayId} already has "${repo.name}". Go on with: autodev next --story ${replayId}`);
  const mainPath = resolveInside(dir, repo.localPath);
  const clone = await git.ensureClone({ repoPath: mainPath, url: git.approvedRepoUrl(manifest, repo, input.env), name: repo.name, dryRun: input.dryRun });
  if (clone.action === 'would-clone') return { dryRun: true, replayId, note: 'What was shipped can be looked up only after cloning.' };
  const found = await findShipped(mainPath, { storyId: story.id, branch: input.releaseBranch ?? story.releaseBranch ?? null, shipped: input.shipped, base: input.base });
  const shipped = await git.diffBetween(mainPath, found.base, found.shipped);
  if (shipped.files.length === 0) throw new AutoDevError(ErrorCodes.NOT_FOUND, `What was shipped changes nothing in "${repo.name}". Name another commit with --shipped.`);
  if (input.dryRun) return { dryRun: true, replayId, repository: repo.name, note: 'What was shipped was found.' };

  const relative = replayFolder(repo, replayId);
  const folder = resolveInside(dir, relative);
  const branch = `replay/${replayId}`;
  await git.createIsolatedClone({ mainPath, folder, name: repo.name, base: found.base, baseName: BASE, branch });
  const file = shippedFile(workspace, projectId, replayId);
  const known = readJson(file, /** @type {Record<string, any>} */ ({ repos: {} }));
  atomicWriteJson(file, { repos: { ...known.repos, [repo.name]: found } });
  await updateRun(workspace, projectId, replayId, (run) => {
    run.replay ??= { of: story.id, startedAt: new Date().toISOString() };
    // The comments are left out: they often say how it was solved. So are criteria worked out the first time.
    run.story ??= {
      id: replayId, title: story.title, url: null, status: null, releaseBranch: BASE, releaseBranchSource: 'replay', dependencies: null, fetchedAt: story.fetchedAt,
      acceptanceCriteria: story.acceptanceCriteria ? String(story.acceptanceCriteria).slice(0, 12_000) : null, acceptanceCriteriaSource: story.acceptanceCriteria ? 'ticket' : 'none',
      description: story.description ? String(story.description).slice(0, 12_000) : null, images: [], imagesKey: null, labelsKey: labelsKey(/** @type {any} */ (story)),
    };
    Object.assign(repoState(run, repo.name), { baseBranch: BASE, baseBranchSource: 'replay', featureBranch: branch, worktree: relative, released: false });
    addHistory(run, 'replay-prepared', { repo: repo.name });
  });
  return {
    replayId, repository: repo.name, folder,
    notes: [
      `Work in this folder only. The project's clone, the ticket and its pull request hold the answer: do not open them until the replay has been compared.`,
      ...(story.images?.length > 0 ? ['The ticket has pictures. A replay does not open them; say so if they matter.'] : []),
    ],
    next: `The change touched another repository too? Start it the same way first. Then: autodev next --story ${replayId}`,
  };
}

/**
 * Do the tests the team shipped pass on some code? Run together with a control, so that a failure of the
 * surroundings, or tests that pass on anything, are not read as an answer.
 * @param {{ replayPath: string, mainPath: string, found: { shipped: string, base: string }, tests: Array<{ path: string, removed: boolean }>, repo: Record<string, any>, timeoutMinutes: number }} input
 */
async function tryShippedTests(input) {
  const attempt = async (/** @type {string} */ codePath, /** @type {string} */ code) => {
    const folder = await git.checkoutWithFiles({ codePath, code, filesPath: input.mainPath, filesFrom: input.found.shipped, files: input.tests });
    try {
      const result = await runStages({ repoPath: folder, repo: input.repo, stages: ['compile', 'unit'], required: ['unit'], timeoutMinutes: input.timeoutMinutes });
      return { passed: result.passed, stages: result.results.map((stage) => `${stage.stage}: ${stage.status}`), outputTail: result.passed ? null : result.results.find((stage) => stage.status !== 'passed')?.runs?.at(-1)?.outputTail ?? null };
    } finally {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  };
  const head = String(await git.commitOf(input.replayPath, 'HEAD'));
  const mine = await attempt(input.replayPath, head);
  if (mine.passed) {
    const before = await attempt(input.mainPath, input.found.base);
    return before.passed
      ? { outcome: 'proves-nothing', meaning: 'The shipped tests pass, but they also pass on the code before the change, so they do not show it was made.', ...mine }
      : { outcome: 'passed', meaning: 'The tests the team shipped pass on the replayed code, and fail on the code before the change.', ...mine };
  }
  const theirs = await attempt(input.mainPath, input.found.shipped);
  return theirs.passed
    ? { outcome: 'failed', meaning: 'The tests the team shipped do not pass on the replayed code. That can be a wrong result, or only other names for new classes and methods: read the output.', ...mine }
    : { outcome: 'inconclusive', meaning: 'The shipped tests do not pass here on the shipped code either (missing dependencies or surroundings), so they say nothing about the replay.', stages: theirs.stages, outputTail: theirs.outputTail };
}

/** @param {Array<{ path: string }>} mine @param {Array<{ path: string }>} theirs */
function overlap(mine, theirs) {
  const a = new Set(mine.map((file) => file.path));
  const b = new Set(theirs.map((file) => file.path));
  return { both: [...a].filter((file) => b.has(file)).sort(), onlyShipped: [...b].filter((file) => !a.has(file)).sort(), onlyReplay: [...a].filter((file) => !b.has(file)).sort() };
}

/**
 * Compare a replay with what was shipped. After this the answer is known, so the replay is closed.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, dir: string, replayId: string, reason?: string | null, skipTests?: boolean, dryRun?: boolean }} input
 */
export async function compareReplay(workspace, input) {
  const { projectId, manifest, dir, replayId } = input;
  const run = loadReplay(workspace, projectId, replayId);
  if (run.replay.comparedAt) return { ...readJson(path.join(resultsDir(workspace, projectId), run.replay.result)), alreadyCompared: true };
  const reason = redactString(String(input.reason ?? '').replace(/\s+/g, ' ').trim(), { pii: true }).slice(0, 500);
  const { repos } = readJson(shippedFile(workspace, projectId, replayId), /** @type {Record<string, any>} */ ({ repos: {} }));
  const names = Object.keys(run.repos).filter((name) => repos[name] && manifest.repositories.some((/** @type {any} */ repo) => repo.name === name));
  /** @type {Record<string, any>} */
  const live = {};
  /** @type {string[]} */
  const open = [];
  for (const name of names) {
    const repo = manifest.repositories.find((/** @type {any} */ candidate) => candidate.name === name);
    const folder = repoPathFor(dir, repo, run);
    const state = await git.inspectRepo(folder);
    if (!state.isRepo) throw new AutoDevError(ErrorCodes.NOT_FOUND, `The replay's folder for "${name}" is gone. Remove the replay and start it again.`);
    const changed = (await git.diffAgainstBase(folder, BASE));
    const gates = changed.totals.files > 0 && !state.dirty ? checkGates(run, name, await git.headTreeId(folder)) : { ok: changed.totals.files === 0 && Boolean(run.repos[name].released || run.notADefect) };
    if (!gates.ok) open.push(name);
    live[name] = { repo, folder, state, changed };
  }
  if (open.length > 0 && reason.length < 15) {
    throw new AutoDevError(ErrorCodes.GATE_FAILED, `${replayId} is not finished in ${open.join(', ')}. Comparing shows the answer and closes the replay. Finish it (autodev next --story ${replayId}), or say why it stops here: --reason "…"`);
  }
  if (input.dryRun) return { dryRun: true, replayId, repositories: names, finished: open.length === 0 };

  const repositories = [];
  for (const name of names) {
    const { repo, folder, state, changed } = live[name];
    const mainPath = resolveInside(dir, repo.localPath);
    const shipped = await git.diffBetween(mainPath, repos[name].base, repos[name].shipped);
    const code = (/** @type {Array<{ path: string }>} */ files) => files.filter((file) => !isTestFile(file.path));
    const tests = shipped.files.filter((file) => isTestFile(file.path));
    /** @type {Record<string, any>} */
    let shippedTests;
    if (input.skipTests) shippedTests = { outcome: 'not-run', meaning: 'Left out with --skip-tests.' };
    else if (tests.length === 0) shippedTests = { outcome: 'not-run', meaning: 'The team shipped no tests with this change.' };
    else if (state.dirty || changed.totals.files === 0) shippedTests = { outcome: 'not-run', meaning: 'The replay has no committed change to run them on.' };
    else shippedTests = await tryShippedTests({ replayPath: folder, mainPath, found: repos[name], tests, repo, timeoutMinutes: manifest.tests.timeoutMinutes });
    /** @type {Record<string, string>} */
    const patches = {};
    for (const [key, patch] of [['shipped', shipped.patch], ['replay', changed.patch]]) {
      patches[key] = `${folder}.${key}.patch`;
      atomicWriteFile(patches[key], redactString(patch));
    }
    repositories.push({
      repository: name, finished: !open.includes(name),
      files: overlap(code(changed.files), code(shipped.files)),
      testFiles: overlap(changed.files.filter((/** @type {any} */ file) => isTestFile(file.path)), tests),
      shippedTests, patches,
    });
  }
  const at = new Date().toISOString();
  const gateFailures = (run.history ?? []).filter((/** @type {any} */ entry) => String(entry.event).startsWith('gate:') && !entry.passed).length;
  const result = {
    replayId, of: run.replay.of, at, finished: open.length === 0, ...(reason ? { stoppedBecause: reason } : {}),
    concludedNotADefect: Boolean(run.notADefect),
    repositories,
    onTheWay: {
      planReviews: (run.plan?.rounds ?? 0) + (run.plan?.roundsBeforeExtension ?? 0), failedChecks: gateFailures,
      assumptions: [...(run.criteria?.items ?? []).filter((/** @type {any} */ item) => item.source === 'assumption').map((/** @type {any} */ item) => item.criterion), ...(run.clarifications?.answers ?? []).map((/** @type {any} */ item) => `${item.question} -> ${item.answer}`)],
    },
    verdict: null,
  };
  const results = resultsDir(workspace, projectId);
  ensureDir(results);
  const count = fs.readdirSync(results).filter((name) => name.startsWith(`${replayId}-`)).length;
  const file = `${replayId}-${count + 1}.json`;
  atomicWriteJson(path.join(results, file), result);
  await updateRun(workspace, projectId, replayId, (current) => {
    Object.assign(current.replay, { comparedAt: at, result: file });
    addHistory(current, 'replay-compared', { finished: result.finished });
  });
  return result;
}

/**
 * What the user makes of a replay, having seen both changes.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, replayId: string, verdict: string, notes?: string | null, dryRun?: boolean }} input
 */
export function judgeReplay(workspace, input) {
  if (!REPLAY_VERDICTS.includes(input.verdict)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `--verdict is one of ${REPLAY_VERDICTS.join(', ')}: the replayed change against the shipped one.`);
  const run = loadReplay(workspace, input.projectId, input.replayId);
  if (!run.replay.result) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Compare it first: autodev replay compare --story ${input.replayId}`);
  const file = path.join(resultsDir(workspace, input.projectId), run.replay.result);
  const notes = redactString(String(input.notes ?? '').replace(/\s+/g, ' ').trim(), { pii: true }).slice(0, 1000) || null;
  const result = { ...readJson(file), verdict: input.verdict, verdictNotes: notes };
  if (!input.dryRun) atomicWriteJson(file, result);
  return { replayId: input.replayId, verdict: input.verdict, notes, dryRun: Boolean(input.dryRun) };
}

/**
 * Every replay that was compared, and what they add up to.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 */
export function replayReport(workspace, projectId) {
  const dir = resultsDir(workspace, projectId);
  const results = (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [])
    .map((name) => /** @type {Record<string, any>} */ (readJson(path.join(dir, name)))).sort((a, b) => a.at.localeCompare(b.at));
  /** @type {Record<string, number>} */
  const verdicts = { ...Object.fromEntries(REPLAY_VERDICTS.map((verdict) => [verdict, 0])), 'not judged': 0 };
  /** @type {Record<string, number>} */
  const shippedTests = {};
  for (const result of results) {
    verdicts[result.verdict ?? 'not judged'] += 1;
    for (const repository of result.repositories) shippedTests[repository.shippedTests.outcome] = (shippedTests[repository.shippedTests.outcome] ?? 0) + 1;
  }
  return {
    replays: results.length, finished: results.filter((result) => result.finished).length, verdicts, shippedTests,
    results: results.map((result) => ({
      of: result.of, at: result.at, finished: result.finished, verdict: result.verdict, assumptions: result.onTheWay.assumptions.length, planReviews: result.onTheWay.planReviews, failedChecks: result.onTheWay.failedChecks,
      repositories: result.repositories.map((/** @type {any} */ entry) => ({ repository: entry.repository, shippedTests: entry.shippedTests.outcome, filesInBoth: entry.files.both.length, onlyShipped: entry.files.onlyShipped.length, onlyReplay: entry.files.onlyReplay.length })),
    })),
    note: 'The verdict is a person\'s. Files in common only hint at the same solution, and a different set of files can be just as right. The model may have met the change before, in a saved rule or in what it was trained on.',
  };
}

/**
 * Delete a replay's folders and state. Results stay.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, dir: string, replayId: string, force?: boolean, dryRun?: boolean }} input
 */
export function removeReplay(workspace, input) {
  const run = loadReplay(workspace, input.projectId, input.replayId);
  if (!run.replay.comparedAt && !input.force) throw new AutoDevError(ErrorCodes.CONFLICT, `${input.replayId} has not been compared. Its work would be lost; to remove it all the same, add --force.`);
  const folders = [...new Set(input.manifest.repositories.filter((/** @type {any} */ repo) => run.repos[repo.name]).map((/** @type {any} */ repo) => path.dirname(resolveInside(input.dir, replayFolder(repo, input.replayId)))))];
  if (input.dryRun) return { dryRun: true, wouldRemove: folders };
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(path.join(stateDirFor(workspace, 'runs', input.projectId), `${safeId(input.replayId, 'story id')}.json`), { force: true });
  fs.rmSync(shippedFile(workspace, input.projectId, input.replayId), { force: true });
  return { replayId: input.replayId, removed: folders, note: 'The results of its comparisons are kept.' };
}
