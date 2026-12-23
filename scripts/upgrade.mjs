#!/usr/bin/env node
// Brings an installed copy of the framework up to this release and keeps what
// you changed in it. Run it from the new download; it needs Node and git, and
// no "npm ci". See docs/upgrading.md.
//
//   node scripts/upgrade.mjs --into C:\DevWorkspace\automation            what would happen
//   node scripts/upgrade.mjs --into C:\DevWorkspace\automation --apply    do it
//   node scripts/upgrade.mjs --restore <backup folder>                    undo it
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { applyUpgrade, planUpgrade, restoreUpgrade, summarize } from '../src/upgrade/upgrade.js';

try {
  const { values } = parseArgs({
    options: { into: { type: 'string' }, apply: { type: 'boolean' }, restore: { type: 'string' }, 'keep-mine': { type: 'string', multiple: true }, 'take-new': { type: 'string', multiple: true } },
  });
  /** @type {Record<string, unknown>} */
  let data;
  if (values.restore) data = restoreUpgrade(path.resolve(values.restore));
  else {
    if (!values.into) throw new Error('Say which copy to upgrade: --into <the installed automation folder>');
    const plan = planUpgrade({ source: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), target: path.resolve(values.into), keep: values['keep-mine'], take: values['take-new'] });
    data = summarize(plan);
    if (values.apply) data = plan.changes.some((change) => change.action === 'conflict') ? { ...data, applied: 0 } : { ...data, ...applyUpgrade(plan) };
    if (Array.isArray(data.conflicts) && data.conflicts.length > 0) process.exitCode = 3;
  }
  process.stdout.write(`${JSON.stringify({ ok: true, data }, null, 2)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: { message: /** @type {Error} */ (error).message } }, null, 2)}\n`);
  process.exitCode = 1;
}
