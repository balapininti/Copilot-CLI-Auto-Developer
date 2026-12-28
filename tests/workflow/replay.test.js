import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import * as gitAdapter from '../../src/adapters/bitbucket/git.js';
import { main } from '../../src/cli/main.js';
import { listApprovals } from '../../src/core/approvals.js';
import { loadManifest } from '../../src/core/manifest.js';
import { nextStep } from '../../src/workflow/next.js';
import { startReplay } from '../../src/workflow/replay.js';
import { loadRun, recordGate, REQUIRED_GATES } from '../../src/workflow/run-store.js';
import { expectCode, fullManifest, git, setEnv, setGitEnv, tempWorkspace, writeProject } from '../helpers.js';

const P = 'orders';
const ID = 'S-01001-REPLAY';
const REPO = 'service-api';

describe('replaying a finished ticket', () => {
  const ws = tempWorkspace();
  /** @type {Array<() => void>} */
  const undo = [];
  /** @type {{ base: string, shipped: string, later: string }} */
  let commits;
  /** @type {string} */
  let dir;
  const seed = path.join(ws.root, 'seed');
  const run = async (/** @type {string[]} */ ...argv) => {
    /** @type {string[]} */
    const out = [];
    await main([...argv, '--project', P, '--workspace', ws.root], { env: process.env, stdout: (text) => { out.push(text); } });
    return JSON.parse(out[0]);
  };
  const node = (/** @type {string} */ script) => [['node', '-e', script]];
  const story = (over = {}) => ({ id: 'S-01001', title: 'Price is wrong', description: 'Should be 2', acceptanceCriteria: null, releaseBranch: 'release/1.0', comments: [{ text: 'Solved by returning 2' }], images: [], fetchedAt: '2026-01-01T00:00:00Z', ...over });
  const start = (over = {}, more = {}) => {
    const { manifest } = loadManifest(ws.workspace, P);
    return startReplay(ws.workspace, { projectId: P, manifest, dir, repo: manifest.repositories[0], story: story(over), ...more });
  };
  const commit = async (/** @type {string} */ message, /** @type {Record<string, string>} */ files) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(seed, name)), { recursive: true });
      fs.writeFileSync(path.join(seed, name), content);
    }
    await git(['add', '-A'], seed);
    await git(['commit', '--quiet', '-m', message], seed);
    return (await git(['rev-parse', 'HEAD'], seed)).stdout.trim();
  };

  before(async () => {
    undo.push(setGitEnv(ws.root));
    fs.mkdirSync(seed);
    await git(['init', '--quiet', '-b', 'release/1.0'], seed);
    const base = await commit('base', { 'src/price.js': 'module.exports = () => 1;\n' });
    const shipped = await commit('Merge S-01001: price', { 'src/price.js': 'module.exports = () => 2;\n', 'test/price.test.js': "if (require('../src/price.js')() !== 2) throw new Error('price');\n" });
    const later = await commit('S-010011: other', { 'src/other.js': 'x\n' });
    commits = { base, shipped, later };
    const remote = path.join(ws.root, 'remote', `${REPO}.git`);
    await git(['clone', '--quiet', '--bare', seed, remote], ws.root);
    undo.push(setEnv({ TEST_SERVICE_API_URL: new URL(`file://${remote}`).href }));
    dir = writeProject(ws.workspace, fullManifest({
      tests: { required: ['unit'] }, policies: {},
      repositories: [{ name: REPO, urlEnv: 'TEST_SERVICE_API_URL', localPath: `repos/${REPO}`, tests: { compile: node('0'), unit: node("const fs=require('fs');if(fs.existsSync('test/price.test.js'))require(process.cwd()+'/test/price.test.js')") } }],
    }));
  });
  after(() => {
    for (const restore of undo.reverse()) restore();
    ws.cleanup();
  });

  /** Make the change, pass the gates and commit. @param {string} folder @param {string} code */
  const work = async (folder, code) => {
    fs.writeFileSync(path.join(folder, 'src', 'price.js'), code);
    const treeId = await gitAdapter.worktreeTreeId(folder);
    for (const gate of REQUIRED_GATES) await recordGate(ws.workspace, { projectId: P, storyId: ID, repo: REPO, gate, treeId, passed: true, summary: {} });
    await gitAdapter.commitAll({ repoPath: folder, name: REPO, message: `${ID}: price`, storyId: ID, protectedBranches: [] });
  };

  test('it starts before the change, in a folder that does not hold the answer', async () => {
    const begun = /** @type {any} */ (await start());
    assert.equal(begun.replayId, ID);
    assert.equal(fs.readFileSync(path.join(begun.folder, 'src', 'price.js'), 'utf8'), 'module.exports = () => 1;\n');
    assert.equal(JSON.stringify(begun).includes(commits.shipped), false, 'the shipped commit is not shown');
    assert.equal(JSON.stringify(loadRun(ws.workspace, P, ID)).includes(commits.shipped), false);
    assert.equal(JSON.stringify(loadRun(ws.workspace, P, ID)).includes('Solved by'), false, 'comments are left out');
    for (const sha of [commits.shipped, commits.later]) assert.equal(await gitAdapter.commitOf(begun.folder, sha), null);
    assert.equal((await git(['remote'], begun.folder)).stdout.trim(), '');
    await expectCode(() => start(), 'CONFLICT', /already has/);

    const next = (await run('next', '--story', ID)).data.next;
    assert.equal(next.step, 'draft-acceptance-criteria');
    assert.match(next.details[0], /hold the answer/);
    assert.equal(next.details.some((/** @type {string} */ line) => /repo refresh|one message/.test(line)), false);
  });

  test('nobody is asked, nothing is pushed, and the shipped tests judge the result', async () => {
    const folder = path.join(dir, 'repos', '.replays', ID, REPO);
    const file = path.join(ws.root, 'criteria.json');
    fs.writeFileSync(file, JSON.stringify({ criteria: [{ criterion: 'The price is 2 for everyone.', source: 'assumption', basis: 'The ticket says 2' }] }));
    const recorded = await run('story', 'criteria', '--story', ID, '--file', file);
    assert.equal(recorded.ok, true, JSON.stringify(recorded.error));
    assert.equal(listApprovals(ws.workspace, P).length, 0);
    assert.equal((await run('replay', 'compare', '--story', 'S-01001')).error.code, 'GATE_FAILED');
    await work(folder, 'module.exports = () => 1 + 1;\n');
    const pushed = (await run('pr', 'create', '--story', ID, '--repo', REPO)).error;
    assert.equal(pushed.code, 'POLICY_PROHIBITED');
    assert.equal((await run('pr', 'create', '--story', ID, '--all')).error.code, 'POLICY_PROHIBITED');

    const compared = await run('replay', 'compare', '--story', 'S-01001');
    assert.equal(compared.ok, true, JSON.stringify(compared.error));
    const [repository] = compared.data.repositories;
    assert.equal(repository.shippedTests.outcome, 'passed', JSON.stringify(repository.shippedTests));
    assert.deepEqual(repository.files, { both: ['src/price.js'], onlyShipped: [], onlyReplay: [] });
    assert.deepEqual(repository.testFiles.onlyShipped, ['test/price.test.js']);
    assert.match(fs.readFileSync(repository.patches.shipped, 'utf8'), /\+module\.exports = \(\) => 2;/);
    assert.deepEqual(compared.data.onTheWay.assumptions, ['The price is 2 for everyone.']);

    assert.equal((await run('next', '--story', ID)).data.next.step, 'report-replay');
    fs.writeFileSync(path.join(folder, 'src', 'price.js'), 'peeked\n');
    assert.match((await run('repo', 'commit', '--story', ID, '--repo', REPO, '--message', `${ID}: x`)).error.message, /closed/);
    assert.equal((await run('replay', 'verdict', '--story', ID, '--verdict', 'great')).error.code, 'INVALID_ARGUMENT');
    assert.equal((await run('replay', 'verdict', '--story', ID, '--verdict', 'same', '--notes', 'Same price')).ok, true);
    assert.equal((await run('replay', 'compare', '--story', ID)).data.verdict, 'same');
  });

  test('a wrong result fails, an unfinished one needs a reason, and the results outlive the replay', async () => {
    await expectCode(() => start(), 'CONFLICT', /compared already/);
    assert.equal((await run('replay', 'remove', '--story', 'S-01001')).ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'repos', '.replays', ID)), false);
    const { folder } = /** @type {any} */ (await start({}, { shipped: commits.shipped }));
    await work(folder, 'module.exports = () => 3;\n');
    const wrong = (await run('replay', 'compare', '--story', ID)).data;
    assert.equal(wrong.repositories[0].shippedTests.outcome, 'failed');

    await run('replay', 'remove', '--story', ID);
    await start();
    assert.equal((await run('replay', 'remove', '--story', ID)).error.code, 'CONFLICT');
    const stopped = (await run('replay', 'compare', '--story', ID, '--reason', 'The plan was never good enough')).data;
    assert.deepEqual([stopped.finished, stopped.repositories[0].shippedTests.outcome], [false, 'not-run']);
    const report = (await run('replay', 'report')).data;
    assert.deepEqual([report.replays, report.finished, report.verdicts.same, report.shippedTests], [3, 2, 1, { passed: 1, failed: 1, 'not-run': 1 }]);
    await run('replay', 'remove', '--story', ID);
  });

  test('what was shipped is not guessed', async () => {
    await expectCode(() => start({ id: 'S-07777' }), 'NOT_FOUND', /--shipped/);
    await expectCode(() => start({ releaseBranch: null }), 'BRANCH_MISSING');
    await expectCode(() => start({}, { shipped: commits.base, base: commits.shipped }), 'INVALID_ARGUMENT');
    await expectCode(() => start({}, { shipped: '--upload-pack=x' }), 'INVALID_ARGUMENT');
    await commit('More for S-01001', { 'src/more.js': 'x\n' });
    await git(['push', '--quiet', path.join(ws.root, 'remote', `${REPO}.git`), 'release/1.0'], seed);
    const several = await expectCode(() => start(), 'CONFLICT', /2 commits/);
    assert.equal(several.details.commits.length, 2);
    assert.equal(loadRun(ws.workspace, P, ID).replay, undefined, 'nothing is left behind');
  });
});

describe('the steps of a replay', () => {
  const repo = { name: 'a', prepared: true, cloneExists: true, featureBranch: 'f', currentBranch: 'f', dirty: false, changedFiles: 1, worktreeBlockers: [], headBlockers: [], pr: null };
  const facts = (/** @type {Record<string, any>} */ over = {}) => /** @type {any} */ ({ storyId: ID, storyRead: true, storyGaps: [], projectRepositories: ['a'], planRequired: true, plan: { exists: true, evaluated: true, stale: false, verdict: 'ready', rounds: 1, blocking: [], shouldFix: [] }, repos: [repo], replay: { of: 'S-01001', compared: false }, ...over });

  test('it ends with the comparison instead of a pull request, and can end early when stuck', () => {
    assert.equal(nextStep(facts()).step, 'compare-replay');
    assert.equal(nextStep(facts({ notADefect: true })).step, 'compare-replay');
    assert.equal(nextStep(facts({ replay: { of: 'S-01001', compared: true } })).step, 'report-replay');
    const stuck = nextStep(facts({ plan: { exists: true, evaluated: true, stale: false, verdict: 'not-ready', rounds: 6, blocking: ['P0: x'], shouldFix: [] } }));
    assert.match(String(stuck.details?.at(-1)), /replay compare .*--reason/);
  });
});
