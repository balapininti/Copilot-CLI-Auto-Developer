/**
 * What a session was last told to do, and which skills and agents it used.
 *
 *   state/session-activity/<session>.json     the last answer of "autodev next"
 *   state/session-activity/project-<id>.json  the same, for the next session on the project
 *   state/usage/<month>.jsonl                 one line per skill or agent started, per step
 *                                             given by "autodev next" and per prompt Copilot showed
 *
 * Written by the CLI and the hooks, read by the hooks. No npm dependency: a
 * hook must load even where "npm ci" has not been run.
 */

import fs from 'node:fs';
import path from 'node:path';

import { atomicWriteJson, ensureDir, readJson, safeId } from './state-store.js';

/** @param {import('./workspace.js').Workspace} workspace @param {string} name */
const activityFile = (workspace, name) => path.join(workspace.stateDir, 'session-activity', `${safeId(name, 'session id')}.json`);

/**
 * @typedef {{ projectId: string, storyId: string, step: string, repository: string | null, title: string, actor: string, asksUser: boolean, at: string, nudgedFor?: string | null }} Activity
 */

/**
 * @param {import('./workspace.js').Workspace} workspace
 * @param {string | null | undefined} sessionId
 * @param {Omit<Activity, 'at'>} activity
 */
export function recordActivity(workspace, sessionId, activity) {
  const at = new Date().toISOString();
  ensureDir(path.join(workspace.stateDir, 'session-activity'));
  atomicWriteJson(activityFile(workspace, `project-${activity.projectId}`), { ...activity, at });
  if (sessionId) {
    const before = readActivity(workspace, sessionId);
    atomicWriteJson(activityFile(workspace, sessionId), { ...activity, at, nudgedFor: before?.nudgedFor ?? null });
  }
}

/**
 * @param {import('./workspace.js').Workspace} workspace
 * @param {string} name a session id, or project-<id>
 * @returns {Activity | null}
 */
export function readActivity(workspace, name) {
  try {
    return readJson(activityFile(workspace, name), null);
  } catch {
    return null;
  }
}

/** One step of one story, for "have I already said this". @param {Pick<Activity, 'storyId' | 'step' | 'repository'>} activity */
export const stepKey = (activity) => `${activity.storyId}/${activity.step}/${activity.repository ?? ''}`;

/**
 * Should the agent be sent back to work instead of ending its turn? Once per
 * step: an agent that has a reason to stop says so and is then left alone.
 * @param {Activity | null} activity
 * @param {boolean} alreadyContinued
 * @returns {string | null} what to tell it
 */
export function keepGoing(activity, alreadyContinued) {
  if (!activity || alreadyContinued || activity.actor === 'user' || activity.asksUser || ['report', 'not-a-defect'].includes(activity.step)) return null;
  if (activity.nudgedFor === stepKey(activity)) return null;
  return `${activity.storyId} is not finished. The last recorded step is "${activity.title}" (${activity.step}). Run "autodev next --story ${activity.storyId}" and do the step it gives. If the user only asked a question about the story and you have answered it, or asked you to stop, stop. If you stopped because you need an answer from the user, or something blocks you, say exactly what it is in one or two sentences and stop; do not repeat a command that is waiting for the user.`;
}

/**
 * @param {import('./workspace.js').Workspace} workspace
 * @param {string} sessionId
 * @param {Activity} activity
 */
export function markNudged(workspace, sessionId, activity) {
  atomicWriteJson(activityFile(workspace, sessionId), { ...activity, nudgedFor: stepKey(activity) });
}

/**
 * The skill or agent a tool call starts, or null.
 * @param {any} payload
 * @returns {{ kind: 'skill' | 'agent', name: string } | null}
 */
export function usageOf(payload) {
  const tool = String(payload?.toolName ?? payload?.tool_name ?? '').toLowerCase();
  if (tool !== 'skill' && tool !== 'task' && tool !== 'agent') return null;
  let args = payload.toolArgs ?? payload.tool_input ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  const name = tool === 'skill' ? args?.skill ?? args?.name : args?.agent_type ?? args?.agentType ?? args?.subagent_type ?? args?.agent ?? args?.name;
  // Names only. What was asked of the skill or agent is not kept.
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,99}$/.test(name) ? { kind: tool === 'skill' ? 'skill' : 'agent', name } : null;
}

/**
 * @param {import('./workspace.js').Workspace} workspace
 * @param {{ kind: string, name: string }} used
 * @param {{ sessionId?: string | null, projectId?: string | null }} where
 */
export function recordUsage(workspace, used, where) {
  const dir = path.join(workspace.stateDir, 'usage');
  ensureDir(dir);
  const at = new Date().toISOString();
  fs.appendFileSync(path.join(dir, `${at.slice(0, 7)}.jsonl`), `${JSON.stringify({ at, ...used, project: where.projectId ?? null, session: where.sessionId ?? null })}\n`);
}

/**
 * A step "autodev next" gave for a story. Ids and names only.
 * @param {import('./workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId: string, step: string, repository: string | null, actor: string }} given
 * @param {string | null | undefined} sessionId
 */
export function recordStep(workspace, given, sessionId) {
  recordUsage(workspace, /** @type {any} */ ({ kind: 'step', name: given.step, story: given.storyId, repository: given.repository, actor: given.actor }), { sessionId, projectId: given.projectId });
}

/**
 * Copilot asked the person to allow something. What it asked is not kept; the
 * story is the one the session last worked on.
 * @param {import('./workspace.js').Workspace} workspace
 * @param {string} sessionId
 */
export function recordPrompt(workspace, sessionId) {
  const activity = readActivity(workspace, sessionId);
  recordUsage(workspace, /** @type {any} */ ({ kind: 'prompt', name: 'permission', story: activity?.storyId ?? null }), { sessionId, projectId: activity?.projectId ?? process.env.AUTODEV_PROJECT ?? null });
}

/**
 * Everything recorded, oldest first.
 * @param {import('./workspace.js').Workspace} workspace
 * @param {{ kinds: string[], projectId?: string | null, months?: number }} wanted
 * @returns {Array<Record<string, any>>}
 */
export function readUsage(workspace, wanted) {
  const dir = path.join(workspace.stateDir, 'usage');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort() : [];
  /** @type {Array<Record<string, any>>} */
  const entries = [];
  for (const file of wanted.months ? files.slice(-wanted.months) : files) {
    for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a line cut short by a crash
      }
      if (wanted.kinds.includes(entry?.kind) && (!wanted.projectId || entry.project === wanted.projectId)) entries.push(entry);
    }
  }
  return entries;
}

/**
 * How often each skill and agent was started.
 * @param {import('./workspace.js').Workspace} workspace
 * @param {{ skills: string[], agents: string[], projectId?: string | null }} known
 */
export function usageReport(workspace, known) {
  /** @type {Map<string, { kind: string, name: string, times: number, sessions: Set<string>, last: string }>} */
  const seen = new Map();
  for (const entry of readUsage(workspace, { kinds: ['skill', 'agent'], projectId: known.projectId })) {
    const key = `${entry.kind}:${entry.name}`;
    const row = seen.get(key) ?? { kind: entry.kind, name: entry.name, times: 0, sessions: new Set(), last: '' };
    row.times += 1;
    if (entry.session) row.sessions.add(entry.session);
    row.last = entry.at;
    seen.set(key, row);
  }
  const used = [...seen.values()].sort((a, b) => b.times - a.times).map((row) => ({ kind: row.kind, name: row.name, times: row.times, sessions: row.sessions.size, last: row.last }));
  const never = (/** @type {string} */ kind, /** @type {string[]} */ names) => names.filter((name) => !seen.has(`${kind}:${name}`));
  return { used, neverUsed: { skills: never('skill', known.skills), agents: never('agent', known.agents) }, note: 'Counts what the agent started through Copilot\'s skill and task tools. The agent a session is started with is not counted.' };
}
