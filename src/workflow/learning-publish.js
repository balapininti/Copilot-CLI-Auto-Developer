/**
 * Sharing what was learned.
 *
 * Skill and agent learnings are files in this repository, so until they are
 * committed they exist on one machine only. `publish` puts them on a branch
 * of their own on the remote:
 *
 *   1. fetch, and take in rules other machines have published that this one
 *      does not have (and take out rules they have removed);
 *   2. build a commit that holds the remote branch plus this machine's
 *      learnings, and nothing else that happens to be in the working folder;
 *   3. push that commit to the learnings branch.
 *
 * The commit is built without touching the working folder, the index or the
 * current branch. Nothing is merged: a person opens the pull request from the
 * learnings branch, as with every other change. Project knowledge is not
 * published; it lives outside this repository.
 *
 * A machine that cannot reach the remote loses nothing. Its learnings stay
 * in its files and go out with the next publish that succeeds.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runCommand } from '../core/exec.js';
import { sha256 } from '../core/hash.js';
import {
  parseRules, POINTER_HEADING, pointerFor, readRemoved, recordRemoved, REMOVED_FILE, renderRules, sharedLearningFiles, sharedTarget, wasRemoved, withSharedFile,
} from './skill-learning.js';

const GIT_TIMEOUT_MS = 90_000;

/**
 * @param {string} root
 * @param {string[]} args
 * @param {{ input?: string, env?: Record<string, string> }} [options]
 */
async function git(root, args, options = {}) {
  const result = await runCommand('git', args, {
    cwd: root, input: options.input, timeoutMs: GIT_TIMEOUT_MS, redactOutput: false,
    // Never wait for a person to type a password.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...options.env },
  });
  return { ok: result.exitCode === 0 && !result.timedOut, out: result.stdout.trim(), err: result.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400) };
}

/**
 * @param {string} root
 * @param {string} file absolute
 */
function repoPath(root, file) {
  const relative = path.relative(root, file);
  return relative.startsWith('..') || path.isAbsolute(relative) ? null : relative.split(path.sep).join('/');
}

/**
 * Take in what other machines have published: their rules, and their removals.
 * A remote file is used only if it matches the integrity record published with it.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} root
 * @param {string} base commit
 */
async function takeIn(workspace, root, base) {
  /** @param {string} file absolute */
  const remote = async (file) => {
    const relative = repoPath(root, file);
    if (!relative) return null;
    const shown = await runCommand('git', ['show', `${base}:${relative}`], { cwd: root, timeoutMs: GIT_TIMEOUT_MS, redactOutput: false });
    return shown.exitCode === 0 ? shown.stdout : null;
  };
  /** @param {string | null} text */
  const json = (text) => {
    try {
      const value = text === null ? {} : JSON.parse(text);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  };

  let added = 0;
  let removed = 0;
  const theirRemoved = json(await remote(path.join(workspace.learningsDir, REMOVED_FILE)));
  const records = {
    skill: json(await remote(path.join(workspace.skillsDir, 'learnings-integrity.json'))),
    agent: json(await remote(path.join(workspace.learningsDir, 'agents-integrity.json'))),
  };
  const names = new Set([
    ...Object.keys(records.skill).map((name) => `skill/${name}`), ...Object.keys(records.agent).map((name) => `agent/${name}`),
    ...Object.keys(theirRemoved), ...sharedLearningFiles(workspace).map((entry) => `${entry.scope}/${entry.name}`),
  ]);
  for (const key of [...names].sort()) {
    const [scope, name] = key.split('/');
    if (scope !== 'skill' && scope !== 'agent') continue;
    let target;
    try {
      target = sharedTarget(workspace, scope, name);
    } catch {
      continue; // a skill or agent this copy does not have
    }
    const theirs = await remote(target.file);
    const trusted = theirs !== null && records[scope][name] === sha256(theirs) ? parseRules(theirs).rules : [];
    const goneThere = new Set(Array.isArray(theirRemoved[key]) ? theirRemoved[key].map((/** @type {any} */ entry) => String(entry?.id)) : []);
    if (trusted.length === 0 && goneThere.size === 0) continue;
    await withSharedFile(workspace, scope, name, ({ current, write }) => {
      const mine = parseRules(current);
      const keep = mine.rules.filter((entry) => !goneThere.has(entry.id));
      const have = new Set(keep.map((entry) => entry.id));
      const incoming = trusted.filter((entry) => !have.has(entry.id) && !goneThere.has(entry.id) && !wasRemoved(workspace, target, entry.rule));
      if (incoming.length === 0 && keep.length === mine.rules.length) return;
      const header = mine.header || parseRules(theirs).header;
      write(renderRules(header, [...keep, ...incoming]));
      added += incoming.length;
      removed += mine.rules.length - keep.length;
    });
    recordRemoved(workspace, target, [...goneThere]);
  }
  return { added, removed };
}

/**
 * Publish this machine's skill and agent learnings to the learnings branch.
 * Never throws for a remote that cannot be reached; says what happened instead.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ remote: string, branch: string, dryRun?: boolean }} input
 * @returns {Promise<Record<string, any>>}
 */
export async function publishLearnings(workspace, input) {
  const root = workspace.automationRoot;
  const { remote, branch } = input;
  const top = await git(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok || fs.realpathSync.native(top.out) !== fs.realpathSync.native(root)) return { published: false, reason: 'The automation folder is not a git repository, so there is nowhere to publish to. Learnings stay in their files.' };
  if (!(await git(root, ['remote', 'get-url', remote])).ok) return { published: false, reason: `This repository has no remote named "${remote}". Learnings stay in their files.` };
  const fetched = await git(root, ['fetch', '--quiet', remote]);
  if (!fetched.ok) return { published: false, reason: `Could not reach "${remote}" (${fetched.err || 'no output'}). Learnings stay in their files and go out with the next publish.` };

  const theirs = await git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}^{commit}`]);
  const head = await git(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]);
  const fallback = head.ok ? await git(root, ['rev-parse', '--verify', '--quiet', `${head.out}^{commit}`]) : await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const base = theirs.ok ? theirs.out : fallback.ok ? fallback.out : null;
  if (!base) return { published: false, reason: 'This repository has no commit to build on yet.' };

  const tookIn = theirs.ok && !input.dryRun ? await takeIn(workspace, root, base) : { added: 0, removed: 0 };

  // What goes into the commit: learnings, their integrity records, the record of removed rules,
  // and the one paragraph that tells a skill or agent where its learnings are.
  /** @type {Array<{ path: string, content: string }>} */
  const files = [];
  /** @param {string} file @param {string | null} content */
  const include = (file, content) => {
    const relative = repoPath(root, file);
    if (relative && content !== null) files.push({ path: relative, content });
  };
  /** @param {string} file */
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  for (const { scope, name } of sharedLearningFiles(workspace)) {
    let target;
    try {
      target = sharedTarget(workspace, scope, name);
    } catch {
      continue;
    }
    const content = read(target.file);
    if (content === null) continue;
    include(target.file, content);
    const pointerPath = target.pointerFile ? repoPath(root, target.pointerFile) : null;
    if (target.pointerFile && pointerPath) {
      const shown = await runCommand('git', ['show', `${base}:${pointerPath}`], { cwd: root, timeoutMs: GIT_TIMEOUT_MS, redactOutput: false });
      // Only the pointer is added; other local edits to the file are not published from here.
      if (shown.exitCode === 0 && !shown.stdout.includes(POINTER_HEADING)) include(target.pointerFile, `${shown.stdout.replace(/\s*$/, '\n')}${pointerFor(scope, name)}`);
    }
  }
  include(path.join(workspace.skillsDir, 'learnings-integrity.json'), read(path.join(workspace.skillsDir, 'learnings-integrity.json')));
  include(path.join(workspace.learningsDir, 'agents-integrity.json'), read(path.join(workspace.learningsDir, 'agents-integrity.json')));
  if (Object.keys(readRemoved(workspace)).length > 0) include(path.join(workspace.learningsDir, REMOVED_FILE), read(path.join(workspace.learningsDir, REMOVED_FILE)));
  if (files.length === 0) return { published: false, reason: 'There are no skill or agent learnings to publish yet.', tookIn };

  const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'autodev-learnings-')), 'index');
  const env = { GIT_INDEX_FILE: index };
  try {
    /** @param {string[]} args @param {string} [inputText] */
    const must = async (args, inputText) => {
      const result = await git(root, args, { env, input: inputText });
      if (!result.ok) throw new Error(`git ${args[0]}: ${result.err || 'failed'}`);
      return result.out;
    };
    await must(['read-tree', base]);
    for (const file of files) {
      const blob = await must(['hash-object', '-w', '--no-filters', '--stdin'], file.content);
      await must(['update-index', '--add', '--cacheinfo', `100644,${blob},${file.path}`]);
    }
    const tree = await must(['write-tree']);
    if (tree === (await must(['rev-parse', `${base}^{tree}`]))) return { published: false, upToDate: true, reason: `Everything is already on ${remote}/${branch}.`, branch, tookIn };
    const changed = (await must(['diff-tree', '-r', '--name-only', base, tree])).split('\n').filter(Boolean);
    if (input.dryRun) return { dryRun: true, wouldPush: changed, to: `${remote}/${branch}`, tookIn };
    const commit = await must(['commit-tree', tree, '-p', base, '-m', `Learnings: update ${changed.length} file(s)\n\nSaved by autodev learn. Skill and agent rules only; they name no project.`]);
    const pushed = await git(root, ['push', '--quiet', remote, `${commit}:refs/heads/${branch}`]);
    if (!pushed.ok) return { published: false, reason: `The push to ${remote}/${branch} was refused (${pushed.err || 'no output'}). Learnings stay in their files and go out with the next publish.`, tookIn };
    return { published: true, branch, remote, commit, files: changed, tookIn, next: `The learnings are on the branch ${branch}. A person opens and merges the pull request from it.` };
  } catch (error) {
    return { published: false, reason: `Could not build the commit: ${/** @type {Error} */ (error).message}`, tookIn };
  } finally {
    fs.rmSync(path.dirname(index), { recursive: true, force: true });
  }
}
