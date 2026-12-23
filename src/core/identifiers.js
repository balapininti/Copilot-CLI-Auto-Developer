/**
 * Social Security numbers in ticket text.
 *
 * A ticket often names the record it is about by its SSN. The agent needs to
 * look that record up, not to know the number. So each number becomes a label,
 * [SSN-1], wherever the ticket's text is shown or stored, and a lookup takes
 * the label. The number behind a label is never written down here: it is read
 * from the ticket again at the moment it is needed (see "db2 query --story").
 */

import { hashOf } from './hash.js';

const DASH = '[-\\u2010-\\u2015]';
const DASHED = new RegExp(`(?<!\\d)\\d{3}${DASH}\\d{2}${DASH}\\d{4}(?!\\d)`, 'g');
/** Nine digits, or spaced groups, can be anything. They count only in a ticket that speaks of SSNs. */
const UNDASHED = /(?:(?<=ssn)|(?<!\w))(?:\d{9}|\d{3}[ .]\d{2}[ .]\d{4})(?!\w)/gi;
const SPEAKS_OF_SSN = /\bssns?(?![a-z])|social\s+security/i;
const LABEL = /^\[?SSN-(\d{1,3})(:dashed)?\]?$/i;

/** @param {string} digits */
const dashed = (digits) => `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;

/**
 * A masker for the texts of one ticket. The same number gets the same label in all of them,
 * however it is written; labels are numbered in the order in which `mask` meets them.
 * @param {Array<unknown>} texts every text of the ticket, to decide what a bare number means
 */
export function createMasker(texts) {
  const all = texts.filter((text) => typeof text === 'string').join('\n');
  const bareToo = SPEAKS_OF_SSN.test(all) || new RegExp(DASHED.source).test(all);
  /** @type {Map<string, string>} digits -> label */
  const labels = new Map();
  const labelFor = (/** @type {string} */ found) => {
    const digits = found.replace(/\D/g, '');
    if (!labels.has(digits)) labels.set(digits, `SSN-${labels.size + 1}`);
    return `[${labels.get(digits)}]`;
  };
  /**
   * @template T
   * @param {T} text
   * @returns {T}
   */
  const mask = (text) => {
    if (typeof text !== 'string') return text;
    // One pass, so that labels follow the order in the text.
    const pattern = bareToo ? new RegExp(`${DASHED.source}|${UNDASHED.source}`, 'gi') : DASHED;
    return /** @type {any} */ (text.replace(pattern, labelFor));
  };
  return { mask, /** label -> digits */ identifiers: () => new Map([...labels].map(([digits, label]) => [label, digits])) };
}

/**
 * Mask a stored copy of a ticket that was saved before numbers were masked on reading.
 * @param {Record<string, any>} story
 */
export function maskStoredStory(story) {
  if (story.labelsKey !== undefined) return story;
  const fields = ['title', 'description', 'acceptanceCriteria'];
  const { mask } = createMasker(fields.map((field) => story[field]));
  for (const field of fields) if (typeof story[field] === 'string') story[field] = mask(story[field]);
  story.labelsKey = null; // its labels cannot be looked up until the ticket is read again
  return story;
}

/**
 * Fingerprint of a ticket's masked text. Labels mean the same as long as it does not change.
 * @param {{ title?: string | null, description?: string | null, acceptanceCriteria?: string | null, comments?: Array<{ text?: string | null }> }} story
 */
export const labelsKey = (story) => hashOf([story.title ?? '', story.description ?? '', story.acceptanceCriteria ?? '', (story.comments ?? []).map((comment) => comment.text ?? '')]);

/** @param {unknown} value */
export const isLabel = (value) => LABEL.test(String(value));

/**
 * The value a label stands for: nine digits, or 123-45-6789 for "SSN-1:dashed".
 * @param {string} label
 * @param {Map<string, string>} identifiers
 * @returns {string | null}
 */
export function valueOfLabel(label, identifiers) {
  const match = LABEL.exec(label);
  const digits = match ? identifiers.get(`SSN-${Number(match[1])}`) : null;
  if (!digits) return null;
  return match?.[2] ? dashed(digits) : digits;
}

/**
 * Put the labels back wherever these numbers appear in a result.
 * @template T
 * @param {T} value
 * @param {Map<string, string>} identifiers
 * @returns {T}
 */
export function hideIdentifiers(value, identifiers) {
  const known = [...identifiers].map(([label, digits]) => ({
    label: `[${label}]`, number: Number(digits),
    pattern: new RegExp(`(?<!\\d)${digits.slice(0, 3)}[^0-9A-Za-z]?${digits.slice(3, 5)}[^0-9A-Za-z]?${digits.slice(5)}(?!\\d)`, 'g'),
  }));
  /** @param {any} node @returns {any} */
  const walk = (node) => {
    if (typeof node === 'string') return known.reduce((text, { label, pattern }) => text.replace(pattern, label), node);
    if (typeof node === 'number' || typeof node === 'bigint') return known.find(({ number }) => number === Number(node))?.label ?? node;
    if (Array.isArray(node)) return node.map(walk);
    if (node && Object.getPrototypeOf(node) === Object.prototype) return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
    return node;
  };
  return walk(value);
}
