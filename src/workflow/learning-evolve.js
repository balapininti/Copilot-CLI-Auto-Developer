/**
 * Keeping learnings useful as they accumulate.
 *
 * Saving a rule is the easy half. Left alone, a learnings file only grows:
 * two sessions save the same lesson in different words, and a rule that
 * turned out to be wrong is followed for ever. Three things keep it in shape,
 * for project, skill and agent learnings alike:
 *
 *   review    lists the rules with a short id each, what sessions have said
 *             about them, and pairs that look like the same rule twice.
 *   feedback  a session that relied on a rule says it helped; a session that
 *             found it wrong says so, with evidence. A rule that separate
 *             pieces of work keep finding wrong, more often than it helped,
 *             is retired: taken out of the file and not saved again.
 *   merge     several rules that say the same thing are replaced by one.
 *             A merge always leaves fewer rules than it found.
 *
 * Nothing here edits a rule in place, and nothing here can add a rule
 * without the checks every proposed rule passes. Retiring and merging happen
 * without a person only where saving does (auto-save); where a person
 * approves each rule, they are reported to that person instead.
 */

import path from 'node:path';

import { appendAudit } from '../core/audit.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { sha256 } from '../core/hash.js';
import { atomicWriteJson, ensureDir, readJson, safeId } from '../core/state-store.js';
import { stateDirFor } from '../core/workspace.js';
import { readRemovedKnowledge, withKnowledgeFile } from './learning.js';
import { cleanLearning, parseRules, renderRules, ruleId, SCOPES, SHARED_SCOPES, wasRemoved, sharedTarget, withSharedFile } from './skill-learning.js';

/** Word overlap above which two rules are shown as possibly the same. */
const SIMILAR = 0.6;
const STOP = new Set(['when', 'always', 'never', 'the', 'and', 'for', 'that', 'this', 'with', 'before', 'after', 'into', 'from', 'not', 'are', 'has', 'have', 'does', 'its', 'any', 'all', 'you', 'then', 'than']);

/**
 * @typedef {{ scope: string, name: string, projectId: string }} Ref
 *   `name` is the knowledge area (project), the skill, or the agent.
 */

/**
 * @template T
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Ref} ref
 * @param {(file: { display: string, current: string | null, write: (content: string, droppedIds: string[]) => string }) => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
function open(workspace, ref, fn) {
  if (!SCOPES.includes(ref.scope)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `--scope must be one of: ${SCOPES.join(', ')}.`);
  if (ref.scope === 'project') return withKnowledgeFile(workspace, ref.projectId, ref.name, fn);
  // The shared write path records dropped rules itself.
  return withSharedFile(workspace, ref.scope, ref.name, ({ display, current, write }) => fn({ display, current, write: (content) => write(content) }));
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Ref} ref
 */
function feedbackFile(workspace, ref) {
  return ref.scope === 'project' ? path.join(stateDirFor(workspace, 'learning', ref.projectId), 'feedback.json') : path.join(workspace.stateDir, 'skill-learning', 'feedback.json');
}

/** @param {Ref} ref @param {string} id */
const feedbackKey = (ref, id) => `${ref.scope}/${ref.name}/${id}`;

/** @param {Array<{ source: string }>} entries */
const distinct = (entries) => new Set(entries.map((entry) => entry.source.toLowerCase())).size;

/** @param {string} rule */
function words(rule) {
  return new Set(rule.toLowerCase().split(/[^a-z0-9_.]+/).filter((word) => word.length > 2 && !STOP.has(word)));
}

/**
 * @param {string} a
 * @param {string} b
 */
export function similarity(a, b) {
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return 0;
  const shared = [...left].filter((word) => right.has(word)).length;
  return shared / (left.size + right.size - shared);
}

/**
 * Has this exact rule been taken out before?
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Ref} ref
 * @param {string} rule
 */
export function ruleWasRemoved(workspace, ref, rule) {
  const text = String(rule ?? '').replace(/\s+/g, ' ').trim();
  if (SHARED_SCOPES.includes(ref.scope)) return wasRemoved(workspace, sharedTarget(workspace, ref.scope, ref.name), text);
  return (readRemovedKnowledge(workspace, ref.projectId)[ref.name] ?? []).some((entry) => entry.id === ruleId(text));
}

/**
 * The rules in one learnings file, what sessions have said about each, and
 * pairs that look like duplicates.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Ref & { maxRules: number }} ref
 */
export function reviewRules(workspace, ref) {
  return open(workspace, ref, ({ display, current }) => {
    const { rules } = parseRules(current);
    const feedback = readJson(feedbackFile(workspace, ref), /** @type {Record<string, any>} */ ({}));
    /** @type {Array<{ ids: string[], overlap: number }>} */
    const similar = [];
    for (let a = 0; a < rules.length; a += 1) {
      for (let b = a + 1; b < rules.length; b += 1) {
        const overlap = similarity(rules[a].rule, rules[b].rule);
        if (overlap >= SIMILAR) similar.push({ ids: [rules[a].id, rules[b].id], overlap: Math.round(overlap * 100) / 100 });
      }
    }
    return {
      scope: ref.scope, name: ref.name, targetPath: display, count: rules.length, limit: ref.maxRules, full: rules.length >= ref.maxRules,
      rules: rules.map((entry) => {
        const said = feedback[feedbackKey(ref, entry.id)] ?? { helped: [], wrong: [] };
        return { id: entry.id, rule: entry.rule, reviewedByAPerson: !/not reviewed by a person/.test(entry.block), helped: distinct(said.helped), foundWrong: distinct(said.wrong) };
      }),
      similar,
    };
  });
}

/**
 * Refuse a new rule when its file is full. The way forward is to merge.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Ref & { maxRules: number }} ref
 */
export async function assertRoom(workspace, ref) {
  const review = await reviewRules(workspace, ref);
  if (!review.full) return;
  throw new AutoDevError(
    ErrorCodes.POLICY_PROHIBITED,
    `${review.targetPath} already holds ${review.count} rules, the most a learnings file may hold. Merge rules that say the same thing first (autodev learn review, then autodev learn merge), or tell the user.`,
    { details: { count: review.count, limit: review.limit, similar: review.similar } },
  );
}

/**
 * Record what a session found about a rule. May retire the rule.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Ref & { id: string, verdict: string, evidence: string, source: string, retireAfter: number, mayRetire: boolean }} input
 */
export async function recordFeedback(workspace, input) {
  if (input.verdict !== 'helped' && input.verdict !== 'wrong') throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, '--verdict must be "helped" or "wrong".');
  const id = safeId(String(input.id ?? ''), 'rule id');
  const { evidence, source } = cleanLearning({ rule: 'placeholder rule text', evidence: input.evidence, source: input.source });
  return open(workspace, input, async ({ display, current, write }) => {
    const { header, rules } = parseRules(current);
    const entry = rules.find((candidate) => candidate.id === id);
    if (!entry) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No rule ${id} in ${display}. List them with: autodev learn review`, { details: { ids: rules.map((candidate) => candidate.id) } });

    const file = feedbackFile(workspace, input);
    const all = readJson(file, /** @type {Record<string, any>} */ ({}));
    const key = feedbackKey(input, id);
    const said = all[key] ?? { helped: [], wrong: [] };
    // One piece of work counts once, however often it says so.
    for (const list of [said.helped, said.wrong]) {
      const at = list.findIndex((/** @type {any} */ item) => item.source.toLowerCase() === source.toLowerCase());
      if (at !== -1) list.splice(at, 1);
    }
    said[input.verdict === 'helped' ? 'helped' : 'wrong'].push({ source, at: new Date().toISOString() });
    all[key] = said;
    ensureDir(path.dirname(file));
    atomicWriteJson(file, all);

    const helped = distinct(said.helped);
    const foundWrong = distinct(said.wrong);
    const due = foundWrong >= input.retireAfter && foundWrong > helped;
    await appendAudit(workspace, input.projectId, { action: 'learning.feedback', outcome: 'success', details: { scope: input.scope, targetPath: display, ruleId: id, verdict: input.verdict, evidence, source, helped, foundWrong } });
    if (!due) return { recorded: true, ruleId: id, rule: entry.rule, helped, foundWrong, retired: false, retiresAt: input.retireAfter };
    if (!input.mayRetire) {
      return { recorded: true, ruleId: id, rule: entry.rule, helped, foundWrong, retired: false, retirementDue: true, next: 'Separate pieces of work have found this rule wrong. Rules here are changed by a person: tell the user, who can take it out with autodev learn remove.' };
    }
    const fileHash = write(renderRules(header, rules.filter((candidate) => candidate !== entry)), [id]);
    delete all[key];
    atomicWriteJson(file, all);
    await appendAudit(workspace, input.projectId, { action: 'learning.retired', outcome: 'success', details: { scope: input.scope, targetPath: display, ruleId: id, ruleHash: sha256(entry.rule), foundWrong, helped, fileHash } });
    return { recorded: true, ruleId: id, rule: entry.rule, helped, foundWrong, retired: true, from: display, next: 'This rule was retired: it is no longer given to sessions and will not be saved again. Tell the user which rule, and why.' };
  });
}

/**
 * Replace several rules that say the same thing with one.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {Ref & { ids: string[], rule: string, evidence: string, source: string, dryRun?: boolean }} input
 */
export async function mergeRules(workspace, input) {
  const ids = [...new Set((input.ids ?? []).map((id) => safeId(String(id), 'rule id')))];
  if (ids.length < 2) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'A merge replaces at least two rules: give --rule-id twice or more.');
  const { rule, evidence, source } = cleanLearning(input);
  return open(workspace, input, async ({ display, current, write }) => {
    const { header, rules } = parseRules(current);
    const missing = ids.filter((id) => !rules.some((entry) => entry.id === id));
    if (missing.length > 0) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No such rule in ${display}: ${missing.join(', ')}.`, { details: { ids: rules.map((entry) => entry.id) } });
    const kept = rules.filter((entry) => !ids.includes(entry.id));
    if (kept.some((entry) => entry.rule === rule)) throw new AutoDevError(ErrorCodes.CONFLICT, 'The merged rule is already in the file as another rule.');
    const today = new Date().toISOString().slice(0, 10);
    const merged = { id: ruleId(rule), rule, block: `- ${rule}\n  - Merged: ${today}, from ${ids.length} rules, automatically, not reviewed by a person` };
    if (input.dryRun) return { dryRun: true, wouldReplace: rules.filter((entry) => ids.includes(entry.id)).map((entry) => entry.rule), with: rule, in: display };
    const dropped = ids.filter((id) => id !== merged.id);
    const fileHash = write(renderRules(header, [...kept, merged]), dropped);

    // What sessions said about the old rules carries over to the one that replaces them.
    const file = feedbackFile(workspace, input);
    const all = readJson(file, /** @type {Record<string, any>} */ ({}));
    const carried = { helped: /** @type {any[]} */ ([]), wrong: /** @type {any[]} */ ([]) };
    for (const id of ids) {
      const said = all[feedbackKey(input, id)];
      if (said) {
        carried.helped.push(...said.helped);
        carried.wrong.push(...said.wrong);
        delete all[feedbackKey(input, id)];
      }
    }
    if (carried.helped.length + carried.wrong.length > 0) {
      all[feedbackKey(input, merged.id)] = carried;
      ensureDir(path.dirname(file));
      atomicWriteJson(file, all);
    }
    await appendAudit(workspace, input.projectId, { action: 'learning.merged', outcome: 'success', details: { scope: input.scope, targetPath: display, replaced: ids, ruleId: merged.id, evidence, source, fileHash } });
    return { merged: true, ruleId: merged.id, rule, replaced: ids.length, remaining: kept.length + 1, in: display, next: 'Tell the user which rules were merged and into what.' };
  });
}
