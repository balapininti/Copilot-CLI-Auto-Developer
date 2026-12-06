/**
 * The code that is actually running in an environment.
 *
 * A problem in dev, val or production is a problem in the version deployed
 * there, which is often not the newest code. Root cause analysis done on the
 * newest code can blame a line that is not running, or miss one that has
 * since been fixed. So: ask Grafana which version is deployed, find that
 * version in the repository, and put it in a folder of its own to read.
 *
 *   projects/<id>/deployed/<repo>/<environment>/   a detached git worktree
 *
 * The worktree is separate from the clone, so a story branch in progress is
 * not disturbed, and it is read-only for agents: a fix is made on a story
 * branch, never in the deployed copy.
 */

import fs from 'node:fs';
import path from 'node:path';

import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { runCommand } from '../core/exec.js';
import { ensureDir } from '../core/state-store.js';
import { projectDir } from '../core/workspace.js';

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const COMMIT = /^[0-9a-f]{7,40}$/i;

/**
 * @param {Record<string, any>} manifest
 */
export function assertConfigured(manifest) {
  if (Object.keys(manifest.deployments?.environments ?? {}).length > 0) return;
  throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, 'This project lists no environments. A person sets deployments.environments in project.yaml.', { details: { field: 'deployments.environments' } });
}

/**
 * An environment as the user said it ("production", "VAL", "prd") to the project's own name for it.
 * @param {Record<string, any>} manifest
 * @param {string} said
 * @returns {{ name: string, label: string, production: boolean }}
 */
export function environmentOf(manifest, said) {
  assertConfigured(manifest);
  const wanted = String(said ?? '').trim().toLowerCase();
  for (const [name, raw] of Object.entries(manifest.deployments.environments)) {
    const entry = typeof raw === 'string' ? { label: raw } : /** @type {any} */ (raw ?? {});
    const names = [name, entry.label ?? name, ...(entry.aliases ?? [])].map((value) => String(value).toLowerCase());
    if (names.includes(wanted)) return { name, label: String(entry.label ?? name), production: entry.production === true };
  }
  throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `"${said}" is not one of this project's environments.`, { details: { environments: Object.keys(manifest.deployments.environments) } });
}

/**
 * A service by its name or an alias, with the repository behind it.
 * @param {Record<string, any>} manifest
 * @param {string} said
 */
export function serviceOf(manifest, said) {
  const wanted = String(said ?? '').trim().toLowerCase();
  const service = (manifest.services ?? []).find((/** @type {any} */ candidate) => [candidate.name, ...(candidate.aliases ?? [])].some((name) => String(name).toLowerCase() === wanted));
  if (!service) {
    throw new AutoDevError(ErrorCodes.PROJECT_SCOPE_VIOLATION, `"${said}" is not one of this project's services.`, { details: { services: (manifest.services ?? []).map((/** @type {any} */ candidate) => candidate.name) } });
  }
  const repo = manifest.repositories.find((/** @type {any} */ candidate) => candidate.name === service.repository);
  if (!repo) throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, `Service "${service.name}" has no repository in project.yaml (services[].repository).`);
  return { service, repo, deployName: String(service.deployName ?? service.name) };
}

/**
 * @param {string[]} args
 * @param {string} cwd
 */
async function git(args, cwd) {
  const result = await runCommand('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return { ok: result.exitCode === 0, out: result.stdout.trim(), err: result.stderr.trim() };
}

/**
 * Find the commit a deployed version was built from.
 * The commit Grafana reports is used when there is one; otherwise the
 * version is looked up as a tag or branch by the project's patterns.
 * @param {string} repoPath
 * @param {{ version: string, commit?: string | null, refPatterns?: string[] }} input
 * @returns {Promise<{ sha: string, ref: string, by: 'commit' | 'tag' | 'branch' }>}
 */
export async function resolveVersion(repoPath, input) {
  if (!VERSION.test(input.version)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `"${input.version}" is not a usable version.`);
  /** @type {string[]} */
  const tried = [];
  if (input.commit) {
    if (!COMMIT.test(input.commit)) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `"${input.commit}" is not a commit id.`);
    tried.push(input.commit);
    const found = await git(['rev-parse', '--verify', '--quiet', `${input.commit}^{commit}`], repoPath);
    if (found.ok) return { sha: found.out, ref: input.commit, by: 'commit' };
  }
  const patterns = input.refPatterns?.length ? input.refPatterns : ['v{version}', '{version}', 'release/{version}'];
  for (const pattern of patterns) {
    const name = pattern.replaceAll('{version}', input.version);
    for (const [prefix, by] of /** @type {Array<[string, 'tag' | 'branch']>} */ ([['refs/tags/', 'tag'], ['refs/remotes/origin/', 'branch']])) {
      tried.push(`${prefix}${name}`);
      const found = await git(['rev-parse', '--verify', '--quiet', `${prefix}${name}^{commit}`], repoPath);
      if (found.ok) return { sha: found.out, ref: name, by };
    }
  }
  // A version that is itself a commit id (a build stamped with the short hash).
  if (COMMIT.test(input.version)) {
    const found = await git(['rev-parse', '--verify', '--quiet', `${input.version}^{commit}`], repoPath);
    if (found.ok) return { sha: found.out, ref: input.version, by: 'commit' };
  }
  throw new AutoDevError(ErrorCodes.NOT_FOUND, `Version ${input.version} was not found in the repository as a commit, tag or branch. Do not analyse the latest code as if it were deployed; tell the user.`, { details: { tried, setting: 'deployments.refPatterns' } });
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @param {string} repoName
 * @param {string} environment
 */
export function deployedPath(workspace, projectId, repoName, environment) {
  return path.join(projectDir(workspace, projectId), 'deployed', repoName, environment);
}

/**
 * Put the deployed version in its own folder, next to the clone and without touching it.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, repoName: string, repoPath: string, environment: string, version: string, commit?: string | null, refPatterns?: string[], compareWith?: string | null, dryRun?: boolean }} input
 */
export async function checkoutDeployed(workspace, input) {
  if (!fs.existsSync(path.join(input.repoPath, '.git'))) {
    throw new AutoDevError(ErrorCodes.NOT_FOUND, `Repository ${input.repoName} is not cloned yet. Run: autodev repo refresh --repo ${input.repoName}`);
  }
  // Tags and branches as they are on the remote now. A failed fetch is reported, not fatal: the version may already be here.
  const fetched = await git(['fetch', '--quiet', '--tags', '--prune', 'origin'], input.repoPath);
  const resolved = await resolveVersion(input.repoPath, input);
  const target = deployedPath(workspace, input.projectId, input.repoName, input.environment);
  if (input.dryRun) return { dryRun: true, wouldCheckOut: resolved, into: target };

  const present = fs.existsSync(path.join(target, '.git'));
  if (present) {
    const moved = await git(['checkout', '--quiet', '--detach', '--force', resolved.sha], target);
    if (!moved.ok) throw new AutoDevError(ErrorCodes.UPSTREAM_ERROR, `Could not move the deployed copy to ${resolved.ref}.`, { details: { stderr: moved.err.slice(-500) } });
    await git(['clean', '-fdq'], target);
  } else {
    ensureDir(path.dirname(target));
    await git(['worktree', 'prune'], input.repoPath);
    const added = await git(['worktree', 'add', '--quiet', '--detach', target, resolved.sha], input.repoPath);
    if (!added.ok) throw new AutoDevError(ErrorCodes.UPSTREAM_ERROR, `Could not create the deployed copy at ${resolved.ref}.`, { details: { stderr: added.err.slice(-500) } });
  }

  const compareWith = input.compareWith ?? 'HEAD';
  const counts = await git(['rev-list', '--left-right', '--count', `${resolved.sha}...${compareWith}`], input.repoPath);
  const [onlyDeployed, newer] = counts.ok ? counts.out.split(/\s+/).map(Number) : [null, null];
  const changed = newer ? await git(['diff', '--name-only', `${resolved.sha}...${compareWith}`], input.repoPath) : { ok: true, out: '' };
  const files = changed.out ? changed.out.split('\n') : [];
  return {
    repository: input.repoName, environment: input.environment, version: input.version, commit: resolved.sha, foundBy: resolved.by, ref: resolved.ref,
    path: target, fetched: fetched.ok,
    comparedWith: compareWith,
    // What the working code has that the deployed version does not: a fix may already be there, or the fault may have come in later.
    latestIsAheadBy: newer, deployedHasCommitsNotInLatest: onlyDeployed,
    filesChangedSince: files.slice(0, 200), filesChangedSinceCount: files.length,
    sameAsLatest: newer === 0 && onlyDeployed === 0,
    how: 'Read the code for this problem in "path": it is what is running. It is read-only; a fix goes on a story branch in the clone. Before proposing a fix, check filesChangedSince: the fault may already be fixed in newer code.',
  };
}
