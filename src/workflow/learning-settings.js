/**
 * Settings for the learnings every project shares (skill and agent scope),
 * for consolidation, and for publishing.
 *
 *   .github/learnings/settings.json   optional; maintained by a person
 *
 * Project-scoped learnings follow `learning.persistence` in that project's
 * project.yaml. Shared learnings cannot depend on whichever project happened
 * to be active when a rule was proposed, so they have their own setting here.
 * Agents cannot edit the file: the hook protects the whole framework folder.
 */

import path from 'node:path';

import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { readJson } from '../core/state-store.js';

export const LEARNING_SETTINGS_FILE = 'settings.json';

export const DEFAULT_LEARNING_SETTINGS = Object.freeze({
  shared: Object.freeze({ persistence: 'auto-save', maxPerDay: 5 }),
  consolidation: Object.freeze({ maxRulesPerFile: 30, retireAfterContradictions: 2 }),
  publish: Object.freeze({ enabled: true, remote: 'origin', branch: 'autodev/learnings' }),
});

/** Branches learnings are never pushed to; they go to their own branch for a person to merge. */
const PROTECTED_BRANCH = /^(main|master|develop|trunk|release(\/.*)?|HEAD)$/i;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function boundedInt(value, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || /** @type {number} */ (value) < min || /** @type {number} */ (value) > max) {
    throw new AutoDevError(ErrorCodes.CONFIG_INVALID, `Learning settings: expected a whole number from ${min} to ${max}, got ${JSON.stringify(value)}.`);
  }
  return /** @type {number} */ (value);
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @returns {{ shared: { persistence: 'auto-save' | 'explicit-approval-only', maxPerDay: number }, consolidation: { maxRulesPerFile: number, retireAfterContradictions: number }, publish: { enabled: boolean, remote: string, branch: string } }}
 */
export function loadLearningSettings(workspace) {
  const raw = readJson(path.join(workspace.learningsDir, LEARNING_SETTINGS_FILE), /** @type {Record<string, any>} */ ({}));
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new AutoDevError(ErrorCodes.CONFIG_INVALID, 'Learning settings must be a JSON object.');
  const persistence = raw.shared?.persistence;
  const remote = raw.publish?.remote ?? DEFAULT_LEARNING_SETTINGS.publish.remote;
  const branch = raw.publish?.branch ?? DEFAULT_LEARNING_SETTINGS.publish.branch;
  for (const [label, ref] of [['publish.remote', remote], ['publish.branch', branch]]) {
    if (typeof ref !== 'string' || !SAFE_REF.test(ref) || ref.includes('..') || ref.endsWith('/') || ref.endsWith('.lock')) {
      throw new AutoDevError(ErrorCodes.CONFIG_INVALID, `Learning settings: ${label} is not a valid name.`);
    }
  }
  if (PROTECTED_BRANCH.test(branch)) {
    throw new AutoDevError(ErrorCodes.CONFIG_INVALID, `Learning settings: publish.branch may not be "${branch}". Learnings are pushed to their own branch, and a person merges it.`);
  }
  return {
    shared: {
      // Saving without review is the default; any other value that is present asks for approval.
      persistence: persistence === undefined || persistence === null || persistence === 'auto-save' ? 'auto-save' : 'explicit-approval-only',
      maxPerDay: boundedInt(raw.shared?.maxPerDay, DEFAULT_LEARNING_SETTINGS.shared.maxPerDay, 0, 50),
    },
    consolidation: {
      maxRulesPerFile: boundedInt(raw.consolidation?.maxRulesPerFile, DEFAULT_LEARNING_SETTINGS.consolidation.maxRulesPerFile, 5, 200),
      retireAfterContradictions: boundedInt(raw.consolidation?.retireAfterContradictions, DEFAULT_LEARNING_SETTINGS.consolidation.retireAfterContradictions, 2, 20),
    },
    publish: { enabled: raw.publish?.enabled !== false, remote, branch },
  };
}
