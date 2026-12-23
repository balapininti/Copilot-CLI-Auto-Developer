/**
 * Building a large story one end-to-end slice at a time.
 *
 * A plan may have a "## Slices" section, each line naming the repositories the
 * slice touches:
 *
 *   1. [service-api, web-ui] A customer sees their discount on the order page
 *
 * Each slice is built and compiled and unit-tested before the next is started.
 * The gates for the finished change are unchanged and still cover all of it.
 */

import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { sha256 } from '../core/hash.js';

/**
 * @typedef {{ number: number, repositories: string[], what: string, key: string }} Slice
 */

/**
 * @param {string | null | undefined} planText
 * @returns {Slice[]} empty when the plan has no slices
 */
export function planSlices(planText) {
  const section = /^#{1,4}\s+Slices\b[^\n]*\n([\s\S]*?)(?=^#{1,4}\s|(?![\s\S]))/im.exec(String(planText ?? ''))?.[1];
  if (!section) return [];
  /** @type {Slice[]} */
  const slices = [];
  for (const line of section.split('\n')) {
    if (!/^\s*\d+[.)]/.test(line)) continue;
    const match = /^\s*(\d+)[.)]\s+\[([^\]]+)\]\s*(\S.*)$/.exec(line);
    if (!match) {
      throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `A slice is written "1. [repository, repository] what works when it is done". This line is not: ${line.trim().slice(0, 160)}`);
    }
    const repositories = match[2].split(',').map((name) => name.trim()).filter(Boolean);
    slices.push({ number: Number(match[1]), repositories, what: match[3].trim(), key: sha256(`${repositories.join(',')}|${match[3].trim()}`).slice(0, 16) });
  }
  if (new Set(slices.map((slice) => slice.number)).size !== slices.length) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Two slices of the plan have the same number.');
  return slices.sort((a, b) => a.number - b.number);
}

/**
 * @param {Record<string, any>} run
 * @returns {Array<Slice & { done: boolean }>}
 */
export function sliceProgress(run) {
  // Kept by what a slice says, so revising another part of the plan does not undo it.
  return planSlices(run.plan?.text).map((slice) => ({ ...slice, done: Boolean(run.slicesDone?.[slice.key]) }));
}

/**
 * The slice to build next. A slice whose repositories are all finished (released, or with a pull request) no longer counts.
 * @template {{ number: number, repositories: string[], done: boolean }} S
 * @param {S[]} slices in order
 * @param {(repository: string) => boolean} finished
 * @returns {S | null}
 */
export function firstOpenSlice(slices, finished) {
  return slices.find((slice) => !slice.done && !slice.repositories.every(finished)) ?? null;
}
