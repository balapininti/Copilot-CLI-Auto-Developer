/**
 * The text of every file in every earlier release, in one compressed file.
 *
 * An installed copy may have been changed by its owner, and may have been
 * brought there without git. To merge a new release into it, the release each
 * file started from is needed; this is where it is looked up.
 *
 *   { releases: [{ id, date, files: { path: key } }], texts: { key: content } }
 *
 * No npm dependency: the upgrade runs from a fresh download.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

/** Line endings differ between a clone, a download and Windows; they are not a change someone made. @param {string} text */
export const plain = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
/** @param {string} text */
export const keyOf = (text) => createHash('sha256').update(plain(text)).digest('hex').slice(0, 24);

/**
 * @typedef {{ releases: Array<{ id: string, date: string, files: Record<string, string> }>, texts: Record<string, string> }} History
 */

/** @param {string} file @returns {History} */
export function readHistory(file) {
  if (!fs.existsSync(file)) return { releases: [], texts: {} };
  return JSON.parse(zlib.brotliDecompressSync(fs.readFileSync(file)).toString('utf8'));
}

/** @param {string} file @param {History} history */
export function writeHistory(file, history) {
  const { constants } = zlib;
  fs.writeFileSync(file, zlib.brotliCompressSync(Buffer.from(JSON.stringify(history)), { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_LGWIN]: 24 } }));
}

/** @param {History[]} parts @returns {History} */
export function joinHistories(...parts) {
  return { releases: parts.flatMap((part) => part.releases).sort((a, b) => a.date.localeCompare(b.date)), texts: Object.assign({}, ...parts.map((part) => part.texts)) };
}
