/**
 * Acceptance criteria for a story that has none, and the questions settled
 * with the user before a plan is written.
 *
 * Many tickets carry a title and a few lines. The agent works out what "done"
 * means from the ticket and the code, says where each criterion comes from,
 * and the user approves the exact list. From then on it is the story's
 * acceptance criteria here. The ticket itself is not changed.
 *
 * A defect needs more care. The code that has the defect cannot show what is
 * right, and neither can its history: it may have been wrong from the first
 * day. So each criterion of a defect sets what happens today against what
 * should happen, and what should happen has to rest on something else.
 */

import { Actions, enforcePolicy, Policy } from '../core/approvals.js';
import { appendAudit } from '../core/audit.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { hashOf } from '../core/hash.js';
import { redactString } from '../core/redact.js';
import { addHistory, loadRun, updateRun } from './run-store.js';

/**
 * Where a criterion comes from. An assumption is shown to the user as one.
 * data: rows read from the database. document: a wiki page, contract, regulation or legacy program that states the rule.
 */
export const CRITERION_SOURCES = Object.freeze(['ticket', 'comment', 'code', 'data', 'document', 'user', 'assumption']);
/** What does not show that behaviour is right: the code under suspicion, and a guess. */
const NOT_PROOF = new Set(['code', 'assumption']);
const MAX_CRITERIA = 30;

const clean = (/** @type {unknown} */ value, /** @type {number} */ max) => redactString(String(value ?? '').replace(/\s+/g, ' ').trim(), { pii: true }).slice(0, max);

/**
 * The part of a ticket the criteria were drawn from, as a fingerprint.
 * @param {{ title?: string | null, description?: string | null }} story
 */
export const ticketHash = (story) => hashOf({ title: story.title ?? '', description: String(story.description ?? '').slice(0, 12_000) });

/** @param {string} storyId */
export const isDefect = (storyId) => /^D-/i.test(storyId);

/** @param {unknown} value @param {number} [max] */
const textList = (value, max = 20) => (Array.isArray(value) ? value : []).slice(0, max).map((item) => clean(item, 400)).filter(Boolean);

/**
 * Questions and the user's answers to them.
 * @param {unknown} input
 * @returns {Array<{ question: string, answer: string }>}
 */
function normalizeAnswers(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 20) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Answers are a JSON array of 1 to 20 items: [ { "question": "…", "answer": "…" } ]');
  }
  return input.map((item, index) => {
    const question = clean(item?.question, 400);
    const answer = clean(item?.answer, 1000);
    if (question.length < 8 || answer.length < 1) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `answers[${index}] needs a question and the user's answer.`);
    return { question, answer };
  });
}

/**
 * Keep the answers with the story, once each: the same file is given again when an approval is used.
 * @param {Record<string, any>} run
 * @param {Array<{ question: string, answer: string }>} answers
 * @param {string | null} nothingUnclear
 */
function keepAnswers(run, answers, nothingUnclear) {
  const before = (run.clarifications?.answers ?? []).filter((/** @type {{ question: string }} */ old) => !answers.some((item) => item.question === old.question));
  run.clarifications = { answers: [...before, ...answers].slice(-40), nothingUnclear, at: new Date().toISOString() };
  addHistory(run, 'clarified', { questions: answers.length });
}

/**
 * @param {any} input { criteria: [{ criterion, today?, source, basis }], outOfScope?: string[], checked?: string[], alsoSeen?: string[] }
 * @param {{ defect?: boolean }} [options]
 */
export function normalizeCriteria(input, options = {}) {
  const list = Array.isArray(input) ? input : input?.criteria;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CRITERIA) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Give 1 to ${MAX_CRITERIA} criteria: { "criteria": [ { "criterion": "…", "source": "${CRITERION_SOURCES.join('|')}", "basis": "…" } ], "outOfScope": [ "…" ] }`);
  }
  const criteria = list.map((item, index) => {
    const criterion = clean(item?.criterion, 600);
    const basis = clean(item?.basis, 400);
    const source = String(item?.source ?? '').toLowerCase();
    const today = clean(item?.today, 600);
    if (criterion.length < 15) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `criteria[${index}].criterion must say what can be observed when it is met.`);
    if (!CRITERION_SOURCES.includes(source)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `criteria[${index}].source must be one of ${CRITERION_SOURCES.join(', ')}.`);
    if (basis.length < 8) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `criteria[${index}].basis must say what it rests on: the words of the ticket, the file and line, the user's answer, or why it is assumed.`);
    if (options.defect && today && source === 'code') {
      throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `criteria[${index}] changes what the code does today, so the code cannot be what shows the new behaviour is right; it may have been wrong from the start. Name what does (ticket, comment, data, document, user), ask the user, or mark it as an assumption.`);
    }
    return { criterion, ...(today ? { today } : {}), source, basis };
  });
  const checked = textList(input?.checked);
  const alsoSeen = textList(input?.alsoSeen);
  if (options.defect) {
    if (!criteria.some((item) => item.today)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'For a defect, say in "today" what happens now for each criterion that changes it. The user compares the two.');
    if (checked.length === 0 || !Array.isArray(input?.alsoSeen)) {
      throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'For a defect, also give "checked": [ "what you looked at: the ticket\'s pictures, records compared, code read" ] and "alsoSeen": [ "anything else that looks wrong and the ticket does not mention" ], which is [] when you looked and found nothing.');
    }
  }
  const outOfScope = (Array.isArray(input?.outOfScope) ? input.outOfScope : []).slice(0, 20).map((/** @type {unknown} */ item) => clean(item, 300)).filter(Boolean);
  return { criteria, outOfScope, checked, alsoSeen };
}

/**
 * Propose the criteria; record them once the user has approved exactly these.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId: string, input: unknown, approvalId?: string | null, dryRun?: boolean }} given
 */
export async function proposeCriteria(workspace, given) {
  const { projectId, storyId } = given;
  const run = loadRun(workspace, projectId, storyId);
  if (!run.story) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Read the story first: autodev agility story ${storyId}`);
  if (run.story.acceptanceCriteria && run.story.acceptanceCriteriaSource !== 'approved') {
    throw new AutoDevError(ErrorCodes.CONFLICT, `${storyId} has acceptance criteria on the ticket. They are used as they are; if they are wrong or incomplete, raise it with the user, who changes the ticket.`);
  }
  const { criteria, outOfScope, checked, alsoSeen } = normalizeCriteria(given.input, { defect: isDefect(storyId) });
  const asked = /** @type {any} */ (given.input)?.questions;
  const answers = Array.isArray(asked) && asked.length > 0 ? normalizeAnswers(asked) : [];
  const assumed = criteria.filter((item) => item.source === 'assumption').length;
  const gate = await enforcePolicy(workspace, {
    projectId, action: Actions.CONFIRM_CRITERIA, policy: run.replay ? Policy.ALLOWED : Policy.APPROVAL_REQUIRED, // nobody is asked in a replay: nothing leaves it
    summary: `Work on ${storyId} ("${String(run.story.title ?? '').slice(0, 100)}") to these ${criteria.length} acceptance criteria${assumed > 0 ? `, ${assumed} of them assumed` : ''}`,
    payload: {
      storyId,
      acceptanceCriteria: criteria.map((item, index) => `${index + 1}. ${item.today ? `TODAY: ${item.today}\n     SHOULD BE: ` : ''}${item.criterion}\n     ${item.source === 'assumption' ? 'ASSUMED' : `from the ${item.source}`}: ${item.basis}`).join('\n'),
      outOfScope: outOfScope.length > 0 ? outOfScope.map((/** @type {string} */ item) => `- ${item}`).join('\n') : 'nothing stated',
      ...(alsoSeen.length > 0 ? { alsoLooksWrongButNotInTheTicket: alsoSeen.map((item) => `- ${item}`).join('\n') } : {}),
      ...(checked.length > 0 ? { checked: checked.map((item) => `- ${item}`).join('\n') } : {}),
      ...(answers.length > 0 ? { yourAnswers: answers.map((item) => `- ${item.question}\n  ${item.answer}`).join('\n') } : {}),
    },
    approvalId: given.approvalId ?? null, dryRun: given.dryRun,
  });
  if (!gate.proceed) return { dryRun: true, storyId, criteria, outOfScope, checked, alsoSeen, answers };

  const text = [
    ...criteria.map((item, index) => `${index + 1}. ${item.criterion}`),
    ...(outOfScope.length > 0 ? ['', `Out of scope: ${outOfScope.join('; ')}`] : []),
  ].join('\n');
  await updateRun(workspace, projectId, storyId, (current) => {
    current.criteria = { text, items: criteria, outOfScope, checked, alsoSeen, ticketHash: ticketHash(current.story), approvalId: gate.approvalId, at: new Date().toISOString() };
    current.story.acceptanceCriteria = text;
    current.story.acceptanceCriteriaSource = 'approved';
    current.notADefect = null;
    if (answers.length > 0) keepAnswers(current, answers, null);
    addHistory(current, 'criteria-approved', { count: criteria.length, assumed, approvalId: gate.approvalId });
  });
  await appendAudit(workspace, projectId, { action: 'story.criteria.approved', outcome: 'success', details: { storyId, count: criteria.length, assumed, approvalId: gate.approvalId } });
  return {
    storyId, acceptanceCriteria: text, criteria, outOfScope,
    next: `Recorded as the acceptance criteria of ${storyId}; the ticket was not changed. Offer to add them to the ticket as a comment (autodev agility comment ${storyId}), then run: autodev next --story ${storyId}`,
  };
}

/**
 * Propose that a reported defect is the intended behaviour; recorded once the user agrees.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId: string, input: any, approvalId?: string | null, dryRun?: boolean }} given
 */
export async function proposeNotADefect(workspace, given) {
  const { projectId, storyId, input } = given;
  if (!isDefect(storyId)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `${storyId} is not a defect.`);
  const run = loadRun(workspace, projectId, storyId);
  if (!run.story) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Read the defect first: autodev agility story ${storyId}`);
  if (run.story.acceptanceCriteria && run.story.acceptanceCriteriaSource !== 'approved') {
    throw new AutoDevError(ErrorCodes.CONFLICT, `${storyId} has acceptance criteria on the ticket, so somebody has said what should happen. If you disagree, tell the user.`);
  }
  const reported = clean(input?.reported, 600);
  const why = clean(input?.why, 1000);
  if (reported.length < 15 || why.length < 20) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Give { "reported": "what the ticket says is wrong", "why": "why that is what should happen", "evidence": [ { "source": "…", "basis": "…" } ] }');
  const evidence = (Array.isArray(input.evidence) ? input.evidence : []).slice(0, 20).map((/** @type {any} */ item, /** @type {number} */ index) => {
    const source = String(item?.source ?? '').toLowerCase();
    const basis = clean(item?.basis, 400);
    if (!CRITERION_SOURCES.includes(source) || basis.length < 8) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `evidence[${index}] needs a source (${CRITERION_SOURCES.join(', ')}) and what it rests on in "basis".`);
    return { source, basis };
  });
  if (!evidence.some((/** @type {{ source: string }} */ item) => !NOT_PROOF.has(item.source))) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'That the code does this on purpose does not make it right. Give evidence from outside the code: the ticket, data, a document that states the rule, or the user\'s answer. Without it, ask the user what should happen.');
  }
  const gate = await enforcePolicy(workspace, {
    projectId, action: Actions.NOT_A_DEFECT, policy: run.replay ? Policy.ALLOWED : Policy.APPROVAL_REQUIRED,
    summary: `Treat ${storyId} ("${String(run.story.title ?? '').slice(0, 100)}") as intended behaviour and change no code`,
    payload: { storyId, reported, why, evidence: evidence.map((/** @type {{ source: string, basis: string }} */ item) => `- from the ${item.source}: ${item.basis}`).join('\n') },
    approvalId: given.approvalId ?? null, dryRun: given.dryRun,
  });
  if (!gate.proceed) return { dryRun: true, storyId, reported, why, evidence };
  await updateRun(workspace, projectId, storyId, (current) => {
    current.notADefect = { reported, why, evidence, ticketHash: ticketHash(current.story), approvalId: gate.approvalId, at: new Date().toISOString() };
    if (current.criteria) {
      current.criteria = null;
      current.story.acceptanceCriteria = null;
      current.story.acceptanceCriteriaSource = 'none';
    }
    addHistory(current, 'not-a-defect', { approvalId: gate.approvalId });
  });
  await appendAudit(workspace, projectId, { action: 'story.not-a-defect', outcome: 'success', details: { storyId, approvalId: gate.approvalId } });
  return { storyId, notADefect: true, next: `No code is changed. Offer to put the reason on the ticket (autodev agility comment ${storyId}); its status is the user's decision.` };
}

/**
 * Whether the user agreed that this is intended behaviour, for the ticket as it reads now.
 * @param {Record<string, any>} run
 */
export const agreedNotADefect = (run) => Boolean(run.notADefect && run.story && !run.story.acceptanceCriteria && run.notADefect.ticketHash === ticketHash(run.story));

/**
 * What a story read from the ticket looks like once approved criteria are taken into account.
 * @param {Record<string, any>} run
 * @param {Record<string, any>} story freshly read
 * @returns {{ acceptanceCriteria: string | null, source: string, note: string | null }}
 */
export function effectiveCriteria(run, story) {
  const approved = run.criteria ?? null;
  if (story.acceptanceCriteria) {
    return {
      acceptanceCriteria: story.acceptanceCriteria, source: 'ticket',
      note: approved ? 'The ticket now has acceptance criteria of its own. They replace the ones the user approved earlier: compare the two, and tell the user what differs before going on.' : null,
    };
  }
  if (!approved) return { acceptanceCriteria: null, source: 'none', note: null };
  return {
    acceptanceCriteria: approved.text, source: 'approved',
    note: approved.ticketHash === ticketHash(story) ? null : 'The ticket\'s title or description changed after the user approved the acceptance criteria. Check that they still fit; if not, propose them again with "autodev story criteria".',
  };
}

/**
 * Record what was unclear and what the user answered, or why nothing was.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId: string, answers?: unknown, nothingUnclear?: string | null, dryRun?: boolean }} given
 */
export async function recordClarifications(workspace, given) {
  const run = loadRun(workspace, given.projectId, given.storyId);
  if (!run.story) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Read the story first: autodev agility story ${given.storyId}`);
  /** @type {Array<{ question: string, answer: string }>} */
  let answers = [];
  const reason = clean(given.nothingUnclear, 600);
  if (given.answers !== undefined && given.answers !== null) {
    answers = normalizeAnswers(given.answers);
  } else if (reason.length < 20) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Give --answers <file.json> with the questions and the user\'s answers, or --notes saying what you checked and why nothing is unclear.');
  }
  if (given.dryRun) return { dryRun: true, storyId: given.storyId, answers };
  await updateRun(workspace, given.projectId, given.storyId, (current) => {
    keepAnswers(current, answers, answers.length > 0 ? null : reason);
  });
  return { storyId: given.storyId, recorded: answers.length, next: `autodev next --story ${given.storyId}` };
}
