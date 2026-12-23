#!/usr/bin/env node
// Rebuilds releases/history.br from the commits on a branch (default: main), so
// that "scripts/upgrade.mjs" can recognise and merge into any earlier version.
// Run it before publishing a release:  npm run release:history
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { keyOf, plain, writeHistory } from '../src/upgrade/history.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (/** @type {string[]} */ args, /** @type {string} */ input = '') => execFileSync('git', args, { cwd: root, input, maxBuffer: 512 * 1024 * 1024 });
const branch = process.argv[2] ?? 'main';

/** @type {Map<string, string>} git blob id -> text key */
const keys = new Map();
/** @type {Record<string, string>} */
const texts = {};
const releases = git(['log', '--reverse', '--format=%H %cI', branch]).toString().trim().split('\n').map((line) => {
  const [id, date] = line.split(' ');
  /** @type {Record<string, string>} */
  const files = {};
  const entries = git(['ls-tree', '-r', '-z', id]).toString().split('\0').filter(Boolean).map((entry) => {
    const [meta, name] = entry.split('\t');
    return { blob: meta.split(' ')[2], name };
  }).filter((entry) => !entry.name.startsWith('releases/'));
  const wanted = [...new Set(entries.map((entry) => entry.blob).filter((blob) => !keys.has(blob)))];
  if (wanted.length > 0) {
    const out = git(['cat-file', '--batch'], `${wanted.join('\n')}\n`);
    let at = 0;
    for (const blob of wanted) {
      const end = out.indexOf(10, at);
      const size = Number(out.subarray(at, end).toString().split(' ')[2]);
      const text = plain(out.subarray(end + 1, end + 1 + size).toString('utf8'));
      keys.set(blob, keyOf(text));
      texts[keyOf(text)] = text;
      at = end + 1 + size + 1;
    }
  }
  for (const entry of entries) files[entry.name] = /** @type {string} */ (keys.get(entry.blob));
  return { id: id.slice(0, 12), date, files };
});
writeHistory(path.join(root, 'releases', 'history.br'), { releases, texts });
process.stdout.write(`${releases.length} versions, ${Object.keys(texts).length} texts\n`);
