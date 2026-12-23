/**
 * Turning Agility REST assets into the one story shape the rest of the
 * framework uses. The API path and the browser path both feed this module, so
 * both return identical structures.
 */

import { AutoDevError, ErrorCodes } from '../../core/errors.js';
import { hashOf } from '../../core/hash.js';
import { createMasker } from '../../core/identifiers.js';
import { imagePath } from './images.js';

/** Number prefix -> asset type. Prefixes are the Agility defaults. */
const PREFIX_TYPES = Object.freeze({ S: 'Story', B: 'Story', D: 'Defect', E: 'Epic' });

const WORKITEM_ID = /^([A-Z]{1,3})-(\d{1,9})$/;

/**
 * @param {string} workitemId e.g. "S-01234" or "D-00042"
 * @returns {{ id: string, assetType: string }}
 */
export function parseWorkitemId(workitemId) {
  const id = String(workitemId ?? '').trim().toUpperCase();
  const match = WORKITEM_ID.exec(id);
  const assetType = match && Object.hasOwn(PREFIX_TYPES, match[1]) ? PREFIX_TYPES[/** @type {keyof typeof PREFIX_TYPES} */ (match[1])] : undefined;
  if (!match || !assetType) {
    throw new AutoDevError(
      ErrorCodes.INVALID_ARGUMENT,
      `"${workitemId}" is not a recognised Agility number. Expected a story (S-/B-), defect (D-) or epic (E-) number such as S-01234.`,
    );
  }
  return { id, assetType };
}

/**
 * @param {any} asset
 * @param {string | null | undefined} name
 * @returns {any}
 */
export function attr(asset, name) {
  if (!name) return null;
  const value = asset?.Attributes?.[name]?.value;
  return value === undefined ? null : value;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function list(value) {
  if (value === null || value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map(String).filter((item) => item.length > 0);
}

const ENTITIES = Object.freeze({ '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" });

/** @param {string} text */
const decode = (text) => text.replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[/** @type {keyof typeof ENTITIES} */ (entity)]);

/**
 * @param {string} tag
 * @param {string} name
 */
function tagAttribute(tag, name) {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3]).trim() : '';
}

/** Text apart from the places where a picture stands. @param {string} text */
const hasWords = (text) => text.replace(/\[image-\d+\]/g, '').trim().length > 0;

/**
 * Rich-text fields arrive as HTML; reduce them to readable plain text.
 * @param {unknown} html
 * @param {(src: string, name: string | null) => string} [onImage] what to write where a picture stands
 * @returns {string}
 */
export function htmlToText(html, onImage) {
  if (html === null || html === undefined) return '';
  return String(html)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<img\b[^>]*>/gi, (tag) => (onImage ? onImage(decode(tagAttribute(tag, 'src')), decode(tagAttribute(tag, 'alt')) || null) : ''))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, decode)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Attributes requested for a story or defect.
 * @param {Record<string, any>} manifest
 * @returns {string[]}
 */
export function storySelection(manifest) {
  const fields = manifest.agility.fields ?? {};
  return [
    'Name', 'Number', 'Description', 'Status.Name', 'Team.Name', 'Scope.Name', 'Timebox.Name',
    'Owners.Name', 'Estimate', 'Priority.Name', 'AssetState', 'ChangeDate',
    'Dependencies.Number', 'Dependants.Number',
    ...[fields.acceptanceCriteria, fields.releaseBranch].filter(Boolean),
  ];
}

/**
 * Work out which release branch the story names. A configured field wins;
 * otherwise a configured pattern is applied to the story text. When neither
 * yields a value the branch is null, and the caller treats that as a blocker.
 * @param {Record<string, any>} manifest
 * @param {any} asset
 * @param {string} text
 * @returns {{ releaseBranch: string | null, releaseBranchSource: string }}
 */
function findReleaseBranch(manifest, asset, text) {
  const field = manifest.agility.fields?.releaseBranch;
  const fromField = field ? htmlToText(attr(asset, field)) : '';
  if (fromField) return { releaseBranch: fromField, releaseBranchSource: `field ${field}` };
  const pattern = manifest.agility.releaseBranchPattern;
  if (pattern) {
    const match = new RegExp(pattern, 'im').exec(text);
    const branch = (match?.[1] ?? '').trim();
    if (branch) return { releaseBranch: branch, releaseBranchSource: 'pattern in story text' };
  }
  return { releaseBranch: null, releaseBranchSource: field || pattern ? 'not present in story' : 'not configured' };
}

/**
 * Acceptance criteria written into the description, under a heading or after "Acceptance criteria:".
 * @param {string} description plain text
 * @returns {string | null}
 */
export function criteriaInDescription(description) {
  const lines = description.split('\n');
  const start = lines.findIndex((line) => /^[\s#*_-]*acceptance\s+criteria\b[\s*_]*(:|-|$)/i.test(line));
  if (start < 0) return null;
  const found = [lines[start].replace(/^[\s#*_-]*acceptance\s+criteria\b[\s*_]*[:-]?[\s*_]*/i, '')];
  for (const line of lines.slice(start + 1)) {
    // The next heading ends the section: "Notes:", "## Design". A criterion that ends in a colon starts with a marker or "Given".
    if (/^\s*(#{1,6}\s+\S|[A-Z][A-Za-z ]{2,40}:\s*$)/.test(line) && !/^\s*(given|when|then|and|scenario)\b/i.test(line)) break;
    found.push(line);
  }
  const text = found.join('\n').trim();
  return text.length >= 10 && !/^(tbd|tba|n\/?a|none|todo|pending|to (be|follow)\b|will be\b|(please )?(see|refer to)\b.{0,40}(attach|link|doc|comment|design|wiki|confluence|page|below|above))/i.test(text) ? text : null;
}

/**
 * @param {any} asset one entry of the REST "Assets" array
 * @param {{ manifest: Record<string, any>, baseUrl: string, fetchedVia: 'api' | 'browser', comments?: any[], attachments?: any[], withSources?: boolean }} context
 *   withSources: also return where each picture is and what each masked number stands for. For immediate use, never to store or print.
 */
export function normalizeStory(asset, context) {
  const { manifest, baseUrl } = context;
  const fields = manifest.agility.fields ?? {};
  const oid = String(asset?.id ?? '');
  const number = String(attr(asset, 'Number') ?? '');
  const base = baseUrl.replace(/\/+$/, '');

  /** @type {Array<{ id: string, where: string, name: string | null, src: string }>} */
  const images = [];
  const addImage = (/** @type {string} */ where, /** @type {string} */ src, /** @type {string | null} */ name) => {
    const path = imagePath(src, base);
    const same = images.find((image) => image.src === src || (path !== null && imagePath(image.src, base) === path));
    if (same) return `[${same.id}]`;
    images.push({ id: `image-${images.length + 1}`, where, name, src });
    return `[image-${images.length}]`;
  };
  const textOf = (/** @type {unknown} */ html, /** @type {string} */ where) => htmlToText(html, (src, name) => addImage(where, src, name));

  const rawTitle = String(attr(asset, 'Name') ?? '');
  const rawDescription = textOf(attr(asset, 'Description'), 'description');
  const rawCriteria = fields.acceptanceCriteria ? textOf(attr(asset, fields.acceptanceCriteria), 'acceptance criteria') : '';
  const rawComments = (context.comments ?? []).map((comment) => ({ author: attr(comment, 'Author.Name'), createdAt: attr(comment, 'AuthoredAt'), text: textOf(attr(comment, 'Content'), 'comment') }));
  const { mask, identifiers } = createMasker([rawTitle, rawDescription, rawCriteria, ...rawComments.map((comment) => comment.text), ...(context.attachments ?? []).flatMap((attachment) => [attr(attachment, 'Name'), attr(attachment, 'Filename')])]);
  const title = mask(rawTitle);
  const description = mask(rawDescription);
  // A picture alone is not criteria that anything can be planned or tested against.
  const fromField = hasWords(rawCriteria) ? mask(rawCriteria) : '';
  const section = fromField ? null : criteriaInDescription(description);
  const fromDescription = section && hasWords(section) ? section : null;
  const comments = rawComments.map((comment) => ({ ...comment, text: mask(comment.text) }));
  const attachments = (context.attachments ?? []).map((attachment) => {
    const attachmentOid = String(attachment?.id ?? '');
    const entry = {
      oid: attachmentOid,
      name: mask(attr(attachment, 'Name')),
      filename: mask(attr(attachment, 'Filename')),
      contentType: attr(attachment, 'ContentType'),
      url: `${base}/attachment.img/${attachmentOid.split(':')[1] ?? ''}`,
    };
    if (/^image\//i.test(entry.contentType ?? '') || (!entry.contentType && /\.(png|jpe?g|gif|webp)$/i.test(entry.filename ?? ''))) addImage('attachment', entry.url, entry.filename ?? entry.name);
    return entry;
  });
  const acceptanceCriteria = fromField || fromDescription || '';

  return {
    id: number,
    oid,
    type: oid.split(':')[0] || null,
    title,
    description,
    acceptanceCriteria: acceptanceCriteria || null,
    acceptanceCriteriaSource: fromDescription ? 'section of the description' : fields.acceptanceCriteria ? `field ${fields.acceptanceCriteria}` : 'not configured',
    status: attr(asset, 'Status.Name'),
    priority: attr(asset, 'Priority.Name'),
    team: attr(asset, 'Team.Name'),
    project: attr(asset, 'Scope.Name'),
    sprint: attr(asset, 'Timebox.Name'),
    owners: list(attr(asset, 'Owners.Name')),
    estimate: attr(asset, 'Estimate'),
    changedAt: attr(asset, 'ChangeDate'),
    ...findReleaseBranch(manifest, asset, `${description}\n${acceptanceCriteria}`),
    dependencies: {
      upstream: list(attr(asset, 'Dependencies.Number')),
      downstream: list(attr(asset, 'Dependants.Number')),
    },
    comments,
    attachments,
    images: images.map(({ src, ...image }) => ({ ...image, name: mask(image.name), ...(context.withSources ? { src } : {}) })),
    imagesKey: images.length > 0 ? hashOf(images.map((image) => [image.id, imagePath(image.src, base) ?? image.src])) : null,
    maskedNumbers: [...identifiers().keys()],
    ...(context.withSources ? { identifiers: identifiers() } : {}),
    url: `${base}/assetdetail.v1?Number=${encodeURIComponent(number)}`,
    fetchedVia: context.fetchedVia,
    fetchedAt: new Date().toISOString(),
  };
}
