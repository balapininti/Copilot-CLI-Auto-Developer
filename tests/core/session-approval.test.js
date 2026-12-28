import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { main } from '../../src/cli/main.js';
import { Actions, getApproval, requestApproval } from '../../src/core/approvals.js';
import { evaluateToolCall, isReadCommand, ownCliWords } from '../../src/core/hook-policy.js';
import { keepGoing, readActivity, recordActivity, usageOf } from '../../src/core/session-activity.js';
import { AUTOMATION_ROOT } from '../../src/core/workspace.js';
import { fullManifest, tempWorkspace, writeProject } from '../helpers.js';

const CLI = `node "${path.join(AUTOMATION_ROOT, 'scripts', 'autodev.mjs')}"`;
const HOME = 'node "$env:AUTODEV_HOME\\scripts\\autodev.mjs"';
const ID = 'apr-0123456789ab';
const roots = { automationRoot: AUTOMATION_ROOT, workspaceRoot: path.resolve(path.sep, 'DevWorkspace') };
const call = (/** @type {string} */ command, toolName = 'powershell') => evaluateToolCall({ toolName, toolArgs: JSON.stringify({ command }), cwd: AUTOMATION_ROOT }, roots);

describe('recognising the command that asks for an approval', () => {
  test('the plain command, in the spellings the agents use', () => {
    for (const command of [`${HOME} approvals confirm ${ID}`, `& ${HOME} approvals confirm ${ID}`, `${CLI} approvals confirm ${ID} --project orders`, `node scripts/autodev.mjs approvals confirm ${ID}`]) {
      assert.deepEqual(call(command), { decision: 'ask-user', reason: null, approvalId: ID }, command);
    }
  });

  test('anything around it, or another program, is refused', () => {
    for (const command of [
      `${HOME} approvals confirm ${ID}; git status`, `${HOME} approvals confirm ${ID} && git push`, `echo y | ${HOME} approvals confirm ${ID}`,
      `${HOME} approvals confirm ${ID}\n${HOME} approvals confirm ${ID}`, `${HOME} approvals confirm ${ID} > out.txt`, `${HOME} approvals confirm $(cat id)`,
      `${HOME} approvals confirm ${ID} --workspace C:\\other`, `${HOME} approvals confirm`, `${HOME} approvals confirm ${ID} ${ID} x`,
      `node C:\\temp\\autodev.mjs approvals confirm ${ID}`, `cmd /c "autodev approvals confirm ${ID}"`, `${HOME} approvals "confirm" ${ID} &`,
      `${HOME} "approvals" 'confirm' ${ID} --dry-run`,
      `bash -c '${CLI} approvals confirm ${ID}'`,
    ]) assert.equal(call(command).decision, 'deny', command);
    assert.equal(call(`${HOME} approvals confirm ${ID}`, 'write_powershell').decision, 'deny', 'typed into a running shell');
  });

  test('review stays refused, and text that mentions the command is not mistaken for it', () => {
    for (const command of ['cat src/approvals/confirm.js', 'git commit -m "approvals: confirm before sending"']) assert.equal(call(command).decision, 'allow', command);
    assert.equal(call(`${HOME} approvals review ${ID}`).decision, 'deny');
    assert.equal(call(`${HOME} repo commit --story S-1 --repo a --message "document approvals confirm"`).decision, 'allow');
  });

  test('only commands that read are offered without a prompt', () => {
    for (const command of [`${HOME} next --story S-01234`, `${HOME} plan show --story S-01234`, `${HOME} approvals list`]) assert.equal(isReadCommand(command, roots), true, command);
    for (const command of [`${HOME} repo commit --story S-1`, `${HOME} next; rm -rf x`, `${HOME} next --workspace /tmp/x`, 'node other.mjs next', `${HOME} approvals confirm ${ID}`, 'git status']) assert.equal(isReadCommand(command, roots), false, command);
    for (const text of ['(Remove-Item C:\\x -Recurse)', '(./build.ps1)', '@(1)', '{ x }', '*']) assert.equal(isReadCommand(`${HOME} next --story ${text}`, roots), false, text);
    assert.equal(call(`${HOME} approvals confirm ${ID} --project (.\\x.ps1)`).decision, 'deny');
    assert.equal(ownCliWords(`${HOME} next --story "S-1"x`, roots), null, 'joined words are not guessed at');
  });
});

describe('approving in the session', () => {
  const ws = tempWorkspace();
  const env = { ...process.env, AUTODEV_WORKSPACE: ws.root, AUTODEV_SESSION_ID: 'sess-1', AUTODEV_PROJECT: 'orders', AUTODEV_DISABLE_CREDENTIAL_STORE: '1', COPILOT_ALLOW_ALL: '' };
  /** @type {string} */
  let id;
  const hook = (/** @type {string} */ command, over = {}, script = 'pre-tool-use.mjs') => {
    const result = spawnSync(process.execPath, [path.join(AUTOMATION_ROOT, 'scripts', 'hooks', script)], {
      input: JSON.stringify({ toolName: 'powershell', toolArgs: JSON.stringify({ command }), cwd: AUTOMATION_ROOT }), encoding: 'utf8', env: { ...env, ...over },
    });
    return { status: result.status, out: result.stdout ? JSON.parse(result.stdout) : null };
  };
  const run = async (/** @type {string[]} */ argv, over = {}) => {
    /** @type {string[]} */
    const out = [];
    await main([...argv, '--workspace', ws.root], { env: { ...env, ...over }, stdout: (text) => { out.push(text); } });
    return JSON.parse(out[0]);
  };
  const ask = async (action = Actions.CONFIRM_PLAN) => (await requestApproval(ws.workspace, { projectId: 'orders', action, summary: 'Confirm the plan of S-01001', payload: { plan: `The plan text ${Math.random()}` } })).id;

  before(() => { writeProject(ws.workspace, fullManifest()); });
  after(() => ws.cleanup());
  beforeEach(async () => { id = await ask(); });

  test('the user is shown the content, and accepting records the decision once', async () => {
    const asked = hook(`${CLI} approvals confirm ${id}`);
    assert.equal(asked.status, 0);
    assert.equal(asked.out.permissionDecision, 'ask');
    assert.match(asked.out.permissionDecisionReason, /Confirm the plan of S-01001[\s\S]*The plan text/);
    const done = await run(['approvals', 'confirm', id]);
    assert.equal(done.data.status, 'approved');
    assert.match(String(getApproval(ws.workspace, 'orders', id).decidedBy), /Copilot prompt/);
    assert.equal((await run(['approvals', 'confirm', id])).ok, false);
  });

  test('without the prompt, after a declined prompt, for another request, or in another session nothing is approved', async () => {
    assert.equal((await run(['approvals', 'confirm', id])).error.code, 'POLICY_PROHIBITED');
    hook(`${CLI} approvals confirm ${id}`); // declined: the command is not run, and the agent does something else
    hook('git status');
    assert.equal((await run(['approvals', 'confirm', id])).error.code, 'POLICY_PROHIBITED');
    const other = await ask();
    hook(`${CLI} approvals confirm ${other}`);
    assert.equal((await run(['approvals', 'confirm', id])).error.code, 'POLICY_PROHIBITED');
    hook(`${CLI} approvals confirm ${id}`);
    assert.equal((await run(['approvals', 'confirm', id], { AUTODEV_SESSION_ID: 'sess-2' })).error.code, 'POLICY_PROHIBITED');
    assert.equal(getApproval(ws.workspace, 'orders', id).status, 'pending');
  });

  test('a long plan does not push the accepted findings out of the prompt', async () => {
    const long = await requestApproval(ws.workspace, { projectId: 'orders', action: Actions.CONFIRM_PLAN, summary: 'Confirm', payload: { plan: 'p'.repeat(9000), findingsYouAccept: ['No test for a guest order'] } });
    const reason = hook(`${CLI} approvals confirm ${long.id}`).out.permissionDecisionReason;
    assert.match(reason, /No test for a guest order/);
    assert.match(reason, /NOT ALL SHOWN: "plan"/);
  });

  test('reading, or asking for another approval at the same moment, does not cancel one', async () => {
    const other = await ask();
    hook(`${CLI} approvals confirm ${id}`);
    hook(`${CLI} approvals confirm ${other}`);
    hook(`${CLI} next --story S-01001`);
    assert.equal((await run(['approvals', 'confirm', id])).data.status, 'approved');
    assert.equal((await run(['approvals', 'confirm', other])).data.status, 'approved');
  });

  test('creating a skill stays in a separate terminal, and so does everything when Copilot allows all or the project says so', async () => {
    assert.equal(hook(`${CLI} approvals confirm ${await ask(Actions.CREATE_SKILL)}`).out.permissionDecision, 'deny');
    assert.equal(hook(`${CLI} approvals confirm ${id}`, { COPILOT_ALLOW_ALL: 'true' }).out.permissionDecision, 'deny');
    writeProject(ws.workspace, fullManifest({ policies: { planReview: 'advisory', approvalPlace: 'separate-terminal' } }));
    try {
      assert.equal(hook(`${CLI} approvals confirm ${id}`).out.permissionDecision, 'deny');
    } finally {
      writeProject(ws.workspace, fullManifest());
    }
  });

  test('a command that needs approval tells the agent to ask here, and outside a session names the terminal', async () => {
    fs.writeFileSync(path.join(ws.root, 'c.json'), JSON.stringify({ criteria: [{ criterion: 'The total shows the member discount.', source: 'ticket', basis: 'Title of the story' }] }));
    const { updateRun } = await import('../../src/workflow/run-store.js');
    await updateRun(ws.workspace, 'orders', 'S-01002', (state) => { state.story = { id: 'S-01002', title: 'Discount', description: 'Member discount', acceptanceCriteria: null }; });
    const argv = ['story', 'criteria', '--story', 'S-01002', '--file', path.join(ws.root, 'c.json')];
    const inside = (await run(argv)).error;
    assert.equal(inside.code, 'APPROVAL_REQUIRED');
    assert.match(inside.details.howToApprove, new RegExp(`autodev approvals confirm ${inside.details.approvalId}$`));
    assert.match((await run([...argv, '--project', 'orders'], { AUTODEV_SESSION_ID: '', AUTODEV_PROJECT: '' })).error.details.howToApprove, /own terminal/);
  });

  test('reads skip the prompt only when the launcher says so', () => {
    assert.equal(hook(`${CLI} next --story S-01001`).out, null);
    assert.equal(hook(`${CLI} next --story S-01001`, { AUTODEV_ALLOW_READS: '1' }).out.permissionDecision, 'allow');
    assert.equal(hook('git status', { AUTODEV_ALLOW_READS: '1' }).out, null);
  });

  test('when Copilot is about to ask, only a command that reads is answered for', () => {
    const at = (/** @type {string} */ command, over = {}) => hook(command, { AUTODEV_ALLOW_READS: '1', ...over }, 'permission-request.mjs');
    assert.deepEqual(at(`${CLI} next --story S-01001`), { status: 0, out: { behavior: 'allow' } });
    for (const command of [`${CLI} approvals confirm ${id}`, `${CLI} pr create --story S-1 --all`, `${CLI} next; git status`, 'git status', 'git push']) assert.deepEqual(at(command), { status: 0, out: null }, command);
    assert.deepEqual(at(`${CLI} next --story S-01001`, { AUTODEV_ALLOW_READS: '' }), { status: 0, out: null });
    const raw = (/** @type {string} */ input) => spawnSync(process.execPath, [path.join(AUTOMATION_ROOT, 'scripts', 'hooks', 'permission-request.mjs')], { input, encoding: 'utf8', env: { ...env, AUTODEV_ALLOW_READS: '1' } });
    const command = `${CLI} next --story S-01001`;
    assert.match(raw(JSON.stringify({ toolName: 'powershell', toolInput: { command } })).stdout, /allow/);
    for (const input of ['not json', JSON.stringify({ toolName: 'powershell', toolInput: { command, requestSandboxBypass: true } }), JSON.stringify({ toolName: 'powershell', toolArgs: JSON.stringify({ command, requestSandboxBypass: true }) })]) {
      const result = raw(input);
      assert.deepEqual([result.status, result.stdout], [0, ''], input);
    }
  });

  test('the end-of-turn hook sends the agent back once per step, and never when the user is awaited', () => {
    const base = { projectId: 'orders', storyId: 'S-01001', step: 'implement', repository: 'service-api', title: 'Write the change', actor: 'auto-developer', asksUser: false };
    recordActivity(ws.workspace, 'sess-1', base);
    assert.equal(hook('', {}, 'agent-stop.mjs').out.decision, 'block');
    assert.equal(hook('', {}, 'agent-stop.mjs').out, null, 'the second time it may stop');
    recordActivity(ws.workspace, 'sess-1', { ...base, step: 'test' });
    assert.equal(hook('', { AUTODEV_KEEP_GOING: '0' }, 'agent-stop.mjs').out, null);
    assert.equal(hook('', {}, 'agent-stop.mjs').out.decision, 'block');
    recordActivity(ws.workspace, 'sess-1', { ...base, step: 'wait-for-approval', asksUser: true });
    assert.equal(hook('', {}, 'agent-stop.mjs').out, null);
    assert.equal(keepGoing(readActivity(ws.workspace, 'sess-1'), true), null);
    assert.match(hook('', { AUTODEV_SESSION_ID: 'sess-9' }, 'session-start.mjs').out.additionalContext, /orders[\s\S]*S-01001/);
  });

  test('usage counts skills and agents by name and keeps nothing of what was asked', async () => {
    assert.deepEqual(usageOf({ toolName: 'task', toolArgs: { agent_type: 'plan-reviewer', prompt: 'private words' } }), { kind: 'agent', name: 'plan-reviewer' });
    const script = path.join(AUTOMATION_ROOT, 'scripts', 'hooks', 'pre-tool-use.mjs');
    spawnSync(process.execPath, [script], { input: JSON.stringify({ toolName: 'skill', toolArgs: { skill: 'agility', note: 'private words' } }), env });
    const report = (await run(['usage', 'report'])).data;
    assert.deepEqual(report.used.map((/** @type {any} */ row) => [row.kind, row.name, row.times]), [['skill', 'agility', 1]]);
    assert.ok(report.neverUsed.skills.includes('db2'));
    const dir = path.join(ws.workspace.stateDir, 'usage');
    assert.ok(!fs.readdirSync(dir).some((file) => fs.readFileSync(path.join(dir, file), 'utf8').includes('private')));
  });
});
