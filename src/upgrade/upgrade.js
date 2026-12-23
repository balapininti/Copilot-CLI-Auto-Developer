/**
 * Bring an installed copy of the framework up to this release without losing
 * what its owner changed.
 *
 * Every file is compared three ways: as installed, as it was released, and as
 * it is now. Unchanged files are replaced, files only the owner changed are
 * kept, and files both sides changed are merged. Where the two changes touch
 * the same lines, nothing is written until a person or an agent has settled it.
 * Files that exist only in the installed copy are never touched.
 *
 * No npm dependency: this runs from a fresh download.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { joinHistories, keyOf, plain, readHistory, writeHistory } from './history.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', 'logs', '.vscode', '.idea']);
const SKIP_FILES = /^(\.DS_Store|Thumbs\.db|.*\.log)$/i;
const INSTALLED = 'releases/installed.br';
const MARKER = /^(<{7}|={7}|>{7}|\|{7})( |$)/m;

export class UpgradeError extends Error {}

/** @param {string} root @returns {string[]} relative paths with forward slashes */
function listFiles(root) {
  /** @type {string[]} */
  const found = [];
  const walk = (/** @type {string} */ dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() ? SKIP_DIRS.has(entry.name) : !entry.isFile() || SKIP_FILES.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(path.relative(root, full).split(path.sep).join('/'));
    }
  };
  walk(root);
  return found.filter((file) => file !== INSTALLED).sort();
}

/** @param {string} dir */
function packageName(dir) {
  try {
    return JSON.parse(plain(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))).name ?? null;
  } catch {
    return null;
  }
}

/** Lines in one text and not the other, both ways. @param {string} a @param {string} b */
function distance(a, b) {
  /** @type {Map<string, number>} */
  const count = new Map();
  for (const line of a.split('\n')) count.set(line, (count.get(line) ?? 0) + 1);
  for (const line of b.split('\n')) count.set(line, (count.get(line) ?? 0) - 1);
  let total = 0;
  for (const value of count.values()) total += Math.abs(value);
  return total;
}

/**
 * @param {string} mine @param {string} base @param {string} theirs
 * @returns {{ text: string, conflicts: number }}
 */
function merge3(mine, base, theirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-merge-'));
  try {
    const files = [mine, base, theirs].map((text, index) => {
      const file = path.join(dir, String(index));
      fs.writeFileSync(file, text);
      return file;
    });
    const run = spawnSync('git', ['merge-file', '-p', '--diff3', '-L', 'YOURS (installed)', '-L', 'ORIGINAL', '-L', 'NEW RELEASE', ...files], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (run.error || run.status === null || run.status > 127) throw new UpgradeError(`git could not merge a file: ${run.error?.message ?? run.stderr}. Git must be installed.`);
    return { text: run.stdout, conflicts: run.status };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @typedef {{ path: string, action: 'add' | 'update' | 'merge' | 'conflict' | 'remove' | 'keep-yours' | 'keep-removed', why: string, text?: string, staged?: string, conflicts?: number }} Change
 */

/**
 * Work out what the upgrade would do. Writes only to a staging folder outside the installed copy.
 * @param {{ source: string, target: string, keep?: string[], take?: string[], stagingRoot?: string }} input
 */
export function planUpgrade(input) {
  const source = fs.realpathSync.native(input.source);
  if (!fs.existsSync(input.target)) throw new UpgradeError(`There is no folder ${input.target}.`);
  const target = fs.realpathSync.native(input.target);
  const name = packageName(source);
  if (!name || packageName(target) !== name) throw new UpgradeError(`${target} is not an installed copy of this framework (its package.json has another name). Give the automation folder itself.`);
  if (source === target || source.startsWith(target + path.sep) || target.startsWith(source + path.sep)) throw new UpgradeError('The download and the installed copy must be two separate folders.');

  const lastInstall = readHistory(path.join(target, INSTALLED));
  const history = joinHistories(readHistory(path.join(source, 'releases', 'history.br')), lastInstall);
  // Only the record of the last upgrade shows that a file was there. Without it, a file that is missing
  // is one the installed version did not have yet, and leaving it out would break what needs it.
  const hadBefore = lastInstall.releases.at(-1)?.files ?? {};
  /** @type {Map<string, string[]>} every released text of a path, oldest first */
  const versions = new Map();
  for (const release of history.releases) {
    for (const [file, key] of Object.entries(release.files)) {
      const list = versions.get(file) ?? [];
      if (list.at(-1) !== key) list.push(key);
      versions.set(file, list);
    }
  }
  const newFiles = listFiles(source);
  const read = (/** @type {string} */ root, /** @type {string} */ file) => (fs.existsSync(path.join(root, file)) ? plain(fs.readFileSync(path.join(root, file), 'utf8')) : null);

  const staging = path.join(input.stagingRoot ?? os.tmpdir(), `autodev-upgrade-${createHash('sha256').update(target).digest('hex').slice(0, 10)}`);
  const recordFile = path.join(staging, 'staged.json');
  /** @type {Record<string, string>} what a staged conflict was made from */
  let record = {};
  try {
    record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  } catch {
    // nothing staged yet
  }
  const keep = new Set(input.keep ?? []);
  const take = new Set(input.take ?? []);
  /** @type {Change[]} */
  const changes = [];
  let same = 0;

  for (const file of [...new Set([...newFiles, ...versions.keys()])].sort()) {
    const theirs = newFiles.includes(file) ? read(source, file) : null;
    // The history is compressed data of the framework's own; the new one always replaces the old one.
    if (file.endsWith('.br')) {
      changes.push({ path: file, action: 'update', why: 'the record of earlier releases' });
      continue;
    }
    const mine = read(target, file);
    const keys = versions.get(file) ?? [];
    if (theirs === null) {
      if (mine === null) continue;
      if (keep.has(file)) changes.push({ path: file, action: 'keep-yours', why: 'no longer part of the framework; you chose to keep it' });
      else if (keys.includes(keyOf(mine))) changes.push({ path: file, action: 'remove', why: 'no longer part of the framework, and you had not changed it' });
      else changes.push({ path: file, action: 'keep-yours', why: 'no longer part of the framework, but you changed it; decide whether you still need it' });
      continue;
    }
    if (mine === null) {
      if (hadBefore[file] === keyOf(theirs)) changes.push({ path: file, action: 'keep-removed', why: 'you removed it since the last upgrade, and it has not changed' });
      else changes.push({ path: file, action: 'add', why: 'missing from your copy', text: theirs });
      continue;
    }
    if (keyOf(mine) === keyOf(theirs)) {
      same += 1;
      continue;
    }
    if (keep.has(file)) {
      changes.push({ path: file, action: 'keep-yours', why: 'you chose to keep your version; this release\'s changes to it are not applied' });
      continue;
    }
    if (keys.includes(keyOf(mine))) {
      changes.push({ path: file, action: 'update', why: 'you had not changed it', text: theirs });
      continue;
    }
    if (take.has(file)) {
      changes.push({ path: file, action: 'update', why: 'you chose the new version over your own (yours is in the backup)', text: theirs });
      continue;
    }
    // Changed by the owner. It was made from what the last upgrade installed, if one was recorded; otherwise from
    // the release it is closest to, the older one when two are as close. An install can hold files of several releases.
    // This release itself is never guessed as the start: that would take its change for something the owner undid.
    const recorded = hadBefore[file];
    const older = keys.filter((key) => key !== keyOf(theirs));
    const candidates = recorded ? [recorded] : older.length > 0 ? older : keys;
    const base = candidates.map((key) => history.texts[key]).filter((text) => text !== undefined)
      .reduce((/** @type {{ text: string, far: number } | null} */ best, text) => {
        const far = distance(mine, text);
        return !best || far < best.far ? { text, far } : best;
      }, null);
    const merged = merge3(mine, base?.text ?? '', theirs);
    if (merged.conflicts === 0 && merged.text === mine) {
      changes.push({ path: file, action: 'keep-yours', why: 'only you changed it' });
      continue;
    }
    if (merged.conflicts === 0) {
      changes.push({ path: file, action: 'merge', why: 'you and this release changed different parts', text: merged.text });
      continue;
    }
    const staged = path.join(staging, 'conflicts', ...file.split('/'));
    const madeFrom = `${keyOf(mine)}:${keyOf(theirs)}`;
    if (record[file] === madeFrom && fs.existsSync(staged)) {
      const settled = plain(fs.readFileSync(staged, 'utf8'));
      if (!MARKER.test(settled)) {
        changes.push({ path: file, action: 'merge', why: 'you and this release changed the same lines; settled in the staged file', text: settled, staged });
        continue;
      }
    } else {
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.writeFileSync(staged, merged.text);
      record[file] = madeFrom;
    }
    changes.push({ path: file, action: 'conflict', why: 'you and this release changed the same lines', staged, conflicts: merged.conflicts });
  }
  if (Object.keys(record).length > 0) {
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(recordFile, JSON.stringify(record, null, 2));
  }
  const unknown = [...keep, ...take].filter((file) => !changes.some((change) => change.path === file));
  if (unknown.length > 0) throw new UpgradeError(`Not a file this upgrade changes: ${unknown.join(', ')}. Use the paths as the plan lists them.`);
  return { source, target, staging, changes, same };
}

/** @param {ReturnType<typeof planUpgrade>} plan */
export function summarize(plan) {
  const of = (/** @type {Change['action']} */ action) => plan.changes.filter((change) => change.action === action);
  const conflicts = of('conflict');
  return {
    installedCopy: plan.target,
    alreadyTheSame: plan.same,
    added: of('add').map((change) => change.path),
    updated: of('update').map((change) => change.path),
    removed: of('remove').map((change) => change.path),
    merged: of('merge').map((change) => ({ path: change.path, why: change.why })),
    keptYours: [...of('keep-yours'), ...of('keep-removed')].map((change) => ({ path: change.path, why: change.why })),
    conflicts: conflicts.map((change) => ({ path: change.path, places: change.conflicts, settleIn: change.staged })),
    next: conflicts.length > 0
      ? 'For each conflict: open the file named in settleIn, combine both changes, remove the <<<<<<< ||||||| ======= >>>>>>> lines, and run this again. Or decide for the whole file: --keep-mine <path> or --take-new <path>. Nothing is written to the installed copy until none are left.'
      : 'Nothing is in the way. Add --apply to do it.',
  };
}

/**
 * @param {ReturnType<typeof planUpgrade>} plan
 * @param {{ now?: Date }} [options]
 */
export function applyUpgrade(plan, options = {}) {
  const open = plan.changes.filter((change) => change.action === 'conflict');
  if (open.length > 0) throw new UpgradeError(`${open.length} file(s) still have conflicts: ${open.map((change) => change.path).join(', ')}. Nothing was changed.`);
  const { source, target } = plan;
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  // Beside the installed copy, in the workspace's state folder, where agents cannot edit it.
  const backup = path.join(path.dirname(target), 'state', 'upgrade-backups', stamp);
  const writes = plan.changes.filter((change) => ['add', 'update', 'merge', 'remove'].includes(change.action));
  /** @type {string[]} */
  const added = [];
  fs.mkdirSync(path.join(backup, 'files'), { recursive: true });
  for (const change of [...writes.map((entry) => entry.path), INSTALLED]) {
    const from = path.join(target, change);
    if (!fs.existsSync(from)) {
      added.push(change);
      continue;
    }
    fs.mkdirSync(path.dirname(path.join(backup, 'files', change)), { recursive: true });
    fs.copyFileSync(from, path.join(backup, 'files', change));
  }
  fs.writeFileSync(path.join(backup, 'restore.json'), JSON.stringify({ target, added }, null, 2));

  for (const change of writes) {
    const to = path.join(target, change.path);
    if (change.action === 'remove') {
      fs.rmSync(to);
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (change.text === undefined || change.action === 'add') {
      fs.copyFileSync(path.join(source, change.path), to);
      continue;
    }
    // The installed file's own line endings are kept, so git and editors show only real changes.
    const crlf = fs.readFileSync(to, 'utf8').includes('\r\n');
    fs.writeFileSync(to, crlf ? change.text.replace(/\n/g, '\r\n') : change.text);
  }
  // What this release looked like, so that the next upgrade can tell the owner's later changes apart.
  /** @type {import('./history.js').History} */
  const installed = { releases: [{ id: 'installed', date: (options.now ?? new Date()).toISOString(), files: {} }], texts: {} };
  for (const file of listFiles(source).filter((entry) => !entry.endsWith('.br'))) {
    const text = plain(fs.readFileSync(path.join(source, file), 'utf8'));
    installed.releases[0].files[file] = keyOf(text);
    installed.texts[keyOf(text)] = text;
  }
  fs.mkdirSync(path.join(target, 'releases'), { recursive: true });
  writeHistory(path.join(target, INSTALLED), installed);
  fs.rmSync(plan.staging, { recursive: true, force: true });
  return {
    applied: writes.length, backup,
    next: [
      `In ${target}: npm ci`,
      'npm run check',
      'node scripts/autodev.mjs discovery verify   (and "discovery install" again if you use the user-level install)',
      'Start a new Copilot session.',
      `To undo: node "${path.join(source, 'scripts', 'upgrade.mjs')}" --restore "${backup}"`,
    ],
  };
}

/**
 * Put back what an upgrade replaced.
 * @param {string} backup
 */
export function restoreUpgrade(backup) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(path.join(backup, 'restore.json'), 'utf8'));
  } catch {
    throw new UpgradeError(`${backup} is not a backup made by an upgrade.`);
  }
  const files = path.join(backup, 'files');
  const saved = fs.readdirSync(files, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(files, path.join(entry.parentPath, entry.name)));
  for (const file of saved) {
    fs.mkdirSync(path.dirname(path.join(record.target, file)), { recursive: true });
    fs.copyFileSync(path.join(files, file), path.join(record.target, file));
  }
  for (const file of record.added) fs.rmSync(path.join(record.target, file), { force: true });
  return { restored: saved.length, removed: record.added.length, target: record.target, next: 'Run npm ci in the installed copy.' };
}
