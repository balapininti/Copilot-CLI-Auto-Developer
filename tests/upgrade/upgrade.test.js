import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { keyOf, readHistory, writeHistory } from '../../src/upgrade/history.js';
import { applyUpgrade, planUpgrade, restoreUpgrade, summarize } from '../../src/upgrade/upgrade.js';
import { AUTOMATION_ROOT } from '../../src/core/workspace.js';
import { removeDir, tempDir } from '../helpers.js';

const PKG = '{ "name": "fw" }\n';
const lines = (/** @type {Record<number, string>} */ over = {}) => `${Array.from({ length: 20 }, (_, index) => over[index + 1] ?? `line ${index + 1}`).join('\n')}\n`;

describe('upgrading an installed copy', () => {
  /** @type {string} */ let root;
  /** @type {string} */ let source;
  /** @type {string} */ let target;
  const write = (/** @type {string} */ dir, /** @type {Record<string, string>} */ files) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
  };
  const read = (/** @type {string} */ name) => fs.readFileSync(path.join(target, name), 'utf8');
  const release = (/** @type {Array<Record<string, string>>} */ versions) => {
    fs.mkdirSync(path.join(source, 'releases'), { recursive: true });
    writeHistory(path.join(source, 'releases', 'history.br'), {
      releases: versions.map((files, index) => ({ id: `v${index}`, date: `2026-01-0${index + 1}`, files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, keyOf(text)])) })),
      texts: Object.fromEntries(versions.flatMap((files) => Object.values(files).map((text) => [keyOf(text), text]))),
    });
  };
  const plan = (options = {}) => planUpgrade({ source, target, stagingRoot: path.join(root, 'tmp'), ...options });

  beforeEach(() => {
    root = tempDir('autodev-upgrade-');
    source = path.join(root, 'download');
    target = path.join(root, 'ws', 'automation');
    fs.mkdirSync(path.join(root, 'tmp'));
  });
  afterEach(() => removeDir(root));

  test('replaces what was untouched, merges what both changed, keeps the rest, and can be undone', () => {
    const v1 = { 'package.json': PKG, 'same.md': 'a\n', 'old.md': 'old 1\n', 'both.md': lines(), 'mine.md': 'as released\n', 'gone.md': 'gone\n', 'gone-mine.md': 'gone\n', 'dropped.md': 'x\n' };
    release([v1]);
    write(source, { 'package.json': PKG, 'same.md': 'a\n', 'old.md': 'old 2\n', 'both.md': lines({ 2: 'NEW' }), 'mine.md': 'as released\n', 'new/file.md': 'new\n', 'dropped.md': 'x\n' });
    // The installed copy has Windows line endings, which are not a change.
    write(target, { 'package.json': PKG, 'same.md': 'a\r\n', 'old.md': 'old 1\r\n', 'both.md': lines({ 18: 'MINE' }).replace(/\n/g, '\r\n'), 'mine.md': 'my text\n', 'gone.md': 'gone\n', 'gone-mine.md': 'gone, but edited\n', 'own-skill/SKILL.md': 'mine alone\n', 'node_modules/x.js': '1' });
    const before = read('both.md');
    const planned = plan();
    const summary = summarize(planned);
    assert.deepEqual(summary.updated, ['old.md', 'releases/history.br']);
    assert.deepEqual(summary.added, ['dropped.md', 'new/file.md'], 'a file the installed version may never have had is added, not taken for removed');
    assert.deepEqual(summary.removed, ['gone.md']);
    assert.deepEqual(summary.merged.map((entry) => entry.path), ['both.md']);
    assert.deepEqual(summary.keptYours.map((entry) => entry.path), ['gone-mine.md', 'mine.md']);
    assert.equal(read('old.md'), 'old 1\r\n', 'planning changes nothing');

    const done = applyUpgrade(planned);
    assert.equal(read('old.md'), 'old 2\r\n', 'line endings of the installed file are kept');
    assert.equal(read('both.md'), lines({ 2: 'NEW', 18: 'MINE' }).replace(/\n/g, '\r\n'));
    assert.equal(read('mine.md'), 'my text\n');
    assert.equal(read('own-skill/SKILL.md'), 'mine alone\n');
    assert.equal(fs.existsSync(path.join(target, 'gone.md')), false);
    assert.equal(read('dropped.md'), 'x\n');

    // Doing it again changes nothing but the history file, and my merged change is still seen as mine.
    const again = summarize(plan());
    assert.deepEqual([again.added, again.removed, again.merged, again.conflicts], [[], [], [], []]);
    assert.ok(again.keptYours.some((entry) => entry.path === 'both.md'));

    fs.rmSync(path.join(target, 'dropped.md'));
    assert.ok(summarize(plan()).keptYours.some((entry) => entry.path === 'dropped.md'), 'removed after an upgrade: stays removed');

    restoreUpgrade(done.backup);
    assert.equal(read('both.md'), before);
    assert.equal(read('gone.md'), 'gone\n');
    assert.equal(fs.existsSync(path.join(target, 'new', 'file.md')), false);
  });

  test('the same lines changed on both sides: nothing is written until it is settled', () => {
    release([{ 'package.json': PKG, 'a.md': lines(), 'b.md': 'b1\n' }]);
    write(source, { 'package.json': PKG, 'a.md': lines({ 5: 'THEIRS' }), 'b.md': 'b2\n' });
    write(target, { 'package.json': PKG, 'a.md': lines({ 5: 'MINE' }), 'b.md': 'b1\n' });
    const first = plan();
    const [conflict] = summarize(first).conflicts;
    assert.equal(conflict.path, 'a.md');
    assert.throws(() => applyUpgrade(first), /still have conflicts/);
    assert.equal(read('b.md'), 'b1\n');
    const staged = String(conflict.settleIn);
    assert.match(fs.readFileSync(staged, 'utf8'), /<<<<<<< YOURS[\s\S]*MINE[\s\S]*ORIGINAL[\s\S]*THEIRS/);
    fs.writeFileSync(staged, lines({ 5: 'MINE AND THEIRS' }));
    const settled = plan();
    assert.deepEqual(summarize(settled).conflicts, []);
    // Edited after it was settled: the settled text no longer covers it, so it is asked again.
    write(target, { 'a.md': lines({ 5: 'MINE, LATER' }) });
    assert.equal(summarize(plan()).conflicts.length, 1);
    write(target, { 'a.md': lines({ 5: 'MINE' }) });
    fs.writeFileSync(staged, lines({ 5: 'MINE AND THEIRS' }));
    assert.equal(summarize(plan({ keep: ['a.md'] })).keptYours[0].path, 'a.md');
    assert.ok(summarize(plan({ take: ['a.md'] })).updated.includes('a.md'));
    assert.throws(() => plan({ keep: ['typo.md'] }), /Not a file/);
  });

  test('files copied by hand from different versions each merge from the version they came from', () => {
    const v1 = { 'package.json': PKG, 'a.md': lines(), 'b.md': lines() };
    const v2 = { 'package.json': PKG, 'a.md': lines({ 3: 'v2', 10: 'v2' }), 'b.md': lines({ 3: 'v2' }) };
    release([v1, v2]);
    write(source, { 'package.json': PKG, 'a.md': lines({ 3: 'v3', 10: 'v2' }), 'b.md': lines({ 3: 'v3' }) });
    write(target, { 'package.json': PKG, 'a.md': lines({ 3: 'v2', 10: 'v2', 18: 'MINE' }), 'b.md': lines({ 18: 'MINE' }) });
    const planned = plan();
    assert.deepEqual(summarize(planned).conflicts, []);
    applyUpgrade(planned);
    assert.equal(read('a.md'), lines({ 3: 'v3', 10: 'v2', 18: 'MINE' }));
    assert.equal(read('b.md'), lines({ 3: 'v3', 18: 'MINE' }));
  });

  test('a change to the same line is a conflict even when the history already holds the new release', () => {
    const next = { 'package.json': PKG, 'a.md': lines({ 5: 'THEIRS' }) };
    release([{ 'package.json': PKG, 'a.md': lines() }, next]);
    write(source, next);
    write(target, { 'package.json': PKG, 'a.md': lines({ 5: 'MINE' }) });
    assert.equal(summarize(plan()).conflicts.length, 1);
    // An old version put back on purpose stays when asked.
    write(target, { 'a.md': lines() });
    assert.equal(summarize(plan({ keep: ['a.md'] })).keptYours[0].path, 'a.md');
  });

  test('refuses a folder that is not an installed copy', () => {
    write(source, { 'package.json': PKG });
    write(target, { 'package.json': '{ "name": "other" }' });
    assert.throws(() => plan(), /not an installed copy/);
    assert.throws(() => planUpgrade({ source, target: source }), /separate folders/);
  });

  test('the shipped history can be read and covers the repository', () => {
    const history = readHistory(path.join(AUTOMATION_ROOT, 'releases', 'history.br'));
    assert.ok(history.releases.length >= 26);
    for (const entry of history.releases) for (const key of Object.values(entry.files)) assert.ok(key in history.texts);
    assert.ok(history.releases.at(-1)?.files['src/cli/main.js']);
  });
});
