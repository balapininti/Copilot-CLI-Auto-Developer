/**
 * Legacy mainframe source, kept locally as reference for modernisation work.
 *
 *   projects/<id>/legacy/inbox/<LIBRARY>/<MEMBER>   where a fetched member is put
 *   projects/<id>/legacy/source/<LIBRARY>/<MEMBER>.<ext>   the local copy
 *   projects/<id>/legacy/index.json                 what is held, and what each refers to
 *
 * How a member is fetched is not this module's business. A team's own skill
 * drives the terminal emulator (IBM Personal Communications, for instance)
 * in a session a person has already signed in to, and saves the member as a
 * text file in the inbox. `importInbox` then checks each file, records what
 * it refers to, and moves it into the store. Only the inbox is writable by
 * an agent; the store and the index are written here.
 *
 * The copy is reference material. It is never edited, never sent back to the
 * mainframe, and lives outside the repositories, so it cannot end up in a
 * commit or a pull request by accident.
 */

import fs from 'node:fs';
import path from 'node:path';

import { appendAudit } from '../core/audit.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { sha256 } from '../core/hash.js';
import { containsSecret } from '../core/redact.js';
import { atomicWriteFile, atomicWriteJson, ensureDir, readJson, withLock } from '../core/state-store.js';
import { projectDir } from '../core/workspace.js';
import { FETCHABLE, findReferences, LEGACY_TYPES, MEMBER } from './legacy-deps.js';

const LIBRARY = /^[A-Z#$@][A-Z0-9#$@-]{0,7}(\.[A-Z#$@][A-Z0-9#$@-]{0,7}){0,21}$/;
const MAX_MEMBER_BYTES = 2_000_000;
const EXTENSION = Object.freeze({ cobol: 'cbl', copybook: 'cpy', jcl: 'jcl', proc: 'proc', bms: 'bms', pli: 'pli', assembler: 'asm', rexx: 'rexx', sql: 'sql', other: 'txt' });

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 */
export function legacyPaths(workspace, projectId) {
  const root = path.join(projectDir(workspace, projectId), 'legacy');
  return { root, inbox: path.join(root, 'inbox'), source: path.join(root, 'source'), index: path.join(root, 'index.json') };
}

/**
 * @param {Record<string, any>} manifest
 */
export function assertEnabled(manifest) {
  if (manifest.legacy?.enabled) return;
  throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, 'This project has no legacy source configured. A person sets legacy.enabled and legacy.libraries in project.yaml.', { details: { field: 'legacy' } });
}

/**
 * @param {string} name
 */
export function memberName(name) {
  const clean = String(name ?? '').trim().toUpperCase();
  if (!MEMBER.test(clean)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `"${name}" is not a member name: one to eight letters, digits, #, $ or @, starting with a letter.`);
  return clean;
}

/**
 * A library must be one the project lists. The agent cannot widen where code is taken from.
 * @param {Record<string, any>} manifest
 * @param {string} name
 */
export function libraryOf(manifest, name) {
  const clean = String(name ?? '').trim().toUpperCase();
  const found = (manifest.legacy?.libraries ?? []).find((/** @type {any} */ library) => String(library.dataset).toUpperCase() === clean);
  if (!LIBRARY.test(clean) || !found) {
    throw new AutoDevError(ErrorCodes.PROJECT_SCOPE_VIOLATION, `"${name}" is not one of this project's legacy libraries.`, { details: { libraries: (manifest.legacy?.libraries ?? []).map((/** @type {any} */ library) => library.dataset) } });
  }
  return { dataset: clean, holds: found.holds ?? null };
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @returns {Record<string, any>} entries keyed "LIBRARY(MEMBER)"
 */
export function readIndex(workspace, projectId) {
  return readJson(legacyPaths(workspace, projectId).index, /** @type {Record<string, any>} */ ({}));
}

/**
 * Where each kind of member is looked for, from the project's own list.
 * @param {Record<string, any>} manifest
 * @param {string} kind a LEGACY_TYPES value
 */
function librariesFor(manifest, kind) {
  const all = manifest.legacy?.libraries ?? [];
  const matching = all.filter((/** @type {any} */ library) => library.holds === kind);
  return (matching.length > 0 ? matching : all.filter((/** @type {any} */ library) => !library.holds)).map((/** @type {any} */ library) => String(library.dataset).toUpperCase());
}

/**
 * Create the inbox and say how to use it.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @param {Record<string, any>} manifest
 */
export function openInbox(workspace, projectId, manifest) {
  assertEnabled(manifest);
  const { inbox } = legacyPaths(workspace, projectId);
  const libraries = (manifest.legacy.libraries ?? []).map((/** @type {any} */ library) => ({ dataset: String(library.dataset).toUpperCase(), holds: library.holds ?? 'any' }));
  for (const library of libraries) ensureDir(path.join(inbox, library.dataset));
  return {
    inbox, libraries, skill: manifest.legacy.skill,
    how: [
      `Download each member as text with the ${manifest.legacy.skill} skill, in the session the user has already signed in to.`,
      'Save it as <inbox>/<LIBRARY>/<MEMBER> (an extension is allowed and ignored). One member per file.',
      'Then run: autodev legacy import. It checks the files, records what each refers to and moves them into the local store.',
    ],
  };
}

/**
 * @param {Record<string, any>} index
 * @param {string} member
 */
function held(index, member) {
  return Object.values(index).filter((entry) => entry.member === member);
}

/**
 * The references of one stored member that name other members, each marked held or missing.
 * @param {Record<string, any>} manifest
 * @param {Record<string, any>} index
 * @param {Record<string, any>} entry
 */
function related(manifest, index, entry) {
  /** @type {Array<{ member: string, kind: string, held: boolean, lookIn: string[], possible?: boolean }>} */
  const out = [];
  for (const [field, kind] of Object.entries(FETCHABLE)) {
    for (const member of entry.references[field] ?? []) out.push({ member, kind, held: held(index, member).length > 0, lookIn: librariesFor(manifest, kind) });
  }
  for (const call of entry.references.dynamicCalls ?? []) {
    for (const member of call.possible) {
      if (!out.some((item) => item.member === member)) out.push({ member, kind: 'cobol', held: held(index, member).length > 0, lookIn: librariesFor(manifest, 'cobol'), possible: true });
    }
  }
  return out;
}

/**
 * Check every file in the inbox and move the good ones into the store.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, source?: string | null, dryRun?: boolean }} input
 */
export async function importInbox(workspace, input) {
  assertEnabled(input.manifest);
  const paths = legacyPaths(workspace, input.projectId);
  const limit = input.manifest.legacy.maxMembersPerDay;
  return withLock(`${paths.index}.lock`, async () => {
    const index = readIndex(workspace, input.projectId);
    const today = new Date().toISOString().slice(0, 10);
    let savedToday = Object.values(index).filter((entry) => String(entry.savedAt).startsWith(today)).length;
    /** @type {any[]} */
    const imported = [];
    /** @type {Array<{ file: string, why: string }>} */
    const refused = [];
    const folders = fs.existsSync(paths.inbox) ? fs.readdirSync(paths.inbox, { withFileTypes: true }) : [];
    for (const folder of folders) {
      if (!folder.isDirectory()) {
        refused.push({ file: folder.name, why: 'Put the file in a folder named after its library: <inbox>/<LIBRARY>/<MEMBER>.' });
        continue;
      }
      let library;
      try {
        library = libraryOf(input.manifest, folder.name);
      } catch {
        refused.push({ file: `${folder.name}/`, why: 'Not one of this project\'s legacy libraries.' });
        continue;
      }
      for (const file of fs.readdirSync(path.join(paths.inbox, folder.name), { withFileTypes: true })) {
        const label = `${folder.name}/${file.name}`;
        const absolute = path.join(paths.inbox, folder.name, file.name);
        const member = file.name.replace(/\.[^.]*$/, '').toUpperCase();
        if (!file.isFile() || !MEMBER.test(member)) {
          refused.push({ file: label, why: 'The file name must be the member name: one to eight characters.' });
          continue;
        }
        let bytes;
        try {
          bytes = fs.readFileSync(absolute);
        } catch (error) {
          // One unreadable file must not leave the others stored without a record.
          refused.push({ file: label, why: `Could not be read (${/** @type {NodeJS.ErrnoException} */ (error).code ?? 'error'}).` });
          continue;
        }
        if (bytes.length === 0 || bytes.length > MAX_MEMBER_BYTES) {
          refused.push({ file: label, why: bytes.length === 0 ? 'The file is empty: the download did not work.' : 'The file is larger than a source member can be.' });
          continue;
        }
        // Bytes that are not text mean the member was transferred as binary (still in EBCDIC).
        if (bytes.includes(0) || bytes.subarray(0, 4000).filter((byte) => byte < 9 || (byte > 13 && byte < 32)).length > 20) {
          refused.push({ file: label, why: 'Not readable text. Download it again as text (ASCII, with line breaks), not as binary.' });
          continue;
        }
        if (savedToday >= limit && !index[`${library.dataset}(${member})`]) {
          refused.push({ file: label, why: `The limit of ${limit} new members a day is reached. Tell the user.` });
          continue;
        }
        // A file transfer from a PC emulator may end the file with the old end-of-file character.
        const text = bytes.toString('utf8').replace(/\r\n/g, '\n').split(String.fromCharCode(26)).join('');
        const references = findReferences(text, library.holds && LEGACY_TYPES.includes(library.holds) ? library.holds : undefined);
        const relative = `source/${library.dataset}/${member}.${EXTENSION[/** @type {keyof typeof EXTENSION} */ (references.type)] ?? 'txt'}`;
        const key = `${library.dataset}(${member})`;
        const hash = sha256(text);
        const entry = {
          member, library: library.dataset, type: references.type, path: relative, lines: text.split('\n').length, sha256: hash,
          savedAt: new Date().toISOString(), source: input.source ?? null, changedSinceLastCopy: Boolean(index[key]) && index[key].sha256 !== hash,
          // A legacy program can hold a password in a literal. It is kept, because it is the code; it is flagged so nobody quotes it.
          mayContainSecret: containsSecret(text), references,
        };
        if (!input.dryRun) {
          if (index[key] && index[key].path !== relative) fs.rmSync(path.join(paths.root, index[key].path), { force: true });
          ensureDir(path.dirname(path.join(paths.root, relative)));
          atomicWriteFile(path.join(paths.root, relative), text);
          fs.rmSync(absolute, { force: true });
          if (!index[key]) savedToday += 1;
          index[key] = entry;
          atomicWriteJson(paths.index, index); // after every member, so the store and its index never disagree
        }
        imported.push(entry);
      }
    }
    if (!input.dryRun && imported.length > 0) {
      atomicWriteJson(paths.index, index);
      await appendAudit(workspace, input.projectId, { action: 'legacy.imported', outcome: 'success', details: { source: input.source ?? null, members: imported.map((entry) => `${entry.library}(${entry.member})`) } });
    }
    const missing = new Map();
    for (const entry of imported) {
      for (const item of related(input.manifest, input.dryRun ? { ...index, ...Object.fromEntries(imported.map((e) => [`${e.library}(${e.member})`, e])) } : index, entry)) {
        if (!item.held) missing.set(item.member, { member: item.member, kind: item.kind, lookIn: item.lookIn, ...(item.possible ? { possible: true } : {}), referredToBy: entry.member });
      }
    }
    return {
      dryRun: Boolean(input.dryRun),
      imported: imported.map((entry) => ({ member: entry.member, library: entry.library, type: entry.type, lines: entry.lines, path: `legacy/${entry.path}`, changedSinceLastCopy: entry.changedSinceLastCopy, mayContainSecret: entry.mayContainSecret })),
      refused, stillMissing: [...missing.values()],
      next: missing.size > 0 ? 'These members are referred to and not held yet. Fetch the ones the task needs, then import again. autodev legacy related --name <MEMBER> shows the whole tree.' : imported.length > 0 ? 'Everything these members refer to is held.' : 'Nothing was imported.',
    };
  });
}

/**
 * A member and everything it leads to, as far as the local copy goes.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, member: string, depth?: number }} input
 */
export function relatedTree(workspace, input) {
  assertEnabled(input.manifest);
  const index = readIndex(workspace, input.projectId);
  const start = memberName(input.member);
  const depth = Math.min(Math.max(Number(input.depth) || 3, 1), 8);
  /** @type {Map<string, any>} */
  const seen = new Map();
  /** @type {Map<string, any>} */
  const missing = new Map();
  /** @type {Set<string>} */
  const tables = new Set();
  /** @type {any[]} */
  const dynamic = [];
  /** @type {Array<{ member: string, level: number, via: string | null }>} */
  const queue = [{ member: start, level: 0, via: null }];
  while (queue.length > 0) {
    const { member, level, via } = /** @type {{ member: string, level: number, via: string | null }} */ (queue.shift());
    if (seen.has(member)) continue;
    const copies = held(index, member);
    if (copies.length === 0) continue;
    for (const entry of copies) {
      seen.set(member, { member, library: entry.library, type: entry.type, lines: entry.lines, path: `legacy/${entry.path}`, level, referredToBy: via, mayContainSecret: entry.mayContainSecret });
      for (const table of entry.references.tables ?? []) tables.add(table);
      for (const call of entry.references.dynamicCalls ?? []) if (call.possible.length === 0) dynamic.push({ in: member, via: call.via });
      for (const item of related(input.manifest, index, entry)) {
        if (item.held) {
          if (level + 1 <= depth) queue.push({ member: item.member, level: level + 1, via: member });
        } else if (!missing.has(item.member)) {
          missing.set(item.member, { member: item.member, kind: item.kind, lookIn: item.lookIn, referredToBy: member, ...(item.possible ? { possible: true } : {}) });
        }
      }
    }
  }
  if (!seen.has(start)) {
    throw new AutoDevError(ErrorCodes.NOT_FOUND, `${start} is not held locally. Fetch it first: autodev legacy inbox`, { details: { lookIn: (input.manifest.legacy.libraries ?? []).map((/** @type {any} */ library) => library.dataset) } });
  }
  return {
    member: start, depth, held: [...seen.values()], missing: [...missing.values()], tables: [...tables].sort(),
    // A program name that is worked out at run time cannot be read from the source.
    unresolvedDynamicCalls: dynamic,
    complete: missing.size === 0 && dynamic.length === 0,
  };
}

/**
 * Legacy members a piece of text names, held or not.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @param {string} text
 */
export function membersNamedIn(workspace, projectId, text) {
  const index = readIndex(workspace, projectId);
  const words = new Set(String(text ?? '').toUpperCase().match(/\b[A-Z#$@][A-Z0-9#$@]{2,7}\b/g) ?? []);
  return [...new Set(Object.values(index).filter((entry) => words.has(entry.member)).map((entry) => entry.member))].sort().map((member) => {
    const entry = held(index, member)[0];
    return { member, library: entry.library, type: entry.type, path: `legacy/${entry.path}` };
  });
}
