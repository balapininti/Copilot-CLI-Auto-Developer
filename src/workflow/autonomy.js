/**
 * How much of a story ran without a person: where it stopped, how long it
 * waited, and what went round in circles. Worked out from what is recorded
 * anyway; nothing is measured by asking the agent.
 *
 * The report holds ids, step names, counts and times. No ticket text, code,
 * file names or repository names go into it, and `toPaste` leaves out the
 * ticket numbers too, so that it can be shown to someone outside the project.
 */

import fs from 'node:fs';
import path from 'node:path';

import { listApprovals } from '../core/approvals.js';
import { readUsage } from '../core/session-activity.js';
import { readJson } from '../core/state-store.js';
import { stateDirFor } from '../core/workspace.js';

/** What a stop is called in the report. @type {Record<string, string>} */
const STOP_NAMES = {
  'agility.viewImages': 'open ticket pictures',
  'story.acceptanceCriteria': 'approve acceptance criteria',
  'story.notADefect': 'agree it is not a defect',
  'plan.confirm': 'confirm the plan',
  'plan.extendRounds': 'allow more plan reviews',
  'bitbucket.createPullRequest': 'approve a pull request',
  'agility.updateTicket': 'approve a ticket update',
  'db2.schemaChange': 'approve a schema change',
};
/** Steps that hand the work to a person without an approval request. @type {Record<string, string>} */
const HANDED_OVER = {
  'gate-disagreement': 'a check kept failing',
  'plan-disagreement': 'the plan kept being sent back',
  'wrong-branch': 'uncommitted work on another branch',
};
const QUESTIONS = 'answer questions';
const MONTHS_READ = 6;
const FEW_STORIES = 3;

/** @param {number[]} values */
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}
const minutes = (/** @type {string} */ from, /** @type {string} */ to) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
const sum = (/** @type {number[]} */ values) => values.reduce((total, value) => total + value, 0);

/**
 * @param {Record<string, any>} approval
 * @param {string} storyId
 */
function belongsTo(approval, storyId) {
  const named = approval.preview?.storyId ?? approval.preview?.workitem;
  if (named) return String(named).toUpperCase() === storyId;
  return new RegExp(`(?<![A-Za-z0-9-])${storyId.replace(/[^A-Za-z0-9]/g, '\\$&')}(?![A-Za-z0-9-])`, 'i').test(String(approval.summary));
}

/**
 * @param {Record<string, any>} run
 * @param {Array<Record<string, any>>} approvals of the project
 * @param {Array<Record<string, any>>} steps recorded for this story, oldest first
 * @param {Array<Record<string, any>>} prompts recorded for this story
 */
function measure(run, approvals, steps, prompts) {
  /** @type {Array<{ stop: string, waitedMinutes: number | null, outcome: string }>} */
  const stops = [];
  for (const approval of approvals.filter((entry) => belongsTo(entry, run.storyId))) {
    stops.push({
      stop: STOP_NAMES[approval.action] ?? approval.action,
      waitedMinutes: approval.decidedAt ? minutes(approval.requestedAt, approval.decidedAt) : null,
      // Declining at the Copilot prompt leaves no decision behind: the request stays open until it expires.
      outcome: approval.status === 'consumed' ? 'approved' : ['pending', 'expired'].includes(approval.status) && !approval.decidedAt ? 'not decided' : approval.status,
    });
  }
  const history = run.history ?? [];
  for (const entry of history) if (entry.event === 'clarified' && entry.questions > 0) stops.push({ stop: QUESTIONS, waitedMinutes: null, outcome: 'answered' });

  let sameAgain = 0;
  let previous = '';
  for (const entry of steps) {
    const key = `${entry.name}/${entry.repository ?? ''}`;
    if (key === previous) sameAgain += 1;
    else if (entry.actor === 'user' && HANDED_OVER[entry.name]) stops.push({ stop: HANDED_OVER[entry.name], waitedMinutes: null, outcome: 'handed over' });
    previous = key;
  }

  /** @type {Record<string, number>} */
  const failedChecks = {};
  for (const entry of history) {
    if (!String(entry.event).startsWith('gate:') || entry.passed) continue;
    const gate = String(entry.event).slice('gate:'.length);
    failedChecks[gate] = (failedChecks[gate] ?? 0) + 1;
  }
  const repos = Object.values(/** @type {Record<string, any>} */ (run.repos ?? {})).filter((state) => state.featureBranch && !state.released);
  const finished = repos.length > 0 && repos.every((state) => state.pr);
  const last = finished ? repos.map((state) => state.pr.at).filter(Boolean).sort().at(-1) : null;
  const first = history[0]?.at ?? run.createdAt;
  return {
    storyId: run.storyId,
    finished,
    hoursToPullRequest: last && first ? Math.round(minutes(first, last) / 6) / 10 : null,
    stops,
    waitedMinutes: sum(stops.map((stop) => stop.waitedMinutes ?? 0)),
    ticketHadCriteria: run.story ? run.story.acceptanceCriteriaSource === 'ticket' : null,
    planReviews: (run.plan?.rounds ?? 0) + (run.plan?.roundsBeforeExtension ?? 0),
    failedChecks,
    // null: from before these were recorded
    stepsRepeated: steps.length > 0 ? sameAgain : null,
    copilotPrompts: prompts.length > 0 || steps.length > 0 ? prompts.length : null,
  };
}

/**
 * What the numbers point to. Only what was seen; none of these switches a check off.
 * @param {Array<ReturnType<typeof measure>>} stories
 * @param {Array<Record<string, any>>} byStop
 */
function findings(stories, byStop) {
  /** @type {string[]} */
  const lines = [];
  if (stories.length < FEW_STORIES) lines.push(`Only ${stories.length} ${stories.length === 1 ? 'story' : 'stories'} recorded. Treat this as a first look.`);
  const slowest = [...byStop].sort((a, b) => b.totalWaitMinutes - a.totalWaitMinutes)[0];
  if (slowest?.totalWaitMinutes > 0) lines.push(`Most waiting: "${slowest.stop}", ${slowest.totalWaitMinutes} minutes over ${slowest.times} request(s).`);
  const often = [...byStop].sort((a, b) => b.times - a.times)[0];
  if (often && often.stop !== slowest?.stop) lines.push(`Most frequent: "${often.stop}", ${often.times} time(s).`);
  const undecided = byStop.filter((row) => row.notDecided >= 2);
  for (const row of undecided) lines.push(`"${row.stop}" was asked ${row.notDecided} times without a decision (declined at the prompt, or left). What was proposed may not have been what was wanted.`);
  const known = stories.filter((story) => story.ticketHadCriteria !== null);
  const without = known.filter((story) => !story.ticketHadCriteria).length;
  if (without > 0 && without * 2 >= known.length) lines.push(`${without} of ${known.length} tickets had no acceptance criteria. Each costs questions and an approval; criteria on the ticket save both.`);
  const manyQuestions = stories.filter((story) => story.stops.filter((stop) => stop.stop === QUESTIONS).length > 1).length;
  if (manyQuestions > 0) lines.push(`${manyQuestions} ${manyQuestions === 1 ? 'story' : 'stories'} asked questions in more than one round. They are meant to be asked together.`);
  const reviews = median(stories.filter((story) => story.planReviews > 0).map((story) => story.planReviews));
  if (reviews !== null && reviews >= 4) lines.push(`Plans take ${reviews} reviews (median). "autodev learn suggest" shows which findings keep coming back.`);
  /** @type {Map<string, number>} */
  const failed = new Map();
  for (const story of stories) for (const [gate, times] of Object.entries(story.failedChecks)) failed.set(gate, (failed.get(gate) ?? 0) + times);
  for (const [gate, times] of failed) if (times >= stories.length * 2) lines.push(`The ${gate} check failed ${times} times over ${stories.length} ${stories.length === 1 ? 'story' : 'stories'}.`);
  const repeated = sum(stories.map((story) => story.stepsRepeated ?? 0));
  if (repeated >= stories.length * 3) lines.push(`The same step was asked for again ${repeated} times: the agent asks for the next step without having finished the last.`);
  const counted = stories.filter((story) => story.copilotPrompts !== null);
  const prompts = sum(counted.map((story) => story.copilotPrompts ?? 0));
  if (counted.length > 0 && prompts >= counted.length * 10) lines.push(`Copilot showed ${Math.round(prompts / counted.length)} permission prompts per story, approvals included.`);
  return lines;
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId?: string | null, limit?: number }} input
 */
export function autonomyReport(workspace, input) {
  const dir = stateDirFor(workspace, 'runs', input.projectId);
  const runs = (fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [])
    .map((name) => readJson(path.join(dir, name), /** @type {Record<string, any> | null} */ (null)))
    .filter((run) => run !== null && typeof run.storyId === 'string' && run.story && !run.replay)
    .filter((run) => !input.storyId || run?.storyId === input.storyId)
    .sort((a, b) => String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? '')))
    .slice(0, Math.min(Math.max(input.limit ?? 20, 1), 200));

  const approvals = listApprovals(workspace, input.projectId);
  const usage = readUsage(workspace, { kinds: ['step', 'prompt'], projectId: input.projectId, months: MONTHS_READ });
  // With the hooks installed both for the user and in this folder, one prompt is reported twice at the same moment.
  /** @type {Map<string, number>} */
  const lastPrompt = new Map();
  const recorded = usage.filter((entry) => {
    if (entry.kind !== 'prompt') return true;
    const at = Date.parse(entry.at);
    const again = at - (lastPrompt.get(entry.session) ?? 0) < 500;
    lastPrompt.set(entry.session, at);
    return !again;
  });
  const stories = runs.map((run) => {
    const own = recorded.filter((entry) => entry.story === run?.storyId);
    return measure(/** @type {Record<string, any>} */ (run), approvals, own.filter((entry) => entry.kind === 'step'), own.filter((entry) => entry.kind === 'prompt'));
  });

  /** @type {Map<string, { stop: string, times: number, stories: Set<string>, waits: number[], notDecided: number }>} */
  const rows = new Map();
  for (const story of stories) {
    for (const stop of story.stops) {
      const row = rows.get(stop.stop) ?? { stop: stop.stop, times: 0, stories: new Set(), waits: [], notDecided: 0 };
      row.times += 1;
      row.stories.add(story.storyId);
      if (stop.waitedMinutes !== null) row.waits.push(stop.waitedMinutes);
      if (stop.outcome === 'not decided') row.notDecided += 1;
      rows.set(stop.stop, row);
    }
  }
  const byStop = [...rows.values()].sort((a, b) => b.times - a.times).map((row) => ({
    stop: row.stop, times: row.times, stories: row.stories.size, medianWaitMinutes: median(row.waits), totalWaitMinutes: sum(row.waits), notDecided: row.notDecided,
  }));
  const seen = findings(stories, byStop);
  const summary = {
    stories: stories.length,
    finished: stories.filter((story) => story.finished).length,
    medianStopsPerStory: median(stories.map((story) => story.stops.length)),
    medianStopsPerFinishedStory: median(stories.filter((story) => story.finished).map((story) => story.stops.length)),
    totalWaitMinutes: sum(stories.map((story) => story.waitedMinutes)),
  };
  return {
    summary, byStop, findings: seen, stories,
    toPaste: stories.length === 0 ? null : paste(summary, byStop, seen, stories),
    notes: [
      'Waiting is the time from a request to its decision, nights and weekends included. How long a question waited is not recorded.',
      'Prompts and repeated steps are counted from this version on; null means the story is older. Prompts include the ones that ask for an approval.',
      'Replays are left out; see "autodev replay report".',
    ],
  };
}

/**
 * The report as text, with the stories numbered instead of named.
 * @param {Record<string, any>} summary
 * @param {Array<Record<string, any>>} byStop
 * @param {string[]} seen
 * @param {Array<ReturnType<typeof measure>>} stories
 */
function paste(summary, byStop, seen, stories) {
  const dash = (/** @type {unknown} */ value) => (value === null || value === undefined ? '-' : String(value));
  return [
    `Stories: ${summary.stories}, finished: ${summary.finished}. Stops per story (median): ${dash(summary.medianStopsPerStory)}. Waited in all: ${summary.totalWaitMinutes} min.`,
    '',
    'Stop | times | stories | median wait (min) | total wait (min) | not decided',
    ...byStop.map((row) => `${row.stop} | ${row.times} | ${row.stories} | ${dash(row.medianWaitMinutes)} | ${row.totalWaitMinutes} | ${row.notDecided}`),
    '',
    'Story | finished | hours to PR | stops | waited (min) | criteria on ticket | plan reviews | failed checks | steps repeated | Copilot prompts',
    ...stories.map((story, index) => `${index + 1} | ${story.finished ? 'yes' : 'no'} | ${dash(story.hoursToPullRequest)} | ${story.stops.length} | ${story.waitedMinutes} | ${story.ticketHadCriteria === null ? '-' : story.ticketHadCriteria ? 'yes' : 'no'} | ${story.planReviews} | ${sum(Object.values(story.failedChecks))} | ${dash(story.stepsRepeated)} | ${dash(story.copilotPrompts)}`),
    '',
    ...seen.map((line) => `- ${line}`),
  ].join('\n');
}
