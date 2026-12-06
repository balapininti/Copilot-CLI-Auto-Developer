/**
 * Documents an agent has written, on their way to the team's wiki.
 *
 *   projects/<id>/docs/drafts/     where an agent writes
 *   projects/<id>/docs/outbox/     the exact text that was checked, written here
 *   projects/<id>/docs/index.json  what was prepared, authorised and published
 *
 * Publishing is done by the team's own wiki skill (Confluence, for
 * instance). This module does what comes before and after: it checks the
 * document, fixes its text, applies the project's policy on publishing, and
 * records where it went. The wiki skill is given the checked copy, so what is
 * published is what was checked.
 */

import fs from 'node:fs';
import path from 'node:path';

import { Actions, enforcePolicy } from '../core/approvals.js';
import { appendAudit } from '../core/audit.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { sha256 } from '../core/hash.js';
import { containsSecret } from '../core/redact.js';
import { atomicWriteFile, atomicWriteJson, ensureDir, readJson, resolveInside, withLock } from '../core/state-store.js';
import { projectDir } from '../core/workspace.js';

export const DOC_KINDS = Object.freeze(['root-cause', 'design', 'legacy-analysis', 'runbook', 'release-notes', 'how-to', 'other']);
const MAX_BYTES = 400_000;
const DOC_ID = /^D-[0-9a-f]{8}$/;

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 */
export function docPaths(workspace, projectId) {
  const root = path.join(projectDir(workspace, projectId), 'docs');
  return { root, drafts: path.join(root, 'drafts'), outbox: path.join(root, 'outbox'), index: path.join(root, 'index.json') };
}

/**
 * @param {Record<string, any>} manifest
 */
function assertEnabled(manifest) {
  if (manifest.documentation?.enabled) return;
  throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, 'Publishing documentation is not set up for this project. A person sets documentation.enabled, documentation.skill and documentation.space in project.yaml.', { details: { field: 'documentation' } });
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @returns {Record<string, any>}
 */
export function readDocs(workspace, projectId) {
  return readJson(docPaths(workspace, projectId).index, /** @type {Record<string, any>} */ ({}));
}

/**
 * @param {Record<string, any>} index
 * @param {string} id
 */
function docOf(index, id) {
  const key = String(id ?? '').trim();
  if (!DOC_ID.test(key) || !index[key]) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No prepared document "${id}". autodev docs list shows them.`);
  return index[key];
}

/**
 * Check a draft and fix its text.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, file: string, title: string, kind?: string, story?: string | null, parentPage?: string | null, dryRun?: boolean }} input
 */
export async function prepareDoc(workspace, input) {
  assertEnabled(input.manifest);
  const paths = docPaths(workspace, input.projectId);
  const title = String(input.title ?? '').replace(/\s+/g, ' ').trim();
  if (title.length < 5 || title.length > 200) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'A document needs a title of 5 to 200 characters.');
  const kind = input.kind ?? 'other';
  if (!DOC_KINDS.includes(kind)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Unknown kind "${kind}". Use one of: ${DOC_KINDS.join(', ')}.`);
  // Only a draft from the drafts folder: not a source file, a legacy member or anything else on the machine.
  const source = resolveInside(paths.drafts, input.file);
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No draft "${input.file}" in ${paths.drafts}. Write the document there first.`);
  const bytes = fs.readFileSync(source);
  if (bytes.length === 0 || bytes.length > MAX_BYTES || bytes.includes(0)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'The draft is empty, too large, or not text.');
  const text = bytes.toString('utf8').replace(/\r\n/g, '\n');
  if (containsSecret(text) || containsSecret(title)) {
    throw new AutoDevError(ErrorCodes.GATE_FAILED, 'The draft has something that looks like a password, token or key in it. Remove it; a wiki page is read by many people.');
  }
  const hash = sha256(`${title}\n${text}`);
  const id = `D-${hash.slice(0, 8)}`;
  const parentPage = input.parentPage ?? input.manifest.documentation.parentPage ?? null;
  const entry = {
    id, title, kind, story: input.story ?? null, sha256: hash, lines: text.split('\n').length, file: `docs/outbox/${id}.md`,
    space: input.manifest.documentation.space ?? null, parentPage, status: 'prepared', preparedAt: new Date().toISOString(), url: null,
  };
  if (input.dryRun) return { dryRun: true, wouldPrepare: entry };
  return withLock(`${paths.index}.lock`, async () => {
    const index = readDocs(workspace, input.projectId);
    if (index[id]?.status === 'published') return { ...index[id], note: 'This exact text is already published.' };
    ensureDir(paths.outbox);
    atomicWriteFile(path.join(paths.outbox, `${id}.md`), text);
    index[id] = { ...entry, status: index[id]?.status === 'authorised' ? 'authorised' : 'prepared' };
    atomicWriteJson(paths.index, index);
    return { ...index[id], next: `autodev docs publish --name ${id}` };
  });
}

/**
 * Apply the project's policy and say exactly what the wiki skill may publish.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, id: string, approvalId?: string | null, dryRun?: boolean }} input
 */
export async function authoriseDoc(workspace, input) {
  assertEnabled(input.manifest);
  const paths = docPaths(workspace, input.projectId);
  const doc = docOf(readDocs(workspace, input.projectId), input.id);
  const file = path.join(paths.root, '..', doc.file);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (text === null || sha256(`${doc.title}\n${text}`) !== doc.sha256) {
    throw new AutoDevError(ErrorCodes.INTEGRITY_VIOLATION, 'The prepared copy is missing or has changed since it was checked. Prepare the document again.');
  }
  const payload = { id: doc.id, title: doc.title, sha256: doc.sha256, space: doc.space, parentPage: doc.parentPage };
  const gate = await enforcePolicy(workspace, {
    projectId: input.projectId, action: Actions.PUBLISH_DOCS, policy: input.manifest.policies.publishDocs,
    summary: `Publish "${doc.title}" to ${doc.space ?? 'the wiki'}`, payload, approvalId: input.approvalId ?? undefined, dryRun: input.dryRun,
  });
  if (!gate.proceed) return { dryRun: true, wouldAuthorise: payload };
  await withLock(`${paths.index}.lock`, async () => {
    const index = readDocs(workspace, input.projectId);
    if (index[doc.id].status !== 'published') index[doc.id] = { ...index[doc.id], status: 'authorised', authorisedAt: new Date().toISOString(), approvalId: gate.approvalId };
    atomicWriteJson(paths.index, index);
  });
  await appendAudit(workspace, input.projectId, { action: 'docs.authorised', outcome: 'success', details: { ...payload, approvalId: gate.approvalId } });
  return {
    id: doc.id, authorised: true, skill: input.manifest.documentation.skill, file, title: doc.title, space: doc.space, parentPage: doc.parentPage,
    how: [
      `Publish this file, unchanged, with the ${input.manifest.documentation.skill} skill: this title, this space, under this parent page.`,
      'If a page with this title already exists there, update that page; do not create a second one.',
      `Then record where it went: autodev docs published --name ${doc.id} --evidence <page URL>`,
    ],
  };
}

/**
 * Record where an authorised document was published.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, id: string, url: string }} input
 */
export async function recordPublished(workspace, input) {
  assertEnabled(input.manifest);
  const paths = docPaths(workspace, input.projectId);
  let url;
  try {
    url = new URL(String(input.url));
  } catch {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Give the page URL the wiki skill returned.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'The page URL must be an https address without credentials.');
  const result = await withLock(`${paths.index}.lock`, async () => {
    const index = readDocs(workspace, input.projectId);
    const doc = docOf(index, input.id);
    if (doc.status === 'prepared') throw new AutoDevError(ErrorCodes.APPROVAL_REQUIRED, `This document was not authorised for publishing. Run: autodev docs publish --name ${doc.id}`);
    index[doc.id] = { ...doc, status: 'published', url: `${url.origin}${url.pathname}${url.search}`, publishedAt: new Date().toISOString() };
    atomicWriteJson(paths.index, index);
    return index[doc.id];
  });
  await appendAudit(workspace, input.projectId, { action: 'docs.published', outcome: 'success', details: { id: result.id, title: result.title, url: result.url } });
  return result;
}
