/**
 * Commands for legacy mainframe source used as reference in modernisation work.
 */

import path from 'node:path';

import { AutoDevError, ErrorCodes } from '../../core/errors.js';
import { runCommand } from '../../core/exec.js';
import { ensureDir } from '../../core/state-store.js';
import { assertEnabled, importInbox, legacyPaths, libraryOf, memberName, openInbox, readIndex, relatedTree } from '../../workflow/legacy.js';

const FETCH_TIMEOUT_MS = 5 * 60_000;

/** @type {Record<string, { summary: string, usage?: string, run: (ctx: import('../main.js').CommandContext) => unknown }>} */
export const legacyCommands = {
  'legacy status': {
    summary: 'Whether this project has legacy mainframe source, which libraries it may be taken from, and how many members are held locally.',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      const entries = Object.values(readIndex(ctx.workspace, projectId));
      /** @type {Record<string, number>} */
      const byType = {};
      for (const entry of entries) byType[entry.type] = (byType[entry.type] ?? 0) + 1;
      return {
        enabled: Boolean(manifest.legacy.enabled), skill: manifest.legacy.skill,
        libraries: manifest.legacy.libraries, canFetchDirectly: Array.isArray(manifest.legacy.fetchCommand),
        held: entries.length, byType, folder: legacyPaths(ctx.workspace, projectId).source,
      };
    },
  },
  'legacy list': {
    summary: 'The legacy members held locally: name, library, type and the file to read.',
    usage: 'legacy list [--filter <part of a member name>] [--library <DATASET>]',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      assertEnabled(manifest);
      const filter = ctx.flags.filter ? String(ctx.flags.filter).toUpperCase() : null;
      const library = ctx.flags.library ? libraryOf(manifest, String(ctx.flags.library)).dataset : null;
      const members = Object.values(readIndex(ctx.workspace, projectId))
        .filter((entry) => (!filter || entry.member.includes(filter)) && (!library || entry.library === library))
        .sort((a, b) => a.member.localeCompare(b.member))
        .map((entry) => ({ member: entry.member, library: entry.library, type: entry.type, lines: entry.lines, path: `legacy/${entry.path}`, savedAt: entry.savedAt, mayContainSecret: entry.mayContainSecret }));
      return { count: members.length, members, root: path.dirname(legacyPaths(ctx.workspace, projectId).root) };
    },
  },
  'legacy inbox': {
    summary: 'Where to put members downloaded from the mainframe, and how to name them. Creates the folders.',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      if (ctx.dryRun) {
        assertEnabled(manifest);
        return { dryRun: true, inbox: legacyPaths(ctx.workspace, projectId).inbox };
      }
      return openInbox(ctx.workspace, projectId, manifest);
    },
  },
  'legacy import': {
    summary: 'Check the downloaded members in the inbox, record what each refers to, and move them into the local store. Says which related members are still missing.',
    usage: 'legacy import [--story <S-01234>]',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      return importInbox(ctx.workspace, { projectId, manifest, source: ctx.flags.story ? String(ctx.flags.story).toUpperCase() : null, dryRun: ctx.dryRun });
    },
  },
  'legacy related': {
    summary: 'A legacy member and everything it leads to (copybooks, called programs, map sets, procedures), as far as the local copy goes: what is held, what is missing, which tables it uses.',
    usage: 'legacy related --name <MEMBER> [--depth 3]',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      return relatedTree(ctx.workspace, { projectId, manifest, member: ctx.need('name'), depth: ctx.flags.depth ? Number(ctx.flags.depth) : 3 });
    },
  },
  'legacy fetch': {
    summary: 'Download one member with the project\'s own fetch program and import it. Only where legacy.fetchCommand is set; otherwise use the terminal skill and the inbox.',
    usage: 'legacy fetch --name <MEMBER> --library <DATASET> [--story <S-01234>]',
    run: async (ctx) => {
      const { projectId, manifest } = ctx.project();
      assertEnabled(manifest);
      const command = manifest.legacy.fetchCommand;
      if (!Array.isArray(command) || command.length === 0) {
        throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, `This project has no legacy.fetchCommand. Download the member with the ${manifest.legacy.skill} skill into the inbox (autodev legacy inbox), then run autodev legacy import.`);
      }
      const member = memberName(ctx.need('name'));
      const library = libraryOf(manifest, ctx.need('library')).dataset;
      const out = path.join(legacyPaths(ctx.workspace, projectId).inbox, library, member);
      if (ctx.dryRun) return { dryRun: true, wouldFetch: `${library}(${member})`, into: out };
      ensureDir(path.dirname(out));
      // An argument array, never a shell line: the member and library were validated above.
      const [program, ...args] = command.map((/** @type {string} */ part) => String(part).replaceAll('{dataset}', library).replaceAll('{member}', member).replaceAll('{out}', out));
      const result = await runCommand(program, args, { timeoutMs: FETCH_TIMEOUT_MS });
      if (result.timedOut || result.exitCode !== 0) {
        throw new AutoDevError(ErrorCodes.UPSTREAM_ERROR, `The fetch program did not download ${library}(${member})${result.timedOut ? ' in time' : ` (exit ${result.exitCode})`}.`, { details: { stderr: result.stderr.slice(-1000) } });
      }
      return importInbox(ctx.workspace, { projectId, manifest, source: ctx.flags.story ? String(ctx.flags.story).toUpperCase() : null });
    },
  },
};
