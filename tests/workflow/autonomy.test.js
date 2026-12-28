import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { main } from '../../src/cli/main.js';
import { decideApproval, listApprovals, requestApproval } from '../../src/core/approvals.js';
import { recordActivity, recordStep, recordUsage, usageReport } from '../../src/core/session-activity.js';
import { AUTOMATION_ROOT } from '../../src/core/workspace.js';
import * as gitAdapter from '../../src/adapters/bitbucket/git.js';
import { createMockState, startMockServer } from '../../src/mocks/server.js';
import { autonomyReport } from '../../src/workflow/autonomy.js';
import { proposeCriteria } from '../../src/workflow/criteria.js';
import { nextStep } from '../../src/workflow/next.js';
import { loadRun, recordGate, repoState, REQUIRED_GATES, updateRun } from '../../src/workflow/run-store.js';
import { expectCode, fullManifest, git, serviceEnv, setEnv, setGitEnv, tempWorkspace, writeProject } from '../helpers.js';

const P = 'orders';
const S = 'S-01001';

const repoFacts = (/** @type {Record<string, any>} */ over = {}) => ({ name: 'a', prepared: true, cloneExists: true, featureBranch: 'f', currentBranch: 'f', dirty: false, changedFiles: 1, worktreeBlockers: [], headBlockers: [], pr: null, ...over });
const facts = (/** @type {Record<string, any>} */ over = {}) => /** @type {any} */ ({ storyId: S, storyRead: true, storyGaps: [], projectRepositories: ['a', 'b'], planRequired: true, plan: { exists: true, evaluated: true, stale: false, verdict: 'ready', rounds: 1, blocking: [], shouldFix: [] }, repos: [repoFacts()], canAskHere: () => true, ...over });
const NO_PLAN = { exists: false, evaluated: false, stale: false, verdict: null, rounds: 0, blocking: [], shouldFix: [] };

/** @param {string} root */
const cli = (root) => async (/** @type {string[]} */ ...argv) => {
  /** @type {string[]} */
  const out = [];
  await main([...argv, '--project', P, '--workspace', root], { env: process.env, stdout: (text) => { out.push(text); } });
  return JSON.parse(out[0]);
};

describe('asking once', () => {
  test('a missing release branch is asked together with everything else, and not again', () => {
    const gap = { storyGaps: ['the story names no release branch'], repos: [], plan: NO_PLAN };
    const ask = nextStep(facts({ ...gap, clarified: false }));
    assert.equal(ask.step, 'clarify-story');
    assert.match(String(ask.details?.join(' ')), /Also ask: the story names no release branch[\s\S]*in one message/);
    const then = nextStep(facts({ ...gap, clarified: true }));
    assert.equal(then.step, 'prepare-repositories');
    assert.match(String(then.details?.join(' ')), /Use what the user answered.*--release-branch/);
    // Nothing missing: the branch comes first, so that the questions rest on the real code.
    assert.equal(nextStep(facts({ repos: [], plan: NO_PLAN, clarified: false })).step, 'prepare-repositories');
    const both = nextStep(facts({ storyGaps: ['the story has no acceptance criteria', 'the story names no release branch'], repos: [], plan: NO_PLAN, clarified: false }));
    assert.equal(both.step, 'draft-acceptance-criteria');
    assert.match(String(both.details?.join(' ')), /Also ask: the story names no release branch/);
  });

  test('answers given with the criteria are shown, approved and kept with them', async () => {
    const ws = tempWorkspace();
    try {
      await updateRun(ws.workspace, P, S, (run) => { run.story = { id: S, title: 'Discount', description: 'Members', acceptanceCriteria: null }; });
      const input = { criteria: [{ criterion: 'Members see the reduced total.', source: 'user', basis: 'Answer to question 1' }], questions: [{ question: 'Do guests get it?', answer: 'No' }] };
      const error = await expectCode(() => proposeCriteria(ws.workspace, { projectId: P, storyId: S, input }), 'APPROVAL_REQUIRED');
      assert.equal(loadRun(ws.workspace, P, S).clarifications, undefined, 'nothing is kept before the approval');
      const [asked] = listApprovals(ws.workspace, P);
      assert.match(/** @type {any} */ (asked.preview).yourAnswers, /Do guests get it\?\n {2}No/);
      await decideApproval(ws.workspace, { projectId: P, id: error.details.approvalId, decision: 'approved', decidedBy: 'tester' });
      const changed = { ...input, questions: [{ question: 'Do guests get it?', answer: 'Yes' }] };
      await expectCode(() => proposeCriteria(ws.workspace, { projectId: P, storyId: S, input: changed, approvalId: error.details.approvalId }), 'APPROVAL_MISMATCH');
      await proposeCriteria(ws.workspace, { projectId: P, storyId: S, input, approvalId: error.details.approvalId });
      assert.deepEqual(loadRun(ws.workspace, P, S).clarifications.answers, input.questions);
    } finally {
      ws.cleanup();
    }
  });
});

describe('pull requests on one approval: the step', () => {
  const two = [repoFacts(), repoFacts({ name: 'b' })];
  const approval = (/** @type {Record<string, any>} */ over = {}) => ({ id: 'apr-1', action: 'bitbucket.createPullRequest', summary: `Push and open 2 pull requests for ${S}: a, b`, status: 'pending', storyId: S, repositories: ['a', 'b'], ...over });

  test('two repositories are asked for together, one alone as before', () => {
    assert.match(String(nextStep(facts({ repos: two })).command), /pr create --story S-01001 --all --file/);
    assert.match(String(nextStep(facts()).command), /--repo a /);
    const waiting = nextStep(facts({ repos: two, approvals: [approval()] }));
    assert.deepEqual([waiting.step, waiting.command], ['wait-for-approval', 'autodev approvals confirm apr-1']);
    assert.match(String(nextStep(facts({ repos: two, approvals: [approval({ status: 'approved' })] })).command), /--all --approval apr-1$/);
  });

  test('the rest is opened on the same approval, and one that does not fit is not used', () => {
    const half = (/** @type {string} */ id) => [repoFacts({ pr: { url: 'x', approvalId: id } }), repoFacts({ name: 'b' })];
    assert.match(String(nextStep(facts({ repos: half('apr-1'), approvals: [approval({ status: 'approved' })] })).command), /--all --approval apr-1$/);
    assert.match(String(nextStep(facts({ repos: half('apr-9'), approvals: [approval({ status: 'approved' })] })).command), /--repo b --risks/);
    assert.match(String(nextStep(facts({ repos: [...two, repoFacts({ name: 'c' })], approvals: [approval()] })).command), /--all --file/);
    assert.match(String(nextStep(facts({ repos: two, approvals: [approval({ storyId: 'S-02002' })] })).command), /--all --file/);
    // Approved on its own by an earlier version: that decision is used first.
    const own = { id: 'apr-2', action: 'bitbucket.createPullRequest', summary: `Push x and open a pull request into r for b (${S})`, status: 'approved', storyId: null, repositories: null };
    assert.match(String(nextStep(facts({ repos: two, approvals: [own] })).command), /--repo b --approval apr-2$/);
  });
});

describe('pull requests on one approval: opening them', () => {
  const ws = tempWorkspace();
  /** @type {Array<() => unknown>} */
  const undo = [];
  /** @type {Awaited<ReturnType<typeof startMockServer>>} */
  let server;
  /** @type {string} */
  let dir;
  const run = cli(ws.root);
  const NAMES = ['service-api', 'web-ui'];

  before(async () => {
    undo.push(setGitEnv(ws.root));
    server = await startMockServer(createMockState());
    undo.push(() => server.close());
    /** @type {Record<string, string>} */
    const urls = {};
    const seed = path.join(ws.root, 'seed');
    fs.mkdirSync(seed);
    fs.writeFileSync(path.join(seed, 'app.js'), 'one\n');
    await git(['init', '--quiet', '-b', 'release/1.0'], seed);
    await git(['add', '-A'], seed);
    await git(['commit', '--quiet', '-m', 'base'], seed);
    for (const [index, name] of NAMES.entries()) {
      const bare = path.join(ws.root, 'remote', `${name}.git`);
      await git(['clone', '--quiet', '--bare', seed, bare], ws.root);
      urls[`TEST_REPO_${index}`] = new URL(`file://${bare}`).href;
    }
    undo.push(setEnv({ ...serviceEnv(server.baseUrl), ...urls }));
    dir = writeProject(ws.workspace, fullManifest({ repositories: NAMES.map((name, index) => ({ name, urlEnv: `TEST_REPO_${index}`, localPath: `repos/${name}` })) }));
    await updateRun(ws.workspace, P, S, (state) => { state.story = { id: S, title: 'Discount', releaseBranch: 'release/1.0', acceptanceCriteria: 'x' }; state.clarifications = { answers: [] }; state.plan = { hash: 'h', text: '', rounds: 2, readyPasses: 3, confirmed: { hash: 'h' }, review: { planHash: 'h', verdict: 'ready', findings: [], counts: {} } }; });
    for (const name of NAMES) {
      assert.equal((await run('repo', 'prepare', '--story', S, '--repo', name)).ok, true);
      const folder = path.join(dir, 'repos', name);
      fs.writeFileSync(path.join(folder, 'app.js'), `${name}\n`);
      const treeId = await gitAdapter.worktreeTreeId(folder);
      for (const gate of REQUIRED_GATES) await recordGate(ws.workspace, { projectId: P, storyId: S, repo: name, gate, treeId, passed: true, summary: {} });
      assert.equal((await run('repo', 'commit', '--story', S, '--repo', name, '--message', `${S}: discount`)).ok, true);
    }
  });
  after(async () => {
    for (const restore of undo.reverse()) await restore();
    ws.cleanup();
  });

  test('one decision; a failure half way keeps what is open and the approval opens the rest', async () => {
    const texts = path.join(ws.root, 'texts.json');
    fs.writeFileSync(texts, JSON.stringify({ 'web-ui': { dependencies: 'Deploy service-api first.' } }));
    const argv = ['pr', 'create', '--story', S, '--all'];
    assert.equal((await run(...argv, '--repo', 'web-ui')).error.code, 'INVALID_ARGUMENT');
    const asked = (await run(...argv, '--file', texts)).error;
    assert.equal(asked.code, 'APPROVAL_REQUIRED');
    const id = asked.details.approvalId;
    const [request] = listApprovals(ws.workspace, P);
    const preview = /** @type {any} */ (request.preview);
    assert.deepEqual(preview.repositories, NAMES);
    assert.match(preview.overview, /- service-api: feature\/S-01001[\s\S]*- web-ui: /);
    assert.match(preview['pull request for web-ui'], /Deploy service-api first\./);
    assert.match(preview['pull request for service-api'], /commit [0-9a-f]{40}/);
    assert.equal((await run('next', '--story', S)).data.next.step, 'wait-for-approval');
    await decideApproval(ws.workspace, { projectId: P, id, decision: 'approved', decidedBy: 'tester' });

    // The second repository's remote is unreachable.
    const remote = path.join(ws.root, 'remote', 'web-ui.git');
    fs.renameSync(remote, `${remote}.away`);
    const failed = (await run(...argv, '--approval', id)).error;
    assert.deepEqual([failed.details.opened.map((/** @type {any} */ pr) => pr.repository), failed.details.notOpened], [['service-api'], ['web-ui']], JSON.stringify(failed));
    fs.renameSync(`${remote}.away`, remote);
    assert.match((await run('next', '--story', S)).data.next.command, new RegExp(`--all --approval ${id}$`));

    const opened = await run(...argv, '--approval', id);
    assert.equal(opened.ok, true, JSON.stringify(opened.error));
    assert.deepEqual(opened.data.pullRequests.map((/** @type {any} */ pr) => pr.repository), NAMES);
    assert.match(opened.data.pullRequests[0].note, /earlier/);
    assert.equal(listApprovals(ws.workspace, P).length, 1);
    assert.equal((await run(...argv)).error.code, 'NOT_FOUND');
    assert.equal((await run('next', '--story', S)).data.next.step, 'capture-learnings');
  });
});

describe('the report', () => {
  const ws = tempWorkspace();
  after(() => ws.cleanup());

  test('counts stops, waiting, repeats and prompts, and leaves names out of the text to paste', async () => {
    const { workspace } = ws;
    await updateRun(workspace, P, S, (run) => {
      run.story = { id: S, title: 'Secret project title', acceptanceCriteria: 'x', acceptanceCriteriaSource: 'approved' };
      run.plan = { rounds: 2, roundsBeforeExtension: 6 };
      Object.assign(repoState(run, 'service-api'), { featureBranch: 'f', pr: { url: 'x', at: new Date(Date.now() + 3 * 3_600_000).toISOString() } });
      for (const event of [{ event: 'story-read' }, { event: 'clarified', questions: 2 }, { event: 'clarified', questions: 0 }, { event: 'gate:tests', passed: false }, { event: 'gate:tests', passed: true }]) run.history.push({ at: new Date().toISOString(), ...event });
    });
    await updateRun(workspace, P, 'S-01001-REPLAY', (run) => { run.story = { id: 'x' }; run.replay = { of: S }; });
    const confirm = await requestApproval(workspace, { projectId: P, action: 'plan.confirm', summary: 'Confirm', payload: { storyId: S } });
    const file = path.join(workspace.stateDir, 'approvals', P, `${confirm.id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...confirm, requestedAt: new Date(Date.now() - 30 * 60_000).toISOString() }));
    await decideApproval(workspace, { projectId: P, id: confirm.id, decision: 'approved', decidedBy: 'tester' });
    await requestApproval(workspace, { projectId: P, action: 'bitbucket.createPullRequest', summary: `Push x for service-api (${S})`, payload: { repository: 'service-api' } });
    await requestApproval(workspace, { projectId: P, action: 'bitbucket.createPullRequest', summary: 'Push x for service-api (S-010011)', payload: { repository: 'other' } });
    for (const [step, actor] of [['test', 'auto-developer'], ['test', 'auto-developer'], ['gate-disagreement', 'user'], ['gate-disagreement', 'user']]) recordStep(workspace, { projectId: P, storyId: S, step, repository: null, actor }, 'sess-1');
    recordUsage(workspace, { kind: 'skill', name: 'testing' }, { sessionId: 'sess-1', projectId: P });

    recordActivity(workspace, 'sess-1', { projectId: P, storyId: S, step: 'test', repository: null, title: 'Test', actor: 'auto-developer', asksUser: false });
    const notify = (/** @type {Record<string, unknown>} */ payload) => spawnSync(process.execPath, [path.join(AUTOMATION_ROOT, 'scripts', 'hooks', 'notification.mjs')], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, AUTODEV_WORKSPACE: ws.root, AUTODEV_SESSION_ID: 'sess-1', AUTODEV_PROJECT: P } });
    const shown = notify({ notification_type: 'permission_prompt', message: 'run a secret command' });
    assert.deepEqual([shown.status, shown.stdout], [0, '']);
    notify({ notification_type: 'agent_idle' });

    const report = autonomyReport(workspace, { projectId: P });
    assert.equal(report.stories.length, 1, 'replays are not counted');
    const [story] = report.stories;
    assert.deepEqual(story.stops.map((stop) => stop.stop).sort(), ['a check kept failing', 'answer questions', 'approve a pull request', 'confirm the plan']);
    assert.equal(story.waitedMinutes, 30);
    assert.deepEqual([story.planReviews, story.failedChecks, story.stepsRepeated, story.copilotPrompts, story.finished, story.hoursToPullRequest, story.ticketHadCriteria], [8, { tests: 1 }, 2, 1, true, 3, false]);
    assert.equal(report.byStop.find((row) => row.stop === 'approve a pull request')?.notDecided, 1);
    assert.match(report.findings.join('\n'), /first look[\s\S]*Most waiting: "confirm the plan", 30 minutes/);
    const text = String(report.toPaste);
    for (const name of [S, 'service-api', 'Secret', P, 'sess-1']) assert.equal(text.includes(name), false, name);
    const usage = fs.readFileSync(path.join(workspace.stateDir, 'usage', `${new Date().toISOString().slice(0, 7)}.jsonl`), 'utf8');
    assert.equal(usage.includes('secret command'), false);
    assert.deepEqual(usageReport(workspace, { skills: ['testing'], agents: [], projectId: P }).used.map((row) => row.name), ['testing'], 'steps and prompts are not skills');
  });

  test('nothing recorded is an empty report, not an error', () => {
    const report = autonomyReport(ws.workspace, { projectId: 'empty' });
    assert.deepEqual([report.summary.stories, report.toPaste], [0, null]);
  });
});
