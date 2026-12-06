/**
 * Where a learning belongs: the project, or the skill.
 *
 *   project scope   projects/<id>/knowledge/<area>/approved.md   (learning.js)
 *                   true for this project: its repositories, services, schemas,
 *                   conventions. Loaded only for this project.
 *   skill scope     .github/skills/<skill>/learnings.md          (this file)
 *                   true wherever the skill is used. Loaded for every project.
 *
 * The scope is checked in code, in both directions:
 *   - a skill learning may not name anything that belongs to the proposing
 *     project (assertScope). Its evidence and source stay in that project's
 *     approval and audit records and are never written to the shared file,
 *     so nothing about one project reaches another through a skill.
 *   - a project learning that names nothing of the project is refused unless
 *     the proposer says why it is specific to the project.
 *
 * The write path mirrors learning.js: one function writes the file and its
 * integrity record, a person approves the exact text unless the project has
 * opted in to saving without review, and a file that does not match its
 * record is not loaded. The integrity record lives beside the skills
 * (learnings-integrity.json) so that learnings travel with the repository.
 */

import fs from 'node:fs';
import path from 'node:path';

import { Actions, consumeApproval, getApproval, requestApproval } from '../core/approvals.js';
import { appendAudit } from '../core/audit.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { sha256 } from '../core/hash.js';
import { containsSecret, redactString } from '../core/redact.js';
import { atomicWriteFile, atomicWriteJson, ensureDir, readJson, safeId, withLock } from '../core/state-store.js';
import { stateDirFor } from '../core/workspace.js';

export const SCOPES = Object.freeze(['project', 'skill']);
export const SKILL_LEARNINGS_FILE = 'learnings.md';
/** Skill learnings saved without review, per day, across all projects. */
export const MAX_AUTO_SAVED_SKILL_PER_DAY = 5;

const MAX_RULE_LENGTH = 800;
const TICKET_ID = /\b[A-Z]{1,4}-\d{3,}\b/;
const POINTER_HEADING = '## Learnings';
const POINTER = `\n${POINTER_HEADING}\n\nRules learned while using this skill are in \`${SKILL_LEARNINGS_FILE}\` in this folder. They hold for every project. \`autodev context\` includes them; read them before using the skill.\n`;

/**
 * Names that belong to one project. A rule that uses one is about that project.
 * @param {Record<string, any>} manifest
 * @returns {string[]}
 */
export function projectTerms(manifest) {
  const terms = [
    manifest.id,
    manifest.name,
    ...(manifest.repositories ?? []).map((/** @type {any} */ repo) => repo.name),
    ...(manifest.services ?? []).flatMap((/** @type {any} */ service) => [service.name, ...(service.aliases ?? [])]),
    ...(manifest.database?.schemas ?? []),
    ...(manifest.agility?.teamNames ?? []),
  ];
  return [...new Set(terms.filter((term) => typeof term === 'string' && term.trim().length >= 3).map((term) => term.trim()))];
}

/**
 * @param {string} text
 * @param {string[]} terms
 * @returns {string[]} the project names the text uses, and any ticket id
 */
export function projectTermsIn(text, terms) {
  const found = terms.filter((term) => new RegExp(`(^|[^A-Za-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`, 'i').test(text));
  const ticket = TICKET_ID.exec(text);
  return ticket ? [...found, ticket[0]] : found;
}

/**
 * Refuse a learning filed under the wrong scope.
 * @param {{ scope: string, rule: string, manifest: Record<string, any>, whyProject?: string | null }} input
 */
export function assertScope(input) {
  if (!SCOPES.includes(input.scope)) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, '--scope is required: "project" for a rule about this project, "skill" for a rule that holds wherever the skill is used.');
  }
  const named = projectTermsIn(String(input.rule ?? ''), projectTerms(input.manifest));
  if (input.scope === 'skill' && named.length > 0) {
    throw new AutoDevError(
      ErrorCodes.INVALID_ARGUMENT,
      `A skill learning must hold for every project, and this rule names something of this project: ${named.join(', ')}. File it with --scope project, or, if the lesson really is general, restate the rule without those names.`,
      { details: { named } },
    );
  }
  if (input.scope === 'project' && named.length === 0 && String(input.whyProject ?? '').trim().length < 10) {
    throw new AutoDevError(
      ErrorCodes.INVALID_ARGUMENT,
      'This rule names no repository, service, schema or team of this project. If it holds wherever the skill is used, file it with --scope skill. If it is specific to this project, say why with --why-project "<what about this project makes it true>".',
    );
  }
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 */
function integrityPath(workspace) {
  return path.join(workspace.skillsDir, 'learnings-integrity.json');
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} skill
 */
function skillFolder(workspace, skill) {
  const dir = path.join(workspace.skillsDir, safeId(skill, 'skill name'));
  if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
    const known = fs.existsSync(workspace.skillsDir) ? fs.readdirSync(workspace.skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort() : [];
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `There is no skill "${skill}". Use one of: ${known.join(', ')}.`);
  }
  return dir;
}

/** @param {string} skill */
const displayTarget = (skill) => `skills/${skill}/${SKILL_LEARNINGS_FILE}`;

/**
 * @param {string} file
 * @returns {string | null}
 */
function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} skill
 * @param {string | null} current
 */
function assertRecordedBase(workspace, skill, current) {
  if (current === null || readJson(integrityPath(workspace), /** @type {Record<string, string>} */ ({}))[skill] === sha256(current)) return;
  throw new AutoDevError(
    ErrorCodes.INTEGRITY_VIOLATION,
    `${displayTarget(skill)} was created or changed outside "autodev learn", so nothing can be added to it. A person must restore the recorded content or remove the file first.`,
    { details: { targetPath: displayTarget(skill), howToCheck: 'autodev learn verify' } },
  );
}

/**
 * Write a skill's learnings and the integrity record, and make sure the skill
 * points at them. The only place any of the three is written.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} skill
 * @param {string} content
 */
function writeSkillLearnings(workspace, skill, content) {
  const dir = skillFolder(workspace, skill);
  atomicWriteFile(path.join(dir, SKILL_LEARNINGS_FILE), content);
  const integrity = readJson(integrityPath(workspace), /** @type {Record<string, string>} */ ({}));
  integrity[skill] = sha256(content);
  atomicWriteJson(integrityPath(workspace), integrity);
  const skillFile = path.join(dir, 'SKILL.md');
  const body = fs.readFileSync(skillFile, 'utf8');
  if (!body.includes(POINTER_HEADING)) atomicWriteFile(skillFile, `${body.replace(/\s*$/, '\n')}${POINTER}`);
  return integrity[skill];
}

/**
 * @param {{ rule: string, evidence: string, source: string }} input
 */
function clean(input) {
  const rule = String(input.rule ?? '').replace(/\s+/g, ' ').trim();
  const evidence = String(input.evidence ?? '').replace(/\s+/g, ' ').trim();
  const source = String(input.source ?? '').replace(/\s+/g, ' ').trim();
  if (rule.length < 10 || rule.length > MAX_RULE_LENGTH) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `A learning is one specific rule of 10 to ${MAX_RULE_LENGTH} characters.`);
  }
  if (!evidence || !source) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'A learning needs both --evidence (what showed it to be true) and --source (story, incident or review it came from).');
  }
  for (const [label, text] of [['rule', rule], ['evidence', evidence], ['source', source]]) {
    if (containsSecret(text) || redactString(text, { pii: true }) !== text) {
      throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `The ${label} appears to contain a secret or personal data. Rephrase it without them.`);
    }
  }
  return { rule, evidence, source };
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @param {string} approvalId
 */
function proposalFile(workspace, projectId, approvalId) {
  return path.join(stateDirFor(workspace, 'learning', projectId), 'proposals', `${safeId(approvalId, 'approval id')}.json`);
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 */
function autoSavedFile(workspace) {
  return path.join(workspace.stateDir, 'skill-learning', 'auto-saved.json');
}

/**
 * @param {string | null} current
 * @param {string} skill
 * @param {string} rule
 * @param {string} note
 */
function entryFor(current, skill, rule, note) {
  const header = current === null ? `# Learnings: ${skill}\n\nRules learned while using this skill that hold for every project. Do not edit this file directly; use \`autodev learn propose --scope skill\`.\n` : '';
  return `${header}\n- ${rule}\n  - ${note}\n`;
}

/**
 * Propose a learning for a skill. Call assertScope first.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, skill: string, rule: string, evidence: string, source: string, autoSave?: boolean }} input
 * @returns {Promise<Record<string, any>>}
 */
export async function proposeSkillLearning(workspace, input) {
  const { rule, evidence, source } = clean(input);
  const dir = skillFolder(workspace, input.skill);
  const absolute = path.join(dir, SKILL_LEARNINGS_FILE);
  const target = displayTarget(input.skill);
  const today = new Date().toISOString().slice(0, 10);

  if (input.autoSave) {
    return withLock(`${integrityPath(workspace)}.lock`, async () => {
      const current = readOrNull(absolute);
      assertRecordedBase(workspace, input.skill, current);
      const log = readJson(autoSavedFile(workspace), /** @type {any[]} */ ([]));
      const savedToday = log.filter((/** @type {any} */ entry) => entry.at.startsWith(today)).length;
      if (savedToday >= MAX_AUTO_SAVED_SKILL_PER_DAY) {
        throw new AutoDevError(ErrorCodes.POLICY_PROHIBITED, `Skill learnings saved without review are limited to ${MAX_AUTO_SAVED_SKILL_PER_DAY} a day, and that limit is reached. Tell the user; do not look for another way to save it.`, { details: { savedToday, limit: MAX_AUTO_SAVED_SKILL_PER_DAY } });
      }
      if (current !== null && current.includes(`- ${rule}\n`)) throw new AutoDevError(ErrorCodes.CONFLICT, 'That rule is already in the skill\'s learnings.');
      const entry = entryFor(current, input.skill, rule, `Saved: ${today}, automatically, not reviewed by a person`);
      const fileHash = writeSkillLearnings(workspace, input.skill, `${current ?? ''}${entry}`);
      ensureDir(path.dirname(autoSavedFile(workspace)));
      atomicWriteJson(autoSavedFile(workspace), [...log, { at: new Date().toISOString(), skill: input.skill, rule }].slice(-500));
      await appendAudit(workspace, input.projectId, { action: 'learning.written', outcome: 'success', details: { scope: 'skill', autoSaved: true, approvalId: null, targetPath: target, evidence, source, additionHash: sha256(entry), fileHash } });
      return {
        saved: true, autoSaved: true, scope: 'skill', approvalId: null, status: 'saved-without-review', targetPath: target, createsFile: current === null,
        diff: entry.split('\n').map((line) => `+ ${line}`).join('\n'), evidence, source, savedToday: savedToday + 1, dailyLimit: MAX_AUTO_SAVED_SKILL_PER_DAY,
        next: 'Saved to the skill, for every project. Tell the user what was saved and that they can remove it: autodev learn remove --scope skill --skill <skill> --match "<part of the rule>"',
      };
    });
  }

  const current = readOrNull(absolute);
  assertRecordedBase(workspace, input.skill, current);
  const addition = entryFor(current, input.skill, rule, `Proposed: ${today}`);
  const payload = { scope: 'skill', targetPath: target, baseHash: current === null ? null : sha256(current), addition };
  const approval = await requestApproval(workspace, { projectId: input.projectId, action: Actions.LEARNING_WRITE, summary: `Save a learning to the ${input.skill} skill, for every project`, payload });
  const file = proposalFile(workspace, input.projectId, approval.id);
  ensureDir(path.dirname(file));
  atomicWriteJson(file, { approvalId: approval.id, projectId: input.projectId, scope: 'skill', skill: input.skill, payload, evidence, source, stagedAt: new Date().toISOString() });
  return {
    approvalId: approval.id, status: approval.status, scope: 'skill', targetPath: target, createsFile: current === null,
    diff: addition.split('\n').map((line) => `+ ${line}`).join('\n'), evidence, source,
    next: `A person reviews it in their own terminal: autodev approvals review ${approval.id} --project ${input.projectId}. Then: autodev learn apply --approval ${approval.id}`,
  };
}

/**
 * Write an approved skill learning. Called by applyLearning for a proposal staged with scope "skill".
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, approvalId: string, proposal: Record<string, any>, dryRun?: boolean }} input
 */
export async function applySkillLearning(workspace, input) {
  const { payload, skill } = input.proposal;
  if (payload.targetPath !== displayTarget(skill)) throw new AutoDevError(ErrorCodes.INTEGRITY_VIOLATION, 'The staged learning targets a path outside the skill\'s learnings file.');
  const absolute = path.join(skillFolder(workspace, skill), SKILL_LEARNINGS_FILE);
  return withLock(`${integrityPath(workspace)}.lock`, async () => {
    const current = readOrNull(absolute);
    assertRecordedBase(workspace, skill, current);
    if ((current === null ? null : sha256(current)) !== payload.baseHash) {
      throw new AutoDevError(ErrorCodes.CONFLICT, 'The skill\'s learnings changed after this one was proposed. Propose it again so the approval matches the current file.', { details: { targetPath: payload.targetPath } });
    }
    if (input.dryRun) return { dryRun: true, approvalStatus: getApproval(workspace, input.projectId, input.approvalId).status, wouldAppendTo: payload.targetPath, text: payload.addition };
    await consumeApproval(workspace, { projectId: input.projectId, id: input.approvalId, action: Actions.LEARNING_WRITE, payload });
    const fileHash = writeSkillLearnings(workspace, skill, `${current ?? ''}${payload.addition}`);
    fs.rmSync(proposalFile(workspace, input.projectId, input.approvalId), { force: true });
    await appendAudit(workspace, input.projectId, { action: 'learning.written', outcome: 'success', details: { scope: 'skill', approvalId: input.approvalId, targetPath: payload.targetPath, evidence: input.proposal.evidence, source: input.proposal.source, additionHash: sha256(payload.addition), fileHash } });
    return { written: true, scope: 'skill', targetPath: payload.targetPath, approvalId: input.approvalId };
  });
}

/**
 * Remove one skill learning. For a person.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, skill: string, match: string, removedBy: string, dryRun?: boolean }} input
 */
export async function removeSkillLearning(workspace, input) {
  const match = String(input.match ?? '').trim();
  if (match.length < 8) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, '--match is a distinctive part of the rule to remove, at least 8 characters.');
  const absolute = path.join(skillFolder(workspace, input.skill), SKILL_LEARNINGS_FILE);
  return withLock(`${integrityPath(workspace)}.lock`, async () => {
    const current = readOrNull(absolute);
    if (current === null) throw new AutoDevError(ErrorCodes.NOT_FOUND, `The ${input.skill} skill has no learnings.`);
    assertRecordedBase(workspace, input.skill, current);
    const blocks = current.split(/\n(?=- )/);
    const hits = blocks.map((block, index) => ({ block, index })).filter(({ block, index }) => index > 0 && block.split('\n')[0].includes(match));
    if (hits.length === 0) throw new AutoDevError(ErrorCodes.NOT_FOUND, 'No learning matches that text.', { details: { rules: blocks.slice(1).map((block) => block.split('\n')[0].slice(2)) } });
    if (hits.length > 1) throw new AutoDevError(ErrorCodes.CONFLICT, 'More than one learning matches. Give a longer, more specific --match.', { details: { matches: hits.map(({ block }) => block.split('\n')[0].slice(2)) } });
    const removed = hits[0].block.split('\n')[0].slice(2);
    if (input.dryRun) return { dryRun: true, wouldRemove: removed, from: displayTarget(input.skill) };
    const fileHash = writeSkillLearnings(workspace, input.skill, `${blocks.filter((_, index) => index !== hits[0].index).join('\n').replace(/\n+$/, '')}\n`);
    await appendAudit(workspace, input.projectId, { action: 'learning.removed', outcome: 'success', details: { scope: 'skill', targetPath: displayTarget(input.skill), removedBy: input.removedBy, ruleHash: sha256(removed), fileHash } });
    return { removed, from: displayTarget(input.skill), remaining: blocks.length - 2 };
  });
}

/**
 * A skill's learnings, if they are exactly what was recorded.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} skill
 * @returns {{ state: 'absent' } | { state: 'ok', path: string, content: string } | { state: 'rejected', path: string }}
 */
export function readSkillLearnings(workspace, skill) {
  const content = readOrNull(path.join(workspace.skillsDir, skill, SKILL_LEARNINGS_FILE));
  if (content === null) return { state: 'absent' };
  const recorded = readJson(integrityPath(workspace), /** @type {Record<string, string>} */ ({}))[skill];
  return recorded === sha256(content) ? { state: 'ok', path: displayTarget(skill), content } : { state: 'rejected', path: displayTarget(skill) };
}

/**
 * Compare every skill's learnings with the integrity record.
 * @param {import('../core/workspace.js').Workspace} workspace
 */
export function verifySkillLearnings(workspace) {
  const integrity = readJson(integrityPath(workspace), /** @type {Record<string, string>} */ ({}));
  /** @type {Array<{ path: string, state: string }>} */
  const files = [];
  const skills = fs.existsSync(workspace.skillsDir) ? fs.readdirSync(workspace.skillsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  for (const skill of new Set([...skills, ...Object.keys(integrity)])) {
    const content = readOrNull(path.join(workspace.skillsDir, skill, SKILL_LEARNINGS_FILE));
    if (content === null && !integrity[skill]) continue;
    files.push({ path: displayTarget(skill), state: content === null ? 'missing' : !integrity[skill] ? 'never-recorded' : integrity[skill] === sha256(content) ? 'recorded' : 'modified-outside-autodev' });
  }
  return { valid: files.every((file) => file.state === 'recorded'), files };
}
