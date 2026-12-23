/**
 * The pictures of a ticket, on this machine:
 *
 *   projects/<project>/ticket-images/<storyId>/image-1.png
 *
 * (in the project's folder, which is the only one a session may read).
 * A picture can show personal data that cannot be masked, and looking at it
 * sends it to the model. So the user is asked first, and the copies do not stay.
 */

import fs from 'node:fs';
import path from 'node:path';

import { downloadImages } from '../adapters/agility/images.js';
import { Actions, enforcePolicy, restoreApproval } from '../core/approvals.js';
import { appendAudit } from '../core/audit.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { redactString } from '../core/redact.js';
import { ensureDir, safeId } from '../core/state-store.js';
import { addHistory, loadRun, updateRun } from './run-store.js';

const KEEP_DAYS = 7;

/** @param {import('../core/workspace.js').Workspace} workspace @param {string} projectId */
const rootOf = (workspace, projectId) => path.join(workspace.projectsDir, safeId(projectId, 'project id'), 'ticket-images');

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @param {string} storyId
 */
const folderOf = (workspace, projectId, storyId) => path.join(rootOf(workspace, projectId), safeId(storyId, 'story id'));

/**
 * Pictures nobody has looked at, each with the reason.
 * @param {Record<string, any>} run
 * @returns {string[]}
 */
export function imagesNotSeen(run) {
  const images = run.story?.images ?? [];
  const settled = run.images?.key === run.story?.imagesKey ? run.images : null;
  return images.flatMap((/** @type {any} */ image) => {
    const what = `${image.id} (${image.where}${image.name ? `, ${image.name}` : ''})`;
    if (!settled) return [`${what}: not opened yet`];
    if (settled.leftClosed) return [`${what}: left closed, ${settled.leftClosed}`];
    const failed = settled.failed.find((/** @type {any} */ entry) => entry.id === image.id);
    return failed ? [`${what}: ${failed.reason}`] : [];
  });
}

/**
 * Remove the copies of any ticket of this project that are older than a week.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 */
export function removeOldImages(workspace, projectId) {
  const root = rootOf(workspace, projectId);
  if (!fs.existsSync(root)) return;
  for (const name of fs.readdirSync(root)) {
    const folder = path.join(root, name);
    try {
      if (Date.now() - fs.statSync(folder).mtimeMs > KEEP_DAYS * 86_400_000) fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      // In use, or gone already. The next call tries again.
    }
  }
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId: string, story: any, transport: import('../core/auth.js').Transport, policy: string, approvalId?: string | null, dryRun?: boolean }} given
 *   story: read with its sources, just now
 */
export async function fetchImages(workspace, given) {
  const { projectId, storyId, story } = given;
  const run = loadRun(workspace, projectId, storyId);
  if (!run.story) throw new AutoDevError(ErrorCodes.GATE_FAILED, `Read the ticket first: autodev agility story ${storyId}`);
  if (run.story.imagesKey !== story.imagesKey) {
    throw new AutoDevError(ErrorCodes.CONFLICT, `The pictures of ${storyId} have changed since it was read. Read it again: autodev agility story ${storyId}`);
  }
  if (story.images.length === 0) return { storyId, images: [], note: 'The ticket has no pictures.' };
  removeOldImages(workspace, projectId);

  const folder = folderOf(workspace, projectId, storyId);
  const describe = (/** @type {Array<{ id: string, file: string }>} */ files, /** @type {any[]} */ failed) => ({
    storyId,
    images: files.map(({ id, file }) => ({ id, where: story.images.find((/** @type {any} */ image) => image.id === id)?.where ?? null, file: path.join(folder, file) })),
    failed,
    next: [
      ...(files.length > 0 ? ['Open each file with your file-viewing tool and say what it shows. If you cannot see pictures in this session, say so and ask the user to paste them here; never guess what one shows.'] : []),
      ...(failed.length > 0 ? ['Ask the user to paste or describe the ones that could not be downloaded.'] : []),
      'Do not repeat names, numbers or other personal data from a picture in a file, a test, a ticket or the chat.',
      `When you are done with them: autodev agility images ${storyId} --delete. Then: autodev next --story ${storyId}`,
    ],
  });
  const held = run.images?.key === story.imagesKey && !run.images.leftClosed ? run.images : null;
  if (held && held.files.length > 0 && held.failed.length === 0 && held.files.every((/** @type {any} */ entry) => fs.existsSync(path.join(folder, entry.file)))) return describe(held.files, []);

  const gate = await enforcePolicy(workspace, {
    projectId, action: Actions.VIEW_IMAGES, policy: given.policy,
    summary: `Open the ${story.images.length} picture(s) in ${storyId} ("${String(story.title).slice(0, 100)}")`,
    payload: {
      storyId, imagesKey: story.imagesKey,
      pictures: story.images.map((/** @type {any} */ image) => `- ${image.id}: ${image.where}${image.name ? `, ${image.name}` : ''}`).join('\n'),
      whatHappens: `They are downloaded to this machine, kept for at most about ${KEEP_DAYS} days, and shown to the agent, which sends them to the model. Personal data visible in a picture is not masked.`,
    },
    approvalId: given.approvalId ?? null, dryRun: given.dryRun,
  });
  if (!gate.proceed) return { dryRun: true, storyId, wouldDownload: story.images.map((/** @type {any} */ image) => image.id) };

  /** @type {Awaited<ReturnType<typeof downloadImages>>} */
  let result;
  /** @type {Array<{ id: string, file: string }>} */
  let files;
  try {
    result = await downloadImages(given.transport, story.images);
    fs.rmSync(folder, { recursive: true, force: true });
    ensureDir(folder);
    files = result.found.map(({ id, type, bytes }) => {
      const file = `${id}.${type}`;
      fs.writeFileSync(path.join(folder, file), bytes, { mode: 0o600 });
      return { id, file };
    });
  } catch (error) {
    await restoreApproval(workspace, { projectId, id: gate.approvalId, reason: 'the pictures could not be downloaded' });
    throw error;
  }
  await updateRun(workspace, projectId, storyId, (current) => {
    current.images = { key: story.imagesKey, files, failed: result.failed, at: new Date().toISOString() };
    addHistory(current, 'images-opened', { count: files.length, failed: result.failed.length });
  });
  await appendAudit(workspace, projectId, { action: 'ticket.images.opened', outcome: 'success', details: { storyId, count: files.length, failed: result.failed.length, approvalId: gate.approvalId } });
  return describe(files, result.failed);
}

/**
 * Record that the pictures are not opened, and why.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId: string, reason: string, dryRun?: boolean }} given
 */
export async function leaveClosed(workspace, given) {
  const { projectId, storyId } = given;
  const reason = redactString(given.reason.replace(/\s+/g, ' ').trim(), { pii: true }).slice(0, 600);
  if (reason.length < 10) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Say why the pictures are not opened: what the user answered, or what they said the pictures show.');
  const run = loadRun(workspace, projectId, storyId);
  if (!run.story?.imagesKey) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No pictures are recorded for ${storyId}.`);
  if (!given.dryRun) {
    await updateRun(workspace, projectId, storyId, (current) => {
      current.images = { key: current.story.imagesKey, files: [], failed: [], leftClosed: reason, at: new Date().toISOString() };
      addHistory(current, 'images-left-closed', {});
    });
  }
  return { storyId, leftClosed: reason, dryRun: given.dryRun, next: `autodev next --story ${storyId}` };
}

/**
 * Delete the local copies. That they were looked at stays recorded.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, storyId: string, dryRun?: boolean }} given
 */
export async function removeImages(workspace, given) {
  const folder = folderOf(workspace, given.projectId, given.storyId);
  const existed = fs.existsSync(folder);
  if (existed && !given.dryRun) {
    fs.rmSync(folder, { recursive: true, force: true });
    await appendAudit(workspace, given.projectId, { action: 'ticket.images.deleted', outcome: 'success', details: { storyId: given.storyId } });
  }
  return { storyId: given.storyId, deleted: existed && !given.dryRun, dryRun: given.dryRun };
}
