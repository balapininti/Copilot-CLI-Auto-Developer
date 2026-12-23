import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { criteriaInDescription } from '../../src/adapters/agility/normalize.js';
import { main } from '../../src/cli/main.js';
import { decideApproval } from '../../src/core/approvals.js';
import { effectiveCriteria, normalizeCriteria, ticketHash } from '../../src/workflow/criteria.js';
import { nextStep } from '../../src/workflow/next.js';
import { loadRun, updateRun } from '../../src/workflow/run-store.js';
import { planSlices, sliceProgress } from '../../src/workflow/slices.js';
import { fullManifest, git, setEnv, setGitEnv, tempWorkspace, writeProject } from '../helpers.js';

describe('acceptance criteria', () => {
  test('found in the description, under a heading or after the words', () => {
    assert.equal(criteriaInDescription('As a user…\nAcceptance Criteria:\n- Total shows discount\n- Guests see none\nNotes:\nask Ann'), '- Total shows discount\n- Guests see none');
    assert.equal(criteriaInDescription('## Acceptance criteria\nGiven a member:\nThen a discount\n## Design\nx'), 'Given a member:\nThen a discount');
    assert.equal(criteriaInDescription('Acceptance criteria: TBD'), null);
    for (const text of ['Acceptance criteria: to be provided by business', 'Acceptance Criteria - see attached document']) assert.equal(criteriaInDescription(text), null, text);
    assert.equal(criteriaInDescription('We discussed the acceptance criteria yesterday.'), null);
    assert.equal(criteriaInDescription('No heading here'), null);
  });

  test('each says what is observed and what it rests on', () => {
    assert.throws(() => normalizeCriteria({ criteria: [] }), /1 to 30/);
    assert.throws(() => normalizeCriteria([{ criterion: 'works', source: 'ticket', basis: 'the title' }]), /what can be observed/);
    assert.throws(() => normalizeCriteria([{ criterion: 'The total shows the discount', source: 'guess', basis: 'the title' }]), /source/);
    assert.throws(() => normalizeCriteria([{ criterion: 'The total shows the discount', source: 'code', basis: '' }]), /basis/);
  });

  test('approved criteria survive reading the ticket again; the ticket\'s own win, and changes are reported', () => {
    const story = { title: 'T', description: 'D', acceptanceCriteria: null };
    const run = { criteria: { text: '1. X', ticketHash: ticketHash(story) } };
    assert.deepEqual(effectiveCriteria(run, story), { acceptanceCriteria: '1. X', source: 'approved', note: null });
    assert.match(String(effectiveCriteria(run, { ...story, description: 'D2' }).note), /changed after/);
    const own = effectiveCriteria(run, { ...story, acceptanceCriteria: 'Y' });
    assert.equal(own.acceptanceCriteria, 'Y');
    assert.match(String(own.note), /compare the two/);
    assert.equal(effectiveCriteria({}, story).source, 'none');
  });
});

describe('steps', () => {
  const S = 'S-01001';
  const repo = { name: 'a', prepared: true, cloneExists: true, featureBranch: 'f', currentBranch: 'f', dirty: false, changedFiles: 0, worktreeBlockers: [], headBlockers: [], pr: null };
  const facts = (/** @type {Record<string, any>} */ over = {}) => /** @type {any} */ ({ storyId: S, storyRead: true, storyGaps: [], projectRepositories: ['a'], planRequired: true, plan: { exists: true, evaluated: true, stale: false, verdict: 'ready', rounds: 1, blocking: [], shouldFix: [] }, repos: [repo], ...over });

  test('missing criteria are drafted by the agent, approved here, then recorded', () => {
    const gap = { storyGaps: ['the story has no acceptance criteria'] };
    const draft = nextStep(facts(gap));
    assert.deepEqual([draft.step, draft.actor], ['draft-acceptance-criteria', 'auto-developer']);
    const approvals = [{ id: 'apr-1', action: 'story.acceptanceCriteria', status: 'pending', summary: `Work on ${S}` }];
    const here = nextStep(facts({ ...gap, approvals, canAskHere: () => true }));
    assert.deepEqual([here.step, here.actor, here.command, here.asksUser], ['approve-acceptance-criteria', 'auto-developer', 'autodev approvals confirm apr-1', true]);
    const elsewhere = nextStep(facts({ ...gap, approvals, canAskHere: () => false }));
    assert.deepEqual([elsewhere.actor, elsewhere.command], ['user', 'autodev approvals review apr-1']);
    assert.match(String(nextStep(facts({ ...gap, approvals: [{ ...approvals[0], status: 'approved' }] })).command), /story criteria .*--approval apr-1/);
  });

  test('after a declined request the revised one counts, and another story\'s never does', () => {
    const one = (/** @type {string} */ id, over = {}) => ({ id, action: 'story.acceptanceCriteria', status: 'pending', summary: `Work on ${S}`, storyId: S, ...over });
    const at = (/** @type {any[]} */ approvals) => nextStep(facts({ storyGaps: ['the story has no acceptance criteria'], approvals, canAskHere: () => true }));
    assert.match(String(at([one('apr-old'), one('apr-new')]).command), /apr-new$/);
    assert.equal(at([one('apr-x', { storyId: 'S-02002', summary: `Work on S-02002 ("Follow-up to ${S}")` })]).step, 'draft-acceptance-criteria');
  });

  test('slices: a finished repository is skipped, one without a branch is prepared', () => {
    const slices = [{ number: 1, repositories: ['b'], what: 'One', done: false }, { number: 2, repositories: ['a'], what: 'Two', done: false }];
    assert.match(String(nextStep(facts({ slices, repos: [repo, { ...repo, name: 'b', released: true }] })).command), /--slice 2$/);
    const prepare = nextStep(facts({ slices }));
    assert.deepEqual([prepare.step, prepare.repository], ['prepare-repositories', 'b']);
  });

  test('a defect is shown by a failing test first, then slices are built in order', () => {
    const slices = [{ number: 1, repositories: ['a'], what: 'One', done: true }, { number: 2, repositories: ['a'], what: 'Two', done: false }];
    assert.equal(nextStep(facts({ reproduction: 'needed', slices })).step, 'reproduce-defect');
    const step = nextStep(facts({ reproduction: 'recorded', slices }));
    assert.equal(step.step, 'implement-slice');
    assert.match(String(step.command), /--slice 2$/);
    assert.equal(nextStep(facts({ slices: slices.slice(0, 1) })).step, 'implement');
  });

  test('the confirming evaluation can use another model', () => {
    const plan = { exists: true, evaluated: false, stale: false, verdict: null, rounds: 0, blocking: [], shouldFix: [] };
    assert.equal(nextStep(facts({ plan, models: { planReviewer: 'm1', planConfirmer: 'm2' } })).model, 'm1');
    assert.equal('model' in nextStep(facts({ plan })), false);
  });

  test('slices are read from the plan and keep their state when other parts change', () => {
    const text = '# Plan\n## Slices\nBuilt in order:\n1. [a, b] First thing works\n2. [a] Second thing works\n## Tests\n3. [x] not a slice\n';
    assert.deepEqual(planSlices(text).map((slice) => [slice.number, slice.repositories]), [[1, ['a', 'b']], [2, ['a']]]);
    assert.throws(() => planSlices('## Slices\n1. no repositories\n'), /A slice is written/);
    assert.deepEqual(planSlices('## Goal\nx'), []);
    const done = { [planSlices(text)[0].key]: 'now' };
    assert.deepEqual(sliceProgress({ plan: { text: text.replace('Built in order', 'Changed') }, slicesDone: done }).map((slice) => slice.done), [true, false]);
  });
});

describe('from the command line, with worktrees', () => {
  const ws = tempWorkspace();
  const D = 'D-02001';
  /** @type {Array<() => void>} */
  const undo = [];
  /** @type {string} */
  let dir;
  const run = async (/** @type {string[]} */ ...argv) => {
    /** @type {string[]} */
    const out = [];
    await main([...argv, '--project', 'orders', '--workspace', ws.root], { env: process.env, stdout: (text) => { out.push(text); } });
    return JSON.parse(out[0]);
  };
  const file = (/** @type {string} */ name, /** @type {unknown} */ value) => {
    const target = path.join(ws.root, name);
    fs.writeFileSync(target, JSON.stringify(value));
    return target;
  };
  const node = (/** @type {string} */ script) => [['node', '-e', script]];

  before(async () => {
    undo.push(setGitEnv(ws.root));
    const remote = path.join(ws.root, 'remote', 'service-api.git');
    const seed = path.join(ws.root, 'seed');
    fs.mkdirSync(path.join(seed, 'src'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'src', 'price.js'), 'module.exports = () => 1;\n');
    await git(['init', '--quiet', '-b', 'release/1.0'], seed);
    await git(['add', '-A'], seed);
    await git(['commit', '--quiet', '-m', 'base'], seed);
    await git(['clone', '--quiet', '--bare', seed, remote], ws.root);
    undo.push(setEnv({ TEST_SERVICE_API_URL: new URL(`file://${remote}`).href, AUTODEV_ALLOW_FILE_REMOTES: '1', AUTODEV_DISABLE_CREDENTIAL_STORE: '1', AUTODEV_SESSION_ID: undefined, AUTODEV_PROJECT: undefined }));
    dir = writeProject(ws.workspace, fullManifest({
      branching: { worktrees: true }, tests: { required: ['unit'] },
      repositories: [{
        name: 'service-api', urlEnv: 'TEST_SERVICE_API_URL', localPath: 'repos/service-api',
        format: node("const f='src/price.js',fs=require('fs');fs.writeFileSync(f,fs.readFileSync(f,'utf8').trimEnd()+'\\n')"),
        tests: { compile: node('0'), unit: node("const fs=require('fs');if(fs.existsSync('test/price.test.js'))require(process.cwd()+'/test/price.test.js')") },
      }],
    }));
    for (const id of [D, 'S-02002']) {
      await updateRun(ws.workspace, 'orders', id, (state) => { state.story = { id, title: 'Price is wrong', description: 'Total is 1, should be 2', releaseBranch: 'release/1.0', acceptanceCriteria: null }; });
    }
  });
  after(() => {
    for (const restore of undo.reverse()) restore();
    ws.cleanup();
  });

  test('criteria are recorded only with the approval of exactly that text', async () => {
    const good = file('criteria.json', { checked: ['Ran the price function'], alsoSeen: ['Tax is rounded down'], criteria: [{ criterion: 'The price of an order is 2.', today: 'The price is 1.', source: 'ticket', basis: 'Description: should be 2' }, { criterion: 'Guests pay the same price.', source: 'assumption', basis: 'The ticket does not name guests' }], outOfScope: ['Currency'] });
    const asked = (await run('story', 'criteria', '--story', D, '--file', good)).error;
    assert.equal(asked.code, 'APPROVAL_REQUIRED');
    assert.match(asked.details.summary, /2 acceptance criteria, 1 of them assumed/);
    const id = asked.details.approvalId;
    await decideApproval(ws.workspace, { projectId: 'orders', id, decision: 'approved', decidedBy: 'tester' });
    const changed = file('other.json', { checked: ['Ran the price function'], alsoSeen: [], criteria: [{ criterion: 'The price of an order is 3.', today: 'The price is 1.', source: 'ticket', basis: 'Description: should be 2' }] });
    assert.equal((await run('story', 'criteria', '--story', D, '--file', changed, '--approval', id)).ok, false);
    assert.equal((await run('story', 'criteria', '--story', D, '--file', good, '--approval', id)).ok, true);
    const story = loadRun(ws.workspace, 'orders', D).story;
    assert.match(story.acceptanceCriteria, /^1\. The price of an order is 2\.\n2\. Guests/);
    const context = (await run('context', '--story', D, '--task', 'plan')).data.story;
    assert.deepEqual(context.assumed, ['Guests pay the same price.']);
    assert.deepEqual(context.todayAndExpected, [{ today: 'The price is 1.', shouldBe: 'The price of an order is 2.' }]);
    assert.deepEqual(context.alsoLooksWrongButNotInTheTicket, ['Tax is rounded down']);
    assert.deepEqual((await run('next', '--story', D)).data.next.step, 'prepare-repositories');
  });

  test('two stories work side by side; the defect is reproduced, formatted, tested and tidied up', async () => {
    const first = await run('repo', 'prepare', '--story', D, '--repo', 'service-api');
    assert.equal(first.ok, true, JSON.stringify(first.error));
    const second = await run('repo', 'prepare', '--story', 'S-02002', '--repo', 'service-api');
    assert.equal(second.ok, true, JSON.stringify(second.error));
    const folder = first.data.folder;
    assert.equal(folder, path.join(dir, 'repos', '.worktrees', D, 'service-api'));
    assert.notEqual(second.data.folder, folder);
    assert.equal((await git(['symbolic-ref', '--short', 'HEAD'], folder)).stdout.trim(), first.data.featureBranch);
    assert.equal((await run('repo', 'prepare', '--story', D, '--repo', 'service-api')).data.created, false);

    // Switched away by hand: preparing goes back. Released, then prepared again: it counts again.
    await git(['switch', '--quiet', '-c', 'elsewhere'], folder);
    await updateRun(ws.workspace, 'orders', D, (state) => { state.repos['service-api'].released = true; });
    assert.equal((await run('repo', 'prepare', '--story', D, '--repo', 'service-api')).ok, true);
    assert.equal((await git(['symbolic-ref', '--short', 'HEAD'], folder)).stdout.trim(), first.data.featureBranch);
    assert.equal(loadRun(ws.workspace, 'orders', D).repos['service-api'].released, false);

    const reproduce = () => run('test', 'reproduce', '--story', D, '--repo', 'service-api');
    assert.match((await reproduce()).error.message, /Write the test/);
    fs.mkdirSync(path.join(folder, 'test'));
    fs.writeFileSync(path.join(folder, 'test', 'price.test.js'), "if (require('../src/price.js')() !== 1) throw new Error('price');\n");
    assert.match((await reproduce()).error.message, /tests pass/);
    fs.writeFileSync(path.join(folder, 'test', 'price.test.js'), "if (require('../src/price.js')() !== 2) throw new Error('price');\n");
    const shown = await reproduce();
    assert.equal(shown.data?.reproduced, true, JSON.stringify(shown.error));
    fs.writeFileSync(path.join(folder, 'src', 'price.js'), 'module.exports = () => 2;\n\n\n');
    assert.match((await reproduce()).error.message, /files other than tests/);

    const tested = await run('test', 'run', '--story', D, '--repo', 'service-api');
    assert.equal(tested.data?.passed, true, JSON.stringify(tested));
    assert.equal(fs.readFileSync(path.join(folder, 'src', 'price.js'), 'utf8'), 'module.exports = () => 2;\n');
    assert.deepEqual(tested.data.formatted, { commands: 1, alsoChanged: [] });
    assert.equal(fs.readFileSync(path.join(second.data.folder, 'src', 'price.js'), 'utf8'), 'module.exports = () => 1;\n', 'the other story is untouched');
    assert.deepEqual((await run('repo', 'diff', '--story', D, '--repo', 'service-api')).data.files.map((/** @type {any} */ entry) => entry.path).sort(), ['src/price.js', 'test/price.test.js']);

    const tidy = () => run('repo', 'tidy', '--story', D, '--repo', 'service-api');
    assert.equal((await tidy()).error.code, 'GATE_FAILED');
    await updateRun(ws.workspace, 'orders', D, (state) => { state.repos['service-api'].pr = { url: 'https://x.example/1' }; });
    assert.equal((await tidy()).error.code, 'DIRTY_WORKTREE');
    await git(['add', '-A'], folder);
    await git(['commit', '--quiet', '-m', 'fix'], folder);
    assert.equal((await tidy()).data.removed, true);
    assert.equal(fs.existsSync(folder), false);
    // Asked for again, the folder comes back on the same branch with the commit.
    const back = await run('repo', 'prepare', '--story', D, '--repo', 'service-api');
    assert.equal(back.data?.featureBranch, first.data.featureBranch, JSON.stringify(back.error));
    assert.equal(fs.readFileSync(path.join(folder, 'src', 'price.js'), 'utf8'), 'module.exports = () => 2;\n');
  });
});
