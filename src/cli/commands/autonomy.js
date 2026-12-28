/**
 * How well this works without a person: where stories stop, and how a finished
 * ticket turns out when it is worked again.
 */

import * as agility from '../../adapters/agility/client.js';
import { AutoDevError, ErrorCodes } from '../../core/errors.js';
import { autonomyReport } from '../../workflow/autonomy.js';
import { compareReplay, judgeReplay, removeReplay, REPLAY_VERDICTS, replayIdOf, replayReport, startReplay } from '../../workflow/replay.js';
import { assertStoryInProject, repoOf, storyOf, withTransport } from './integrations.js';

/** The replay a command is about, whether it was named by its own id or by the ticket's. @param {import('../main.js').CommandContext} ctx */
const replayOf = (ctx) => replayIdOf(storyOf(ctx));

/** @type {Record<string, import('../main.js').Command>} */
export const autonomyCommands = {
  'autonomy report': {
    summary: 'Where stories stopped for a person, how long they waited, and what went round in circles. No ticket text; "toPaste" has no ticket numbers either.',
    usage: 'autonomy report [--story <S-01234>] [--limit 20]',
    run: (ctx) => {
      const limit = ctx.flags.limit ? Number(ctx.flags.limit) : undefined;
      if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, '--limit is a whole number of stories.');
      return autonomyReport(ctx.workspace, { projectId: ctx.project().projectId, storyId: ctx.flags.story ? storyOf(ctx) : null, limit });
    },
  },

  'replay start': {
    summary: 'Work a finished ticket again from the code as it was before, in a folder that holds no later history. Nothing of it is pushed or put on the ticket.',
    usage: 'replay start --story <S-01234> --repo <name> [--release-branch <name>] [--shipped <commit> [--base <commit>]]',
    run: async (ctx) => {
      const { projectId, manifest, dir, repo } = repoOf(ctx);
      if (ctx.flags.base && !ctx.flags.shipped) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, '--base goes with --shipped.');
      const story = await withTransport(ctx, 'agility', async (transport) => {
        const read = await agility.readStory(transport, manifest, storyOf(ctx));
        assertStoryInProject(manifest, read);
        return read;
      });
      return startReplay(ctx.workspace, {
        projectId, manifest, dir, repo, story, shipped: ctx.flags.shipped, base: ctx.flags.base, releaseBranch: ctx.flags['release-branch'], dryRun: ctx.dryRun, env: ctx.env,
      });
    },
  },
  'replay compare': {
    summary: 'Compare a finished replay with what was shipped: files, and whether the shipped tests pass on the replayed code. Closes the replay.',
    usage: 'replay compare --story <S-01234> [--reason "why it stops unfinished"] [--skip-tests]',
    run: (ctx) => {
      const { projectId, manifest, dir } = ctx.project();
      return compareReplay(ctx.workspace, { projectId, manifest, dir, replayId: replayOf(ctx), reason: ctx.flags.reason, skipTests: ctx.flags['skip-tests'] === true, dryRun: ctx.dryRun });
    },
  },
  'replay verdict': {
    summary: 'Record what the user makes of a compared replay.',
    usage: `replay verdict --story <S-01234> --verdict ${REPLAY_VERDICTS.join('|')} [--notes "..."]`,
    run: (ctx) => judgeReplay(ctx.workspace, { projectId: ctx.project().projectId, replayId: replayOf(ctx), verdict: ctx.need('verdict'), notes: ctx.flags.notes, dryRun: ctx.dryRun }),
  },
  'replay report': {
    summary: 'Every compared replay, and what they add up to.',
    run: (ctx) => replayReport(ctx.workspace, ctx.project().projectId),
  },
  'replay remove': {
    summary: 'Delete a replay\'s folders and state. The results of its comparison stay.',
    usage: 'replay remove --story <S-01234> [--force, when it was never compared]',
    run: (ctx) => {
      const { projectId, manifest, dir } = ctx.project();
      return removeReplay(ctx.workspace, { projectId, manifest, dir, replayId: replayOf(ctx), force: ctx.flags.force === true, dryRun: ctx.dryRun });
    },
  },
};
