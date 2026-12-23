/**
 * Where a repository's code is for a story: the project's one clone, or the
 * story's own folder when the project works in git worktrees.
 */

import { resolveInside } from '../core/state-store.js';

/**
 * @param {string} projectDir
 * @param {Record<string, any>} repo manifest repository entry
 * @param {Record<string, any> | null | undefined} [run] the story's run, when the work is for a story
 */
export function repoPathFor(projectDir, repo, run) {
  return resolveInside(projectDir, run?.repos?.[repo.name]?.worktree ?? repo.localPath);
}

/**
 * The story's own folder for a repository, relative to the project folder.
 * @param {Record<string, any>} repo
 * @param {string} storyId
 */
export function worktreePath(repo, storyId) {
  const parts = String(repo.localPath).split(/[\\/]+/).filter((part) => part && part !== '.');
  return [...parts.slice(0, -1), '.worktrees', storyId, repo.name].join('/');
}
