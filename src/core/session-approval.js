/**
 * Approvals decided inside the Copilot session.
 *
 * The agent runs "autodev approvals confirm <id>". The preToolUse hook answers
 * that one command with "ask", so Copilot CLI shows the person a prompt with
 * the content awaiting approval, and the command runs only if they accept.
 *
 * The agent must not be able to reach the same command without the prompt (a
 * wrapper script, a shell the hook does not see). So the hook leaves a note for
 * that approval that it has asked, and the CLI refuses without it. The hook
 * withdraws a session's notes on the next tool call that could run something: a
 * note left behind by a prompt the person declined is gone before anything uses it.
 *
 * No npm dependency is imported at the top of this file: the hook loads it, and
 * a hook that cannot load refuses every tool call.
 */

import fs from 'node:fs';
import path from 'node:path';

import { Actions, decideApproval, getApproval } from './approvals.js';
import { AutoDevError, ErrorCodes } from './errors.js';
import { atomicWriteJson, ensureDir, readJson, safeId } from './state-store.js';

/** What a person decides in a terminal of their own, whatever the project says. These set rules, not work on a ticket. */
/** @type {Set<string>} */
const TERMINAL_ONLY = new Set([Actions.PROJECT_ONBOARD, Actions.CREATE_SKILL, Actions.DB_WRITE, Actions.PRODUCTION_CHANGE]);

const NOTE_MAX_AGE_MS = 12 * 60 * 60_000;
const PREVIEW_CHARS = 6000;

/**
 * May this approval be decided in the session?
 * @param {Record<string, any> | null | undefined} manifest
 * @param {string} action
 */
export function decidableInSession(manifest, action) {
  return manifest?.policies?.approvalPlace === 'session' && !TERMINAL_ONLY.has(action);
}

/**
 * @param {import('./workspace.js').Workspace} workspace
 * @param {string} sessionId
 */
function notesDir(workspace, sessionId) {
  return path.join(workspace.stateDir, 'approval-prompts', safeId(sessionId, 'session id'));
}

/**
 * @param {import('./workspace.js').Workspace} workspace
 * @param {string} sessionId
 * @param {string} approvalId
 */
const noteFile = (workspace, sessionId, approvalId) => path.join(notesDir(workspace, sessionId), `${safeId(approvalId, 'approval id')}.json`);

/**
 * Forget that a person was asked. Called by the hook for every tool call that could run something.
 * @param {import('./workspace.js').Workspace} workspace
 * @param {string | null | undefined} sessionId
 */
export function withdrawPrompt(workspace, sessionId) {
  if (sessionId) fs.rmSync(notesDir(workspace, sessionId), { recursive: true, force: true });
}

/**
 * The approval as a person reads it in the prompt.
 * @param {import('./approvals.js').Approval} approval
 */
export function promptText(approval) {
  // Short fields first: a long plan must not push out the findings that are accepted with it.
  const fields = Object.entries(/** @type {Record<string, unknown>} */ (approval.preview ?? {}))
    .map(([key, value]) => ({ key, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '' }))
    .sort((a, b) => a.text.length - b.text.length);
  let room = PREVIEW_CHARS;
  const shown = fields.map(({ key, text }) => {
    const part = text.slice(0, Math.max(room, 0));
    room -= part.length;
    return `${key}: ${part}${part.length < text.length ? `\n[NOT ALL SHOWN: "${key}" has ${text.length - part.length} more characters. To read it first, decline and ask for: autodev approvals show ${approval.id}]` : ''}`;
  }).join('\n');
  return `YOUR APPROVAL IS NEEDED (${approval.id})\n${approval.summary}\n\n${shown}\n\nAllow = you approve exactly this. Deny = nothing happens; say what should change.`;
}

/**
 * What the hook answers when the agent asks for a decision.
 * @param {import('./workspace.js').Workspace} workspace
 * @param {{ approvalId: string, projectId: string | null, manifest: Record<string, any> | null, env: NodeJS.ProcessEnv }} input
 * @returns {{ decision: 'ask' | 'deny', reason: string }}
 */
export function askInSession(workspace, input) {
  const sessionId = input.env.AUTODEV_SESSION_ID;
  if (!sessionId || !input.projectId) return { decision: 'deny', reason: 'No project is bound to this session, so there is nothing to approve here.' };
  if (/^(true|1|yes|on|y)$/i.test(String(input.env.COPILOT_ALLOW_ALL ?? '').trim())) {
    return { decision: 'deny', reason: 'Copilot is set to allow everything without asking (COPILOT_ALLOW_ALL), so an approval cannot be asked for here. The user decides it in a separate terminal.' };
  }
  let approval;
  try {
    approval = getApproval(workspace, input.projectId, input.approvalId);
  } catch {
    return { decision: 'deny', reason: `There is no approval request ${input.approvalId} in this project.` };
  }
  if (approval.status !== 'pending') return { decision: 'deny', reason: `Approval ${approval.id} is ${approval.status}; there is nothing to decide.` };
  if (!decidableInSession(input.manifest, approval.action)) {
    return { decision: 'deny', reason: `This approval is decided by the user in a separate terminal: autodev approvals review ${approval.id} --project ${input.projectId}` };
  }
  const file = noteFile(workspace, sessionId, approval.id);
  ensureDir(path.dirname(file));
  atomicWriteJson(file, { approvalId: approval.id, projectId: input.projectId, payloadHash: approval.payloadHash, askedAt: new Date().toISOString() });
  return { decision: 'ask', reason: promptText(approval) };
}

/**
 * Record the approval a person just gave at the prompt.
 * @param {import('./workspace.js').Workspace} workspace
 * @param {{ approvalId: string, projectId: string, manifest: Record<string, any>, env: NodeJS.ProcessEnv, user: string }} input
 */
export async function confirmInSession(workspace, input) {
  const terminal = `autodev approvals review ${input.approvalId} --project ${input.projectId}`;
  const sessionId = input.env.AUTODEV_SESSION_ID;
  if (!sessionId) throw new AutoDevError(ErrorCodes.POLICY_PROHIBITED, `This command works only inside a Copilot session started by the launcher. At a terminal, use: ${terminal}`);
  const approval = getApproval(workspace, input.projectId, input.approvalId);
  if (!decidableInSession(input.manifest, approval.action)) {
    throw new AutoDevError(ErrorCodes.POLICY_PROHIBITED, `This approval is decided in a separate terminal: ${terminal}`);
  }
  const note = readJson(noteFile(workspace, sessionId, approval.id), /** @type {Record<string, any> | null} */ (null));
  fs.rmSync(noteFile(workspace, sessionId, approval.id), { force: true }); // good for one use, whatever comes of it
  const asked = note && note.approvalId === approval.id && note.projectId === input.projectId && note.payloadHash === approval.payloadHash
    && Date.now() - Date.parse(note.askedAt) < NOTE_MAX_AGE_MS;
  if (!asked) {
    throw new AutoDevError(
      ErrorCodes.POLICY_PROHIBITED,
      `Nothing was approved: there is no record that the user was asked, or another command ran while they were deciding. Run this command again as the only tool call, with no other agent working, and tell the user why they are asked again. If it fails again, the hook is not active in this session, and the user decides in a separate terminal: ${terminal}`,
      { details: { approvalId: approval.id } },
    );
  }
  return decideApproval(workspace, { projectId: input.projectId, id: approval.id, decision: 'approved', decidedBy: `${input.user} (at the Copilot prompt)` });
}
