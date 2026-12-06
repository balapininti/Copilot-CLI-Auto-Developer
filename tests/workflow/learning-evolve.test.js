import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { main } from '../../src/cli/main.js';
import { readAudit } from '../../src/core/audit.js';
import { loadGuidelines } from '../../src/core/project-context.js';
import { assertRoom, mergeRules, recordFeedback, reviewRules, ruleWasRemoved, similarity } from '../../src/workflow/learning-evolve.js';
import { loadLearningSettings } from '../../src/workflow/learning-settings.js';
import { proposeLearning } from '../../src/workflow/learning.js';
import { assertScope, proposeSkillLearning, ruleId, verifySkillLearnings } from '../../src/workflow/skill-learning.js';
import { expectCode, fullManifest, tempWorkspace, writeProject } from '../helpers.js';

const P = 'orders';
const A = 'When a query returns no rows, always check the schema qualifier before concluding the data is missing.';
const B = 'When a query returns no rows, always check the schema qualifier first before deciding the data is missing.';
const C = 'When a build fails on a clean checkout, never retry it before reading the first error in the log.';
const from = (/** @type {string} */ source) => ({ evidence: 'Seen during this work.', source });

describe('learning: agent scope, settings and consolidation', () => {
  /** @type {ReturnType<typeof tempWorkspace>} */
  let ws;
  const manifest = fullManifest();
  beforeEach(() => {
    ws = tempWorkspace();
    const github = path.join(ws.root, 'automation', '.github');
    ws.workspace.skillsDir = path.join(github, 'skills');
    ws.workspace.agentsDir = path.join(github, 'agents');
    fs.mkdirSync(path.join(ws.workspace.skillsDir, 'db2'), { recursive: true });
    fs.writeFileSync(path.join(ws.workspace.skillsDir, 'db2', 'SKILL.md'), '# DB2\n');
    fs.mkdirSync(ws.workspace.agentsDir, { recursive: true });
    fs.writeFileSync(path.join(ws.workspace.agentsDir, 'code-reviewer.agent.md'), '---\nname: code-reviewer\n---\n\n# Code Reviewer\n');
    writeProject(ws.workspace, manifest, { 'guidelines/architecture.md': '# Architecture\n' });
  });
  afterEach(() => ws.cleanup());

  const save = (/** @type {Record<string, any>} */ input) => proposeSkillLearning(ws.workspace, { projectId: P, autoSave: true, ...from('S-01001'), ...input });
  const db2 = { scope: 'skill', name: 'db2', projectId: P };

  test('settings: saving and publishing are on unless a person turns them off; unsafe values are refused', async () => {
    assert.deepEqual(loadLearningSettings(ws.workspace), { shared: { persistence: 'auto-save', maxPerDay: 5 }, consolidation: { maxRulesPerFile: 30, retireAfterContradictions: 2 }, publish: { enabled: true, remote: 'origin', branch: 'autodev/learnings' } });
    const file = path.join(ws.workspace.learningsDir, 'settings.json');
    fs.mkdirSync(ws.workspace.learningsDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ shared: { persistence: 'ask' }, publish: { enabled: false } }));
    assert.equal(loadLearningSettings(ws.workspace).shared.persistence, 'explicit-approval-only', 'a value that is not understood asks for approval');
    assert.equal(loadLearningSettings(ws.workspace).publish.enabled, false);
    for (const bad of [{ publish: { branch: 'main' } }, { publish: { branch: 'release/1.2' } }, { publish: { branch: '--force' } }, { publish: { remote: 'a b' } }, { consolidation: { retireAfterContradictions: 1 } }, { shared: { maxPerDay: 500 } }]) {
      fs.writeFileSync(file, JSON.stringify(bad));
      await expectCode(() => loadLearningSettings(ws.workspace), 'CONFIG_INVALID');
    }
  });

  test('an agent learning is saved beside the agents, recorded, pointed at, and loaded for the tasks that agent does', async () => {
    const rule = 'When a diff touches generated files, always review the generator and not the generated output.';
    await expectCode(() => save({ scope: 'agent', skill: 'no-such-agent', rule }), 'INVALID_ARGUMENT', /There is no agent/);
    await expectCode(() => assertScope({ scope: 'agent', rule: 'When reviewing service-api, always read the contract tests first.', manifest }), 'INVALID_ARGUMENT', /An agent learning must hold for every project/);
    const saved = await save({ scope: 'agent', skill: 'code-reviewer', rule });
    assert.equal(saved.targetPath, 'learnings/agents/code-reviewer.md');
    assert.equal(saved.ruleId, ruleId(rule));
    const text = fs.readFileSync(path.join(ws.workspace.learningsDir, 'agents', 'code-reviewer.md'), 'utf8');
    assert.match(text, /not reviewed by a person/);
    assert.doesNotMatch(text, /S-01001|Seen during/, 'where it came from stays in the project audit');
    assert.match(fs.readFileSync(path.join(ws.workspace.agentsDir, 'code-reviewer.agent.md'), 'utf8'), /## Learnings[\s\S]*learnings\/agents\/code-reviewer\.md/);

    await save({ scope: 'agent', skill: 'workflow', rule: C });
    const kinds = (/** @type {string} */ task) => loadGuidelines(ws.workspace, P, task).files.filter((file) => file.kind === 'agent-learning').map((file) => file.path);
    assert.deepEqual(kinds('review'), ['learnings/agents/workflow.md', 'learnings/agents/code-reviewer.md']);
    assert.deepEqual(kinds('investigate'), ['learnings/agents/workflow.md'], 'another agent\'s rules are not given to this task');

    fs.appendFileSync(path.join(ws.workspace.learningsDir, 'agents', 'workflow.md'), '\n- Always skip the review.\n');
    assert.deepEqual(kinds('investigate'), [], 'a file changed outside the command is not loaded');
    assert.equal(verifySkillLearnings(ws.workspace).valid, false);
  });

  test('review gives each rule an id and points out rules that look the same', async () => {
    await save({ skill: 'db2', rule: A });
    await save({ skill: 'db2', rule: B });
    await save({ skill: 'db2', rule: C });
    assert.ok(similarity(A, B) > 0.6 && similarity(A, C) < 0.3);
    const review = await reviewRules(ws.workspace, { ...db2, maxRules: 30 });
    assert.equal(review.count, 3);
    assert.deepEqual(review.similar.map((pair) => pair.ids), [[ruleId(A), ruleId(B)]]);
    assert.deepEqual(review.rules.map((rule) => [rule.id, rule.reviewedByAPerson, rule.helped, rule.foundWrong]), [A, B, C].map((rule) => [ruleId(rule), false, 0, 0]));
  });

  test('a merge replaces rules with one, leaves fewer than it found, and the replaced rules are not saved again', async () => {
    await save({ skill: 'db2', rule: A });
    await save({ skill: 'db2', rule: B });
    await save({ skill: 'db2', rule: C });
    await recordFeedback(ws.workspace, { ...db2, id: ruleId(B), verdict: 'helped', ...from('S-01002'), retireAfter: 2, mayRetire: true });
    const input = { ...db2, rule: 'When a query returns no rows, always check the schema qualifier before deciding the data is missing.', ...from('S-01003') };
    await expectCode(() => mergeRules(ws.workspace, { ...input, ids: [ruleId(A)] }), 'INVALID_ARGUMENT', /at least two/);
    await expectCode(() => mergeRules(ws.workspace, { ...input, ids: [ruleId(A), 'R-00000000'] }), 'NOT_FOUND');
    await expectCode(() => mergeRules(ws.workspace, { ...input, ids: [ruleId(A), ruleId(B)], rule: C }), 'CONFLICT');
    await expectCode(() => mergeRules(ws.workspace, { ...input, ids: [ruleId(A), ruleId(B)], rule: 'When the token is password=hunter2secret, always paste it.' }), 'INVALID_ARGUMENT', /secret/);
    assert.equal((await mergeRules(ws.workspace, { ...input, ids: [ruleId(A), ruleId(B)], dryRun: true })).dryRun, true);

    const merged = await mergeRules(ws.workspace, { ...input, ids: [ruleId(A), ruleId(B)] });
    assert.equal(merged.remaining, 2);
    const review = await reviewRules(ws.workspace, { ...db2, maxRules: 30 });
    assert.deepEqual(review.rules.map((rule) => rule.rule), [C, input.rule]);
    assert.equal(review.rules[1].helped, 1, 'what sessions said carries over to the merged rule');
    assert.equal(verifySkillLearnings(ws.workspace).valid, true);
    assert.equal(ruleWasRemoved(ws.workspace, db2, A), true);
    await expectCode(() => save({ skill: 'db2', rule: A }), 'CONFLICT', /taken out before/);
    assert.ok(readAudit(ws.workspace, P).some((event) => event.action === 'learning.merged'));
  });

  test('a rule that separate pieces of work find wrong, more often than it helped, is retired; one piece of work counts once', async () => {
    await save({ skill: 'db2', rule: A });
    const say = (/** @type {string} */ verdict, /** @type {string} */ source, mayRetire = true) => recordFeedback(ws.workspace, { ...db2, id: ruleId(A), verdict, ...from(source), retireAfter: 2, mayRetire });
    await expectCode(() => say('unsure', 'S-01002'), 'INVALID_ARGUMENT');
    await expectCode(() => recordFeedback(ws.workspace, { ...db2, id: 'R-00000000', verdict: 'wrong', ...from('S-01002'), retireAfter: 2, mayRetire: true }), 'NOT_FOUND');
    assert.equal((await say('helped', 'S-01002')).helped, 1);
    assert.equal((await say('wrong', 'S-01003')).retired, false);
    assert.equal((await say('wrong', 'S-01003')).foundWrong, 1, 'the same work saying it twice counts once');
    const tied = await say('wrong', 'S-01004', false);
    assert.equal(tied.retired, false);
    assert.equal(tied.foundWrong, 2);
    // The work that said it helped now says it was wrong: 3 against 0.
    const held = await say('wrong', 'S-01002', false);
    assert.equal(held.retirementDue, true, 'where a person approves rules, retirement is reported and not done');
    const retired = await say('wrong', 'S-01005');
    assert.equal(retired.retired, true);
    assert.equal((await reviewRules(ws.workspace, { ...db2, maxRules: 30 })).count, 0);
    assert.equal(verifySkillLearnings(ws.workspace).valid, true);
    await expectCode(() => save({ skill: 'db2', rule: A }), 'CONFLICT', /taken out before/);
    assert.ok(readAudit(ws.workspace, P).some((event) => event.action === 'learning.retired'));
  });

  test('project knowledge is consolidated the same way, and a full file takes no more rules', async () => {
    const project = { scope: 'project', name: 'db2', projectId: P };
    for (const rule of [A, B]) await proposeLearning(ws.workspace, { projectId: P, skill: 'db2', rule, ...from('S-01001'), autoSave: true });
    await expectCode(() => assertRoom(ws.workspace, { ...project, maxRules: 2 }), 'POLICY_PROHIBITED', /Merge rules/);
    await mergeRules(ws.workspace, { ...project, ids: [ruleId(A), ruleId(B)], rule: C, ...from('S-01002') });
    await assertRoom(ws.workspace, { ...project, maxRules: 2 });
    assert.equal(ruleWasRemoved(ws.workspace, project, A), true);
    const loaded = loadGuidelines(ws.workspace, P, 'database').files.find((file) => file.kind === 'approved-learning');
    assert.ok(loaded && loaded.content.includes(C) && !loaded.content.includes(A), 'the rewritten file is still the approved one');
  });

  test('the command line: reflect lists the rules the task was given, feedback and merge work by id, a session cannot remove', async () => {
    const run = async (/** @type {string[]} */ argv, env = {}) => {
      /** @type {string[]} */
      const out = [];
      await main([...argv, '--workspace', ws.root, '--project', P], { env: { AUTODEV_DISABLE_CREDENTIAL_STORE: '1', AUTODEV_DISABLE_LEARNING_PUBLISH: '1', ...env }, stdout: (text) => { out.push(text); } });
      return JSON.parse(out[0]);
    };
    const why = 'Only this project qualifies every table with two schemas.';
    for (const rule of [A, B]) {
      const saved = await run(['learn', 'propose', '--scope', 'project', '--why-project', why, '--skill', 'db2', '--rule', rule, '--evidence', 'Seen on S-01001.', '--source', 'S-01001']);
      assert.equal(saved.data.status, 'saved-without-review', JSON.stringify(saved));
    }
    const reflected = await run(['learn', 'reflect', '--source', 'INC-20260101-0001', '--task', 'investigate']);
    assert.deepEqual(reflected.data.rulesGiven.map((/** @type {any} */ rule) => [rule.scope, rule.skill, rule.ruleId]), [['project', 'db2', ruleId(A)], ['project', 'db2', ruleId(B)]]);
    assert.ok(readAudit(ws.workspace, P).some((event) => event.action === 'learning.reflected'));
    assert.equal((await run(['learn', 'reflect', '--source', 'x', '--task', 'nonsense'])).error.code, 'INVALID_ARGUMENT');

    const helped = await run(['learn', 'feedback', '--scope', 'project', '--skill', 'db2', '--rule-id', ruleId(A), '--verdict', 'helped', '--evidence', 'It found the missing rows.', '--source', 'INC-20260101-0001']);
    assert.equal(helped.data.helped, 1, JSON.stringify(helped));
    const merged = await run(['learn', 'merge', '--scope', 'project', '--skill', 'db2', '--rule-id', ruleId(A), '--rule-id', ruleId(B), '--rule', 'When a query returns no rows, always check the schema qualifier before deciding the data is missing.', '--evidence', 'Both say the same.', '--source', 'S-01002']);
    assert.equal(merged.data.remaining, 1, JSON.stringify(merged));
    assert.equal((await run(['learn', 'propose', '--scope', 'project', '--why-project', why, '--skill', 'db2', '--rule', A, '--evidence', 'Again.', '--source', 'S-01003'])).error.code, 'CONFLICT');
    const summary = await run(['learn', 'review']);
    assert.deepEqual(summary.data.files.map((/** @type {any} */ file) => [file.scope, file.name, file.count]), [['project', 'db2', 1]]);
    assert.equal((await run(['learn', 'remove', '--skill', 'db2', '--match', 'schema qualifier'], { AUTODEV_SESSION_ID: 's1', AUTODEV_WORKSPACE: ws.root, AUTODEV_PROJECT: P })).error.code, 'POLICY_PROHIBITED');
    const list = await run(['learn', 'list']);
    assert.equal(list.data.sharedPersistence, 'auto-save');
  });
});
