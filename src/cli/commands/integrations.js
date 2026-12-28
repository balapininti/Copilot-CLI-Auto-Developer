/**
 * Commands that talk to project systems on behalf of the auto-developer
 * workflow: auth, agility, repo, java, db2, test, review, pr, run, browser.
 */

import fs from 'node:fs';
import path from 'node:path';

import * as agility from '../../adapters/agility/client.js';
import * as git from '../../adapters/bitbucket/git.js';
import { openBrowser, runSteps } from '../../adapters/browser/playwright.js';
import * as db2 from '../../adapters/db2/client.js';
import { describeLayout } from '../../adapters/java/detect.js';
import { parseDiff, reviewDiff } from '../../adapters/review/checks.js';
import { runStages } from '../../adapters/testing/runner.js';
import { Actions, enforcePolicy } from '../../core/approvals.js';
import { appendAudit } from '../../core/audit.js';
import { createTransport, SERVICES } from '../../core/auth.js';
import { AutoDevError, ErrorCodes } from '../../core/errors.js';
import { hostOf } from '../../core/http.js';
import { envValue, isMissing } from '../../core/manifest.js';
import { hideIdentifiers, isLabel, labelsKey, valueOfLabel } from '../../core/identifiers.js';
import { redactString, registerSecret } from '../../core/redact.js';
import { runCommand } from '../../core/exec.js';
import { getSecret } from '../../core/secrets.js';
import { sha256 } from '../../core/hash.js';
import { atomicWriteJson, resolveInside, safeId } from '../../core/state-store.js';
import { stateDirFor } from '../../core/workspace.js';
import { checkPlan, confirmPlan, extendPlan, planReviewRequired, planSettings, reviewPlan, showPlan, submitPlan } from '../../workflow/plan.js';
import { CODE_AREAS, normalizeChecklist } from '../../workflow/checklist.js';
import { agreedNotADefect, effectiveCriteria } from '../../workflow/criteria.js';
import { fetchImages, imagesNotSeen, leaveClosed, removeImages, removeOldImages } from '../../workflow/ticket-images.js';
import { repoPathFor, worktreePath } from '../../workflow/repo-path.js';
import { createPullRequest, createPullRequests } from '../../workflow/pull-request.js';
import { addHistory, checkGates, loadRun, recordGate, repoState, updateRun } from '../../workflow/run-store.js';

const MAX_PATCH_CHARS = 200_000;

/**
 * @template T
 * @param {import('../main.js').CommandContext} ctx
 * @param {string} service
 * @param {(transport: import('../../core/auth.js').Transport, project: ReturnType<import('../main.js').CommandContext['project']>) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTransport(ctx, service, fn) {
  const project = ctx.project();
  const transport = await createTransport(service, project.manifest, {
    projectId: project.projectId,
    env: ctx.env,
    logger: ctx.logger,
    browserChannel: ctx.flags.browser,
    interactive: process.stdin.isTTY === true || ctx.env.AUTODEV_INTERACTIVE === '1',
  });
  try {
    return await fn(transport, project);
  } finally {
    await transport.close();
  }
}

/**
 * Resolve --repo to its manifest entry and local path, refusing repositories
 * that are not part of the scoped project.
 * @param {import('../main.js').CommandContext} ctx
 */
export function repoOf(ctx) {
  const project = ctx.project();
  const name = ctx.need('repo');
  const repo = project.manifest.repositories.find((/** @type {any} */ candidate) => candidate.name === name);
  if (!repo) {
    throw new AutoDevError(ErrorCodes.PROJECT_SCOPE_VIOLATION, `Repository "${name}" is not mapped to project "${project.projectId}".`, {
      details: { repositories: project.manifest.repositories.map((/** @type {any} */ candidate) => candidate.name) },
    });
  }
  const run = ctx.flags.story ? loadRun(ctx.workspace, project.projectId, storyOf(ctx)) : null;
  return { ...project, repo, repoPath: repoPathFor(project.dir, repo, run) };
}

/**
 * @param {import('../main.js').CommandContext} ctx
 */
export function storyOf(ctx) {
  return safeId(String(ctx.need('story')).toUpperCase(), 'story id');
}

/**
 * @param {import('../main.js').CommandContext} ctx
 * @param {string} projectId
 * @param {string} storyId
 * @param {string} name
 * @param {unknown} content
 */
function writeEvidence(ctx, projectId, storyId, name, content) {
  const file = path.join(stateDirFor(ctx.workspace, 'evidence', projectId), storyId, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  atomicWriteJson(file, content);
  return file;
}

/**
 * A session works on one project, so a ticket it reads or writes must belong
 * to one of that project's teams. Where the project lists no team names this
 * cannot be checked, and the result says so.
 * @param {Record<string, any>} manifest
 * @param {{ id: string, team: string | null }} story
 * @returns {string} how the check went
 */
export function assertStoryInProject(manifest, story) {
  const teams = (manifest.agility.teamNames ?? []).map((/** @type {string} */ name) => name.toLowerCase());
  if (teams.length === 0) return 'not checked: agility.teamNames is empty in project.yaml';
  if (!story.team || !teams.includes(String(story.team).toLowerCase())) {
    throw new AutoDevError(
      ErrorCodes.PROJECT_SCOPE_VIOLATION,
      `${story.id} belongs to team "${story.team ?? 'none'}", which is not one of this project's teams. It is outside this session's project.`,
      { details: { workitem: story.id, team: story.team ?? null, projectTeams: manifest.agility.teamNames } },
    );
  }
  return 'team matches project';
}

/**
 * Turn labels such as SSN-1 into the numbers they stand for, read from the ticket now and kept in memory only.
 * @param {import('../main.js').CommandContext} ctx
 * @param {string[]} params
 * @returns {Promise<{ params: string[], identifiers: Map<string, string> }>}
 */
export async function resolveLabels(ctx, params) {
  if (!params.some(isLabel)) return { params, identifiers: new Map() };
  const recordedAs = storyOf(ctx);
  return withTransport(ctx, 'agility', async (transport, { projectId, manifest }) => {
    const storyId = loadRun(ctx.workspace, projectId, recordedAs).replay?.of ?? recordedAs;
    const story = await agility.readStory(transport, manifest, storyId, { withSources: true });
    assertStoryInProject(manifest, story);
    if (loadRun(ctx.workspace, projectId, recordedAs).story?.labelsKey !== labelsKey(story)) {
      throw new AutoDevError(ErrorCodes.CONFLICT, `${storyId} was not read yet, or its text has changed since, so a label may now stand for another number. Read it again: autodev agility story ${storyId}`);
    }
    const identifiers = /** @type {Map<string, string>} */ (story.identifiers);
    for (const [label, digits] of identifiers) {
      registerSecret(digits, label);
      registerSecret(valueOfLabel(`${label}:dashed`, identifiers), label);
    }
    return {
      identifiers,
      params: params.map((param) => {
        if (!isLabel(param)) return param;
        const value = valueOfLabel(param, identifiers);
        if (!value) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `${storyId} has no ${param}. Its labels: ${[...identifiers.keys()].join(', ') || 'none'}.`);
        return value;
      }),
    };
  });
}

/** @type {Record<string, import('../main.js').Command>} */
export const integrationCommands = {
  'auth status': {
    summary: 'Show, per service, whether a token is available and what the fallback would be. Never prints secrets.',
    run: async (ctx) => {
      const { manifest } = ctx.project();
      const services = [];
      for (const [name, spec] of Object.entries(SERVICES)) {
        const baseUrl = envValue(spec.baseUrlEnv(manifest), ctx.env);
        const secretName = spec.tokenSecret(manifest);
        const token = await getSecret(secretName, { env: ctx.env });
        services.push({
          service: name,
          baseUrlConfigured: Boolean(baseUrl),
          host: hostOf(baseUrl)[0] ?? null,
          tokenSecret: secretName,
          tokenAvailable: Boolean(token),
          withoutToken: spec.browserFallback(manifest) ? 'signed-in browser session (Edge), interactive SSO if needed' : 'not available: a token is required',
        });
      }
      const database = manifest.database;
      const db2Secret = database.connectionProfile ? db2.connectionSecretName(database.connectionProfile) : null;
      services.push({
        service: 'db2',
        configured: database.engine === 'db2',
        connectionSecret: db2Secret,
        connectionAvailable: db2Secret ? Boolean(await getSecret(db2Secret, { env: ctx.env })) : false,
        withoutToken: 'not applicable: DB2 uses its native authentication only',
      });
      return { services };
    },
  },
  'auth login': {
    summary: 'Open the approved browser so the user can sign in to a service; the session is kept in the project profile.',
    usage: 'auth login --service agility',
    run: (ctx) => {
      const service = ctx.need('service');
      if (!Object.hasOwn(SERVICES, service) || !SERVICES[service].browserFallback(ctx.project().manifest)) {
        throw new AutoDevError(ErrorCodes.UNSUPPORTED, `Browser sign-in is not supported for "${service}". Provide an API token instead (docs/secrets.md).`);
      }
      return withTransport(ctx, service, async (transport) => ({ service, signedIn: true, mode: transport.mode }));
    },
  },

  'agility verify': {
    summary: 'Read-only proof that Agility is reachable and the account is recognised.',
    run: (ctx) => withTransport(ctx, 'agility', (transport) => agility.verifyAccess(transport)),
  },
  'agility boards': {
    summary: 'List Agility team rooms and teams visible to the account.',
    run: (ctx) => withTransport(ctx, 'agility', (transport) => agility.listBoards(transport)),
  },
  'agility story': {
    summary: 'Read a story or defect: title, description, acceptance criteria, comments, attachments, dependencies, release branch.',
    usage: 'agility story <S-01234>',
    run: (ctx) =>
      withTransport(ctx, 'agility', async (transport, { projectId, manifest }) => {
        if (!ctx.args[0]) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Usage: autodev agility story <S-01234>');
        const story = await agility.readStory(transport, manifest, ctx.args[0]);
        const projectCheck = assertStoryInProject(manifest, story);
        const criteria = effectiveCriteria(loadRun(ctx.workspace, projectId, story.id), story);
        removeOldImages(ctx.workspace, projectId);
        const recorded = await updateRun(ctx.workspace, projectId, story.id, (run) => {
          // Kept so that later steps (planning, plan checks, context bundles) work from the ticket without reading it again.
          run.story = {
            id: story.id, oid: story.oid, title: story.title, url: story.url, status: story.status ?? null,
            releaseBranch: story.releaseBranch, releaseBranchSource: story.releaseBranchSource, dependencies: story.dependencies, fetchedAt: story.fetchedAt,
            acceptanceCriteria: criteria.acceptanceCriteria ? String(criteria.acceptanceCriteria).slice(0, 12_000) : null,
            acceptanceCriteriaSource: criteria.source,
            description: story.description ? String(story.description).slice(0, 12_000) : null,
            images: story.images, imagesKey: story.imagesKey, labelsKey: labelsKey(story),
          };
          addHistory(run, 'story-read', { via: story.fetchedVia });
          return run;
        });
        /** @type {string[]} */
        const gaps = [];
        if (!story.releaseBranch) gaps.push(`Release branch: ${story.releaseBranchSource}. Ask the user which release branch to use.`);
        if (agreedNotADefect(recorded)) gaps.push('The user agreed earlier that this is the intended behaviour. No code is changed for it unless they say otherwise.');
        else if (!criteria.acceptanceCriteria) gaps.push(`Acceptance criteria: ${story.acceptanceCriteriaSource === 'not configured' ? 'the field is not configured in project.yaml, and the description has no section for them' : 'empty on the story'}. Work them out from the ticket and the code and have the user approve them: autodev story criteria (skill agility).`);
        if (criteria.note) gaps.push(criteria.note);
        const unseen = imagesNotSeen(recorded);
        if (unseen.length > 0) gaps.push(`Pictures in the ticket that have not been looked at: ${unseen.join('; ')}. [image-1] in the text marks where one stands. Open them with: autodev agility images ${story.id}`);
        if (story.maskedNumbers.length > 0) gaps.push(`Social Security numbers are shown as labels (${story.maskedNumbers.map((label) => `[${label}]`).join(', ')}). To look one up: autodev db2 query --story ${story.id} --sql "… = ?" --param ${story.maskedNumbers[0]}`);
        if (story.acceptanceCriteriaSource === 'section of the description') gaps.push('Acceptance criteria: taken from a section of the description, up to the next heading. Compare them with the description; if criteria are missing or these are not criteria, ask the user to correct the ticket.');
        if (projectCheck.startsWith('not checked')) gaps.push(`Project membership ${projectCheck}, so it could not be confirmed that this ticket belongs to the session's project.`);
        return { ...story, acceptanceCriteria: criteria.acceptanceCriteria, ...(criteria.source === 'approved' ? { acceptanceCriteriaSource: 'worked out here and approved by the user; the ticket has none' } : {}), projectCheck, gaps };
      }),
  },
  'agility images': {
    summary: 'Download the pictures in a ticket so that they can be looked at, once the user allows it (viewTicketImages policy). Or record why they are left closed, or delete the copies.',
    usage: 'agility images <D-01234> [--approval <id>] | --reason "why they are not opened" | --delete',
    run: async (ctx) => {
      const { projectId, manifest } = ctx.project();
      if (!ctx.args[0]) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Usage: autodev agility images <D-01234>');
      const storyId = agility.parseWorkitemId(ctx.args[0]).id;
      const given = { projectId, storyId, dryRun: ctx.dryRun };
      if (ctx.flags.delete) return removeImages(ctx.workspace, given);
      if (ctx.flags.reason) return leaveClosed(ctx.workspace, { ...given, reason: String(ctx.flags.reason) });
      return withTransport(ctx, 'agility', async (transport) => {
        const story = await agility.readStory(transport, manifest, storyId, { withSources: true });
        assertStoryInProject(manifest, story);
        return fetchImages(ctx.workspace, { ...given, story, transport, policy: manifest.policies.viewTicketImages, approvalId: ctx.flags.approval });
      });
    },
  },
  'agility comment': {
    summary: 'Add a comment to a story or defect (follows the updateTicket policy).',
    usage: 'agility comment <S-01234> --text "..." [--approval <id>]',
    run: (ctx) =>
      withTransport(ctx, 'agility', async (transport, { projectId, manifest }) => {
        if (!ctx.args[0]) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Usage: autodev agility comment <S-01234> --text "..."');
        const text = redactString(ctx.need('text'), { pii: true });
        const story = await agility.readStory(transport, manifest, ctx.args[0]);
        assertStoryInProject(manifest, story);
        const payload = { workitem: story.id, oid: story.oid, text };
        const gate = await enforcePolicy(ctx.workspace, {
          projectId, action: Actions.UPDATE_TICKET, policy: manifest.policies.updateTicket,
          summary: `Comment on ${story.id}`, payload, approvalId: ctx.flags.approval, dryRun: ctx.dryRun,
        });
        if (!gate.proceed) return { dryRun: true, wouldComment: payload };
        const result = await agility.addComment(transport, story.oid, text);
        await appendAudit(ctx.workspace, projectId, { action: 'agility.comment.added', outcome: 'success', details: { workitem: story.id, approvalId: gate.approvalId } });
        return { ...result, workitem: story.id };
      }),
  },
  'agility status': {
    summary: 'Set the status of a story or defect (follows the updateTicket policy).',
    usage: 'agility status <S-01234> --status "In Progress" [--approval <id>]',
    run: (ctx) =>
      withTransport(ctx, 'agility', async (transport, { projectId, manifest }) => {
        if (!ctx.args[0]) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Usage: autodev agility status <S-01234> --status "<name>"');
        const statusName = ctx.need('status');
        const story = await agility.readStory(transport, manifest, ctx.args[0]);
        assertStoryInProject(manifest, story);
        const payload = { workitem: story.id, oid: story.oid, status: statusName };
        const gate = await enforcePolicy(ctx.workspace, {
          projectId, action: Actions.UPDATE_TICKET, policy: manifest.policies.updateTicket,
          summary: `Set ${story.id} to "${statusName}"`, payload, approvalId: ctx.flags.approval, dryRun: ctx.dryRun,
        });
        if (!gate.proceed) return { dryRun: true, wouldSet: payload };
        const result = await agility.setStatus(transport, story.oid, statusName);
        await appendAudit(ctx.workspace, projectId, { action: 'agility.status.set', outcome: 'success', details: { workitem: story.id, status: statusName, approvalId: gate.approvalId } });
        return { ...result, workitem: story.id };
      }),
  },

  'repo status': {
    summary: 'State of a repository clone: branch, uncommitted changes, remote.',
    usage: 'repo status --repo <name>',
    run: async (ctx) => {
      const { repo, repoPath } = repoOf(ctx);
      return { repository: repo.name, path: repoPath, ...(await git.inspectRepo(repoPath)) };
    },
  },
  'repo refresh': {
    summary: 'Get the latest code: fetch every repository of the project (or one), and move a clean branch forward when that is a plain fast-forward. Never touches uncommitted changes, local commits or a story branch.',
    usage: 'repo refresh [--repo <name>]',
    run: async (ctx) => {
      const project = ctx.project();
      const wanted = ctx.flags.repo ? [repoOf(ctx).repo] : project.manifest.repositories;
      const repositories = [];
      for (const repo of wanted) {
        const repoPath = resolveInside(project.dir, repo.localPath);
        try {
          repositories.push(await git.refreshClone({ repoPath, url: git.approvedRepoUrl(project.manifest, repo, ctx.env), name: repo.name, dryRun: ctx.dryRun }));
        } catch (error) {
          const failure = /** @type {any} */ (error);
          repositories.push({ repository: repo.name, fetched: false, updated: false, upToDate: false, error: failure.code ?? 'INTERNAL', note: `${failure.message} What you read here may be behind.` });
        }
      }
      const behind = repositories.filter((entry) => entry.upToDate === false).map((entry) => entry.repository);
      return {
        repositories, allUpToDate: behind.length === 0 && !ctx.dryRun,
        next: behind.length > 0 ? `Not up to date: ${behind.join(', ')}. Say so in your report; do not present what you read there as the latest code.` : 'Every repository is at the latest code its branch has on the remote.',
      };
    },
  },
  'repo prepare': {
    summary: 'Clone or reuse the repository, verify the story release branch and create the story feature branch.',
    usage: 'repo prepare --story <S-01234> --repo <name> [--release-branch <branch named by the user>]',
    run: async (ctx) => {
      const { projectId, manifest, dir, repo } = repoOf(ctx);
      const repoPath = resolveInside(dir, repo.localPath); // the project's clone; a story's own folder is handled below
      const storyId = storyOf(ctx);
      const run = loadRun(ctx.workspace, projectId, storyId);
      if (!run.story) {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, `Story ${storyId} has not been read in this workspace yet. Run: autodev agility story ${storyId}`);
      }
      if (run.replay) return backToReplay(ctx, { run, dir, repo, storyId });
      const url = git.approvedRepoUrl(manifest, repo, ctx.env);
      const clone = await git.ensureClone({ repoPath, url, name: repo.name, dryRun: ctx.dryRun });
      const named = ctx.flags['release-branch'];
      if (named && run.story.releaseBranch && named !== run.story.releaseBranch) {
        throw new AutoDevError(
          ErrorCodes.POLICY_PROHIBITED,
          `Story ${storyId} names release branch "${run.story.releaseBranch}"; --release-branch cannot replace it with "${named}". If the story is wrong, it is corrected in Agility.`,
        );
      }
      const base = named && !run.story.releaseBranch
        ? { branch: git.assertBranchName(named, 'release branch'), source: 'named by the user on the command line (the story names none)' }
        : git.resolveBaseBranch(repo, run.story);
      if (ctx.dryRun && clone.action === 'would-clone') {
        return { dryRun: true, clone, baseBranch: base, note: 'The release branch can be verified only after cloning.' };
      }
      const baseSha = await git.verifyReleaseBranch(repoPath, base.branch);

      const existing = run.repos[repo.name];
      // A story started in the shared clone stays there; the setting applies to stories started after it.
      if (existing?.worktree || existing?.ownFolder || (manifest.branching.worktrees && !existing?.featureBranch)) {
        return prepareWorktree(ctx, { projectId, manifest, dir, repo, storyId, run, clone, base, baseSha });
      }
      const state = await git.inspectRepo(repoPath);
      if (existing?.featureBranch && existing.baseBranch === base.branch && state.currentBranch === existing.featureBranch) {
        // The clone was fetched above. A story that is picked up again may find the release branch has moved on.
        const behind = await git.behindBase(repoPath, base.branch);
        await takeBack(ctx, projectId, storyId, repo.name);
        return {
          repository: repo.name, clone, baseBranch: base, baseSha, featureBranch: existing.featureBranch, created: false, releaseBranchMovedBy: behind,
          note: behind ? `Already on the story branch. The release branch has ${behind} commit(s) this branch does not have: tell the user, and check that the plan still holds against them before going on.` : 'Already on the story branch, which has everything on the release branch.',
        };
      }
      // One clone serves every story of the project. Another story's unfinished work in it is not switched away from.
      const holder = otherStoryOn(ctx.workspace, projectId, storyId, repo.name, state.currentBranch);
      if (holder && !ctx.flags.force) {
        throw new AutoDevError(ErrorCodes.CONFLICT, `"${repo.name}" is on the branch of ${holder}, which has no pull request yet. Finish or hand off that story first, so that two stories' changes are not mixed. A person who knows it is safe can repeat the command with --force.`, { details: { repository: repo.name, heldBy: holder, branch: state.currentBranch } });
      }
      if (existing?.featureBranch && existing.baseBranch === base.branch && !ctx.flags['new-branch'] && !ctx.dryRun) {
        // The story was worked on before and the clone has since moved elsewhere: go back, and keep what is recorded.
        if (await git.switchToExistingBranch({ repoPath, name: repo.name, branch: existing.featureBranch })) {
          const behind = await git.behindBase(repoPath, base.branch);
          await updateRun(ctx.workspace, projectId, storyId, (current) => {
            repoState(current, repo.name).released = false;
            addHistory(current, 'branch-resumed', { repo: repo.name, branch: existing.featureBranch });
          });
          return {
            repository: repo.name, clone, baseBranch: base, baseSha, featureBranch: existing.featureBranch, created: false, resumed: true, releaseBranchMovedBy: behind,
            note: `Back on the story branch, with its commits and recorded checks.${behind ? ` The release branch has ${behind} commit(s) this branch does not have: tell the user, and check that the plan still holds.` : ''}`,
          };
        }
      }
      const branch = await git.createFeatureBranch({
        repoPath, name: repo.name, baseBranch: base.branch, storyId, title: run.story.title ?? '',
        pattern: manifest.branching.featurePattern, protectedBranches: manifest.branching.protected, dryRun: ctx.dryRun,
      });
      if (!ctx.dryRun) {
        await updateRun(ctx.workspace, projectId, storyId, (current) => {
          const repoRun = repoState(current, repo.name);
          repoRun.baseBranch = base.branch;
          repoRun.baseBranchSource = base.source;
          repoRun.featureBranch = branch.branch;
          repoRun.gates = {};
          repoRun.released = false;
          addHistory(current, 'branch-created', { repo: repo.name, branch: branch.branch, base: base.branch });
        });
        await appendAudit(ctx.workspace, projectId, { action: 'repo.branch.created', outcome: 'success', details: { storyId, repository: repo.name, branch: branch.branch, base: base.branch } });
      }
      return { repository: repo.name, clone, baseBranch: base, baseSha, featureBranch: branch.branch, created: branch.created, dryRun: ctx.dryRun };
    },
  },
  'repo release': {
    summary: 'Record that a prepared repository needs no change for this story after all, so the story can finish without it.',
    usage: 'repo release --story <S-01234> --repo <name> --reason "..."',
    run: async (ctx) => {
      const { projectId, repo, repoPath } = repoOf(ctx);
      const storyId = storyOf(ctx);
      const reason = redactString(String(ctx.need('reason')), { pii: true }).slice(0, 500);
      const run = loadRun(ctx.workspace, projectId, storyId);
      const state = run.repos[repo.name];
      if (!state?.featureBranch) throw new AutoDevError(ErrorCodes.NOT_FOUND, `"${repo.name}" was not prepared for ${storyId}.`);
      if (state.pr) throw new AutoDevError(ErrorCodes.CONFLICT, `"${repo.name}" already has a pull request for ${storyId}.`);
      const live = await git.inspectRepo(repoPath);
      if (live.isRepo && live.currentBranch === state.featureBranch) {
        const diff = live.dirty ? null : await git.diffAgainstBase(repoPath, state.baseBranch).catch(() => null);
        if (live.dirty || (diff && diff.totals.files > 0)) {
          throw new AutoDevError(ErrorCodes.CONFLICT, `"${repo.name}" has changes for ${storyId}. A repository is released only when nothing was changed in it; undo the change yourself first if it is not wanted.`);
        }
      }
      if (ctx.dryRun) return { dryRun: true, repository: repo.name };
      await updateRun(ctx.workspace, projectId, storyId, (current) => {
        repoState(current, repo.name).released = true;
        addHistory(current, 'repo-released', { repo: repo.name, reason });
      });
      await appendAudit(ctx.workspace, projectId, { action: 'repo.released', outcome: 'info', details: { storyId, repository: repo.name, reason } });
      return { repository: repo.name, released: true, reason };
    },
  },
  'repo diff': {
    summary: 'Everything that differs from the release branch (committed and uncommitted).',
    usage: 'repo diff --story <S-01234> --repo <name>',
    run: async (ctx) => {
      const { projectId, repo, repoPath } = repoOf(ctx);
      const run = loadRun(ctx.workspace, projectId, storyOf(ctx));
      const base = run.repos[repo.name]?.baseBranch;
      if (!base) throw new AutoDevError(ErrorCodes.GATE_FAILED, 'No release branch recorded for this repository and story. Run: autodev repo prepare');
      const diff = await git.diffAgainstBase(repoPath, base);
      return { ...diff, patch: redactString(diff.patch.slice(0, MAX_PATCH_CHARS)), patchTruncated: diff.patchIncomplete || diff.patch.length > MAX_PATCH_CHARS };
    },
  },
  'repo commit': {
    summary: 'Commit the change on the story branch. Refused until tests and both reviews pass for the current code.',
    usage: 'repo commit --story <S-01234> --repo <name> --message "S-01234: ..."',
    run: async (ctx) => {
      const { projectId, manifest, repo, repoPath } = repoOf(ctx);
      const storyId = storyOf(ctx);
      const run = loadRun(ctx.workspace, projectId, storyId);
      const state = run.repos[repo.name];
      if (!state?.featureBranch) throw new AutoDevError(ErrorCodes.GATE_FAILED, 'No story branch prepared. Run: autodev repo prepare');
      if (run.replay?.comparedAt) throw new AutoDevError(ErrorCodes.CONFLICT, `${storyId} has been compared with what was shipped, so it is closed. A change made now would not be a replay.`);
      const status = await git.inspectRepo(repoPath);
      if (status.currentBranch !== state.featureBranch) {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, `"${repo.name}" is on "${status.currentBranch}", not the story branch "${state.featureBranch}".`);
      }
      const gates = checkGates(run, repo.name, await git.worktreeTreeId(repoPath));
      const blockers = [...(planReviewRequired(manifest) ? checkPlan(run, planSettings(manifest)).blockers : []), ...gates.blockers];
      if (blockers.length > 0) {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, 'Commit refused: required checks have not passed for the current code.', { details: { blockers } });
      }
      const result = await git.commitAll({
        repoPath, name: repo.name, message: ctx.need('message'), storyId, protectedBranches: manifest.branching.protected, dryRun: ctx.dryRun,
      });
      if (result.committed) {
        await updateRun(ctx.workspace, projectId, storyId, (current) => addHistory(current, 'committed', { repo: repo.name, sha: result.headSha }));
        await appendAudit(ctx.workspace, projectId, { action: 'repo.commit', outcome: 'success', details: { storyId, repository: repo.name, sha: result.headSha } });
      }
      return result;
    },
  },

  'java detect': {
    summary: 'Detect build tool, Java and Spring Boot versions, modules and source layout of a repository.',
    usage: 'java detect --repo <name>',
    run: (ctx) => {
      const { repo, repoPath } = repoOf(ctx);
      if (!fs.existsSync(repoPath)) throw new AutoDevError(ErrorCodes.NOT_FOUND, `No clone of "${repo.name}" exists. Run: autodev repo prepare`);
      return { repository: repo.name, ...describeLayout(repoPath) };
    },
  },

  'db2 tables': {
    summary: 'List tables in one of the project\'s DB2 schemas (read-only).',
    usage: 'db2 tables --schema <SCHEMA>',
    run: (ctx) => db2.listTables(ctx.project().manifest, ctx.need('schema'), { env: ctx.env }),
  },
  'db2 describe': {
    summary: 'Describe the columns of a table (read-only). Use this instead of assuming column names.',
    usage: 'db2 describe --schema <SCHEMA> --table <TABLE>',
    run: (ctx) => db2.describeTable(ctx.project().manifest, ctx.need('schema'), ctx.need('table'), { env: ctx.env }),
  },
  'db2 query': {
    summary: 'Run one guarded, parameterised SELECT against the project\'s schemas, with row and time limits.',
    usage: 'db2 query --sql "SELECT ... WHERE ID = ?" --param 42 [--max-rows 50] [--story <D-01234>, when a --param is a label such as SSN-1]',
    run: async (ctx) => {
      const { projectId, manifest } = ctx.project();
      const sql = ctx.need('sql');
      const { params, identifiers } = await resolveLabels(ctx, ctx.flags.param ?? []);
      const result = await db2.runSelect(
        manifest,
        { sql, params, maxRows: ctx.flags['max-rows'] ? Number(ctx.flags['max-rows']) : undefined },
        { env: ctx.env },
      );
      await appendAudit(ctx.workspace, projectId, { action: 'db2.select', outcome: 'success', details: { schemas: result.schemas, rowCount: result.rowCount, ...(ctx.flags.story ? { storyId: storyOf(ctx) } : {}) } });
      return { ...result, rows: hideIdentifiers(result.rows, identifiers) };
    },
  },

  'test run': {
    summary: 'Run build and test stages for a repository and record the result as the tests gate.',
    usage: 'test run --story <S-01234> --repo <name> [--stage compile --stage unit ...]',
    run: async (ctx) => {
      const { projectId, manifest, repo, repoPath } = repoOf(ctx);
      const storyId = storyOf(ctx);
      const formatted = await formatCode(repo, repoPath);
      const treeBefore = await git.worktreeTreeId(repoPath);
      const result = await runStages({
        repoPath, repo, stages: ctx.flags.stage, required: manifest.tests.required, timeoutMinutes: manifest.tests.timeoutMinutes,
      });
      const treeId = await git.worktreeTreeId(repoPath);
      if (treeId !== treeBefore) {
        // Source files changed while the stages ran, so it is not known which code they tested.
        result.passed = false;
        result.blockers.push({ stage: 'all', status: 'invalid', reason: 'Files changed while the tests were running (or the build writes into tracked or unignored paths). Run again without editing; add build output to .gitignore.' });
      }
      const evidenceFile = writeEvidence(ctx, projectId, storyId, `${repo.name}-tests`, { storyId, treeId, ...result });
      await recordGate(ctx.workspace, {
        projectId, storyId, repo: repo.name, gate: 'tests', treeId, passed: result.passed,
        summary: { stages: result.results.map((stage) => ({ stage: stage.stage, status: stage.status, junit: stage.junit ?? null })), evidenceFile },
      });
      await appendAudit(ctx.workspace, projectId, { action: 'gate.tests', outcome: result.passed ? 'success' : 'failure', details: { storyId, repository: repo.name, treeId, blockers: result.blockers } });
      return { ...result, ...(formatted ? { formatted } : {}), treeId, evidenceFile };
    },
  },

  'plan submit': {
    summary: 'Record the implementation plan for a story. Replaces any earlier plan and makes its evaluation stale.',
    usage: 'plan submit --story <S-01234> --file <plan.md>',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      let text;
      try {
        text = fs.readFileSync(path.resolve(ctx.need('file')), 'utf8');
      } catch (error) {
        throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Could not read the plan file: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
      }
      return submitPlan(ctx.workspace, { projectId, storyId: storyOf(ctx), text, dryRun: ctx.dryRun, settings: planSettings(manifest), repositories: manifest.repositories.map((/** @type {any} */ repo) => repo.name) });
    },
  },
  'plan show': {
    summary: 'Show the current plan for a story, its evaluation and whether implementation may proceed.',
    usage: 'plan show --story <S-01234>',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      return showPlan(ctx.workspace, projectId, storyOf(ctx), planSettings(manifest));
    },
  },
  'plan confirm': {
    summary: 'Ask the user to confirm the evaluated plan, with the P2 findings they would be accepting. Needed before any commit unless the project sets confirmPlan to allowed.',
    usage: 'plan confirm --story <S-01234> [--approval <id>]',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      return confirmPlan(ctx.workspace, { projectId, storyId: storyOf(ctx), manifest, approvalId: ctx.flags.approval, dryRun: ctx.dryRun });
    },
  },
  'plan extend': {
    summary: 'Ask the user for more evaluation rounds for a plan that reached the project\'s limit.',
    usage: 'plan extend --story <S-01234> [--approval <id>]',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      return extendPlan(ctx.workspace, { projectId, storyId: storyOf(ctx), manifest, approvalId: ctx.flags.approval, dryRun: ctx.dryRun });
    },
  },
  'plan review': {
    summary: 'Record one independent evaluation of the current plan: a verdict and findings prioritised P0 to P4. A plan is ready after planning.readyPasses sign-offs in a row.',
    usage: 'plan review --story <S-01234> --plan-hash <hash from plan show> --verdict ready|not-ready --reviewer <who> --findings <review.json: { areas, findings }> [--not-verified "..."]',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      let findings;
      try {
        findings = JSON.parse(fs.readFileSync(path.resolve(ctx.need('findings')), 'utf8'));
      } catch (error) {
        throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Could not read the findings file as JSON: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
      }
      // The file is either a list of findings, or { "areas": { … }, "findings": [ … ] }.
      const structured = findings && typeof findings === 'object' && !Array.isArray(findings);
      return reviewPlan(ctx.workspace, {
        projectId, storyId: storyOf(ctx), planHash: ctx.need('plan-hash'), verdict: ctx.need('verdict'), reviewer: ctx.need('reviewer'),
        findings: structured ? findings.findings ?? [] : findings, areas: structured ? findings.areas : undefined,
        checked: ctx.flags.checked ?? null, notVerified: ctx.flags['not-verified'] ?? null, settings: planSettings(manifest),
      });
    },
  },

  'review run': {
    summary: 'Run the automated review checks over the change and record the automated-review gate.',
    usage: 'review run --story <S-01234> --repo <name> [--authorize-schema-change [--approval <id>]]',
    run: async (ctx) => {
      const { projectId, manifest, repo, repoPath } = repoOf(ctx);
      const storyId = storyOf(ctx);
      const run = loadRun(ctx.workspace, projectId, storyId);
      const base = run.repos[repo.name]?.baseBranch;
      if (!base) throw new AutoDevError(ErrorCodes.GATE_FAILED, 'No release branch recorded for this repository and story. Run: autodev repo prepare');
      const diff = await git.diffAgainstBase(repoPath, base);
      const files = parseDiff(diff.patch);
      let schemaChangeAuthorized = false;
      const coverage = { allPaths: diff.files.map((file) => file.path), incomplete: diff.patchIncomplete };
      const schemaFiles = reviewDiff(files, coverage).findings.filter((finding) => finding.rule === 'schema-change').map((finding) => finding.file);
      if (schemaFiles.length > 0 && ctx.flags['authorize-schema-change']) {
        const gate = await enforcePolicy(ctx.workspace, {
          projectId, action: Actions.SCHEMA_CHANGE, policy: manifest.policies.schemaChanges,
          summary: `Allow schema or migration changes in ${repo.name} for ${storyId}`,
          // Bound to what the files say, not to their names: an edit after the approval needs a new one.
          payload: { storyId, repository: repo.name, files: schemaFiles, changes: files.filter((file) => schemaFiles.includes(file.path)).map((file) => ({ file: file.path, sha256: sha256(file.added.map((line) => line.text).join('\n')), addedLines: file.added.slice(0, 200).map((line) => line.text.slice(0, 300)) })) },
          approvalId: ctx.flags.approval, dryRun: ctx.dryRun,
        });
        schemaChangeAuthorized = gate.proceed;
      }
      const review = reviewDiff(files, { ...coverage, schemaChangeAuthorized });
      const treeId = await git.worktreeTreeId(repoPath);
      await recordGate(ctx.workspace, {
        projectId, storyId, repo: repo.name, gate: 'automated-review', treeId, passed: review.passed,
        summary: { counts: review.counts, stats: review.stats },
      });
      await appendAudit(ctx.workspace, projectId, { action: 'gate.automated-review', outcome: review.passed ? 'success' : 'failure', details: { storyId, repository: repo.name, treeId, counts: review.counts } });
      return { repository: repo.name, treeId, ...review };
    },
  },
  'review record': {
    summary: 'Record the independent reviewer\'s verdict for the current code (the independent-review gate).',
    usage: 'review record --story <S-01234> --repo <name> --verdict pass|fail --reviewer <who> --checklist <checklist.json> [--notes "..."]',
    run: async (ctx) => {
      const { projectId, repo, repoPath } = repoOf(ctx);
      const storyId = storyOf(ctx);
      const verdict = ctx.need('verdict');
      if (verdict !== 'pass' && verdict !== 'fail') throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, '--verdict must be pass or fail.');
      const reviewer = ctx.need('reviewer');
      if (/^auto-developer$/i.test(reviewer)) {
        throw new AutoDevError(ErrorCodes.POLICY_PROHIBITED, 'The review must be independent: the auto-developer agent cannot record its own review. Use the code-reviewer agent or a person.');
      }
      const treeId = await git.worktreeTreeId(repoPath);
      const run = loadRun(ctx.workspace, projectId, storyId);
      const automated = run.repos[repo.name]?.gates?.['automated-review'];
      if (!automated || automated.treeId !== treeId) {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, 'Run the automated review for the current code first: autodev review run');
      }
      if (verdict === 'pass' && !automated.passed) {
        throw new AutoDevError(ErrorCodes.GATE_FAILED, 'The automated review has blockers; an independent pass cannot be recorded until they are resolved.');
      }
      const notes = ctx.flags.notes ? redactString(String(ctx.flags.notes), { pii: true }).slice(0, 2000) : null;
      /** @type {unknown} */
      let checklistInput;
      if (ctx.flags.checklist) {
        try {
          checklistInput = JSON.parse(fs.readFileSync(path.resolve(String(ctx.flags.checklist)), 'utf8'));
        } catch (error) {
          throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Could not read the checklist file as JSON: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
        }
      }
      // A pass says, area by area, what was examined; a fail may be recorded as soon as one blocker is found.
      const checklist = normalizeChecklist(checklistInput, CODE_AREAS, { signOff: verdict === 'pass' });
      await recordGate(ctx.workspace, {
        projectId, storyId, repo: repo.name, gate: 'independent-review', treeId, passed: verdict === 'pass', summary: { verdict, reviewer, notes, checklist },
      });
      await appendAudit(ctx.workspace, projectId, { action: 'gate.independent-review', outcome: verdict === 'pass' ? 'success' : 'failure', details: { storyId, repository: repo.name, treeId, reviewer } });
      return { repository: repo.name, treeId, verdict, reviewer };
    },
  },

  'pr create': {
    summary: 'Push the story branch and open a pull request. Gated by tests, reviews and the createPR policy.',
    usage: 'pr create --story <S-01234> (--repo <name> | --all [--file <texts.json: { "<repo>": { "risks", "dependencies", "title" } }>]) [--approval <id>] [--risks "..."] [--dependencies "..."]',
    run: (ctx) => {
      if (ctx.flags.all) {
        if (ctx.flags.repo) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Give --repo for one repository or --all for every one the story changes, not both.');
        const project = ctx.project();
        return createPullRequests(ctx.workspace, {
          projectId: project.projectId, manifest: project.manifest, projectDir: project.dir, storyId: storyOf(ctx), approvalId: ctx.flags.approval, texts: pullRequestTexts(ctx.flags.file),
          dryRun: ctx.dryRun, risks: ctx.flags.risks, dependencies: ctx.flags.dependencies, logger: ctx.logger, env: ctx.env,
        });
      }
      const { projectId, manifest, dir, repo } = repoOf(ctx);
      return createPullRequest(ctx.workspace, {
        projectId, manifest, projectDir: dir, storyId: storyOf(ctx), repoName: repo.name, approvalId: ctx.flags.approval,
        dryRun: ctx.dryRun, risks: ctx.flags.risks, dependencies: ctx.flags.dependencies, title: ctx.flags.title, logger: ctx.logger, env: ctx.env,
      });
    },
  },

  'run show': {
    summary: 'Show the recorded state of a story: branches, gates, pull requests and history.',
    usage: 'run show --story <S-01234>',
    run: async (ctx) => {
      const { projectId, manifest, dir } = ctx.project();
      const run = loadRun(ctx.workspace, projectId, storyOf(ctx));
      /** @type {Record<string, unknown>} */
      const readiness = {};
      for (const name of Object.keys(run.repos)) {
        const repo = manifest.repositories.find((/** @type {any} */ candidate) => candidate.name === name);
        const repoPath = repo ? repoPathFor(dir, repo, run) : null;
        if (!repoPath || !fs.existsSync(repoPath)) continue;
        readiness[name] = checkGates(run, name, await git.worktreeTreeId(repoPath));
      }
      // The plan text is long; `plan show` prints it.
      const plan = run.plan ? { version: run.plan.version, planHash: run.plan.hash, review: run.plan.review, readiness: checkPlan(run, planSettings(manifest)) } : null;
      return { ...run, plan, planReviewRequired: planReviewRequired(manifest), readiness };
    },
  },

  'browser run': {
    summary: 'Run browser steps (navigate, click, fill, inspect, screenshot, assert) in the approved browser.',
    usage: 'browser run --steps steps.json [--browser msedge|chromium] [--headless] [--story <S-01234>]',
    run: async (ctx) => {
      const { projectId, manifest } = ctx.project();
      /** @type {any} */
      let steps;
      try {
        steps = JSON.parse(fs.readFileSync(ctx.need('steps'), 'utf8'));
      } catch (error) {
        throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Could not read the steps file: ${/** @type {Error} */ (error).message}`);
      }
      if (!Array.isArray(steps) || steps.length === 0 || steps.length > 200) {
        throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'The steps file must be a JSON array of 1 to 200 steps.');
      }
      const serviceHosts = Object.values(SERVICES).flatMap((spec) => hostOf(envValue(spec.baseUrlEnv(manifest), ctx.env)));
      // Clicking and typing act with the user's signed-in session. On the
      // ticketing, source-control and telemetry systems that would be a write
      // around the approval gates, so interactive steps are limited to the
      // application under test; those systems are read-only here.
      const interactive = steps.some((/** @type {any} */ step) => ['click', 'fill', 'press'].includes(step?.action));
      const appHosts = (manifest.browser.allowedHosts ?? []).filter((/** @type {string} */ host) => !serviceHosts.includes(host.toLowerCase()));
      if (interactive) {
        for (const step of steps) {
          if (step?.action !== 'goto') continue;
          let host = '';
          try {
            host = new URL(String(step.url)).hostname.toLowerCase();
          } catch {
            // reported as an invalid step when it runs
          }
          if (serviceHosts.includes(host)) {
            throw new AutoDevError(
              ErrorCodes.POLICY_PROHIBITED,
              `Steps that click, type or press keys cannot be run against ${host}. Use the autodev commands for that system, which apply the approval policy; the browser may only read it.`,
            );
          }
        }
      }
      const allowedHosts = interactive ? appHosts : [...new Set([...serviceHosts, ...(manifest.browser.allowedHosts ?? [])])];
      const evidenceDir = path.join(stateDirFor(ctx.workspace, 'evidence', projectId), ctx.flags.story ? storyOf(ctx) : 'browser');
      if (ctx.dryRun) return { dryRun: true, wouldRun: steps.length, interactive, allowedHosts, browser: ctx.flags.browser ?? manifest.browser.preferred };
      const session = await openBrowser({
        manifest, projectId, allowedHosts, exactHosts: true, channel: ctx.flags.browser, headless: ctx.flags.headless === true, env: ctx.env, logger: ctx.logger,
      });
      try {
        return { browser: session.channel, ...(await runSteps(session, steps, { allowedHosts, evidenceDir })) };
      } finally {
        await session.close();
      }
    },
  },

  'service hosts': {
    summary: 'Hosts this project is allowed to reach, by service.',
    run: (ctx) => {
      const { manifest } = ctx.project();
      return {
        services: Object.fromEntries(Object.entries(SERVICES).map(([name, spec]) => [name, hostOf(envValue(spec.baseUrlEnv(manifest), ctx.env))[0] ?? null])),
        repositories: manifest.bitbucket.allowedHosts,
        browser: manifest.browser.allowedHosts,
        notConfigured: Object.entries(SERVICES).filter(([, spec]) => isMissing(spec.baseUrlEnv(manifest))).map(([name]) => name),
      };
    },
  },
};

/**
 * Risks, dependencies and title per repository, from a file.
 * @param {string | undefined} file
 * @returns {Record<string, { risks?: string, dependencies?: string, title?: string }>}
 */
function pullRequestTexts(file) {
  if (!file) return {};
  /** @type {any} */
  let given;
  try {
    given = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (error) {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Could not read the file as JSON: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
  }
  const valid = given && typeof given === 'object' && !Array.isArray(given) && Object.values(given).every((texts) => texts && typeof texts === 'object'
    && Object.entries(texts).every(([key, value]) => ['risks', 'dependencies', 'title'].includes(key) && typeof value === 'string'));
  if (!valid) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'The file is { "<repository>": { "risks": "…", "dependencies": "…", "title": "…" } }, each of the three optional.');
  return given;
}

/**
 * The story, other than this one, whose unfinished work the clone currently holds.
 * @param {import('../../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @param {string} storyId
 * @param {string} repoName
 * @param {string | null | undefined} currentBranch
 * @returns {string | null}
 */
function otherStoryOn(workspace, projectId, storyId, repoName, currentBranch) {
  if (!currentBranch) return null;
  const dir = stateDirFor(workspace, 'runs', projectId);
  if (!fs.existsSync(dir)) return null;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const other = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const state = other?.repos?.[repoName];
      if (other?.storyId && other.storyId !== storyId && state?.featureBranch === currentBranch && !state.pr && !state.released) return String(other.storyId);
    } catch {
      // An unreadable run file holds nothing.
    }
  }
  return null;
}

/**
 * A replay's repository is made by "replay start". Here it is only put back on its branch.
 * @param {import('../main.js').CommandContext} ctx
 * @param {{ run: Record<string, any>, dir: string, repo: Record<string, any>, storyId: string }} given
 */
async function backToReplay(ctx, { run, dir, repo, storyId }) {
  const state = run.repos[repo.name];
  const folder = repoPathFor(dir, repo, run);
  if (!state || !(await git.inspectRepo(folder)).isRepo) throw new AutoDevError(ErrorCodes.GATE_FAILED, `${storyId} is a replay. Its repositories are prepared with: autodev replay start --story ${run.replay.of} --repo ${repo.name}`);
  if (!ctx.dryRun) await git.switchToExistingBranch({ repoPath: folder, name: repo.name, branch: state.featureBranch });
  return { repository: repo.name, folder, featureBranch: state.featureBranch, created: false, dryRun: ctx.dryRun };
}

/**
 * Prepare a repository for a story in a folder of the story's own.
 * @param {import('../main.js').CommandContext} ctx
 * @param {{ projectId: string, manifest: Record<string, any>, dir: string, repo: Record<string, any>, storyId: string, run: Record<string, any>, clone: Record<string, any>, base: { branch: string, source: string }, baseSha: string }} given
 */
async function prepareWorktree(ctx, given) {
  const { projectId, manifest, dir, repo, storyId, run, base } = given;
  const existing = run.repos[repo.name];
  const relative = existing?.worktree ?? worktreePath(repo, storyId);
  const folder = resolveInside(dir, relative);
  const result = { repository: repo.name, clone: given.clone, baseBranch: base, baseSha: given.baseSha, folder };
  if (existing?.featureBranch && existing.baseBranch !== base.branch) {
    throw new AutoDevError(ErrorCodes.CONFLICT, `"${repo.name}" was prepared for ${storyId} from "${existing.baseBranch}", and the story now names "${base.branch}". A person decides what happens to the work done so far.`, { details: { folder } });
  }
  const live = existing?.featureBranch ? await git.inspectRepo(folder) : { isRepo: false };
  if (live.isRepo) {
    if (live.currentBranch !== existing.featureBranch && !ctx.dryRun && !(await git.switchToExistingBranch({ repoPath: folder, name: repo.name, branch: existing.featureBranch }))) {
      throw new AutoDevError(ErrorCodes.CONFLICT, `The story branch "${existing.featureBranch}" no longer exists in "${repo.name}". A person decides what happens to the story's folder.`, { details: { folder } });
    }
    await takeBack(ctx, projectId, storyId, repo.name);
    const behind = await git.behindBase(folder, base.branch);
    return { ...result, featureBranch: existing.featureBranch, created: false, releaseBranchMovedBy: behind, note: behind ? `The release branch has ${behind} commit(s) this branch does not have: tell the user, and check that the plan still holds against them before going on.` : 'The story\'s folder is ready, with everything on the release branch.' };
  }
  const made = await git.createWorktree({
    mainPath: resolveInside(dir, repo.localPath), folder, name: repo.name, baseBranch: base.branch, storyId, title: run.story.title ?? '',
    pattern: manifest.branching.featurePattern, protectedBranches: manifest.branching.protected, branch: existing?.featureBranch ?? null, dryRun: ctx.dryRun,
  });
  if (!ctx.dryRun) {
    await updateRun(ctx.workspace, projectId, storyId, (current) => {
      const state = repoState(current, repo.name);
      state.worktree = relative;
      state.featureBranch = made.branch;
      state.released = false;
      if (made.created) Object.assign(state, { baseBranch: base.branch, baseBranchSource: base.source, gates: {} });
      addHistory(current, made.created ? 'branch-created' : 'branch-resumed', { repo: repo.name, branch: made.branch, folder: relative });
    });
    await appendAudit(ctx.workspace, projectId, { action: 'repo.branch.created', outcome: 'success', details: { storyId, repository: repo.name, branch: made.branch, base: base.branch, folder: relative } });
  }
  return { ...result, featureBranch: made.branch, created: made.created, dryRun: ctx.dryRun, note: `Work in this folder for ${storyId}: ${folder}. The project's clone is left as it was.` };
}

/**
 * Run the repository's configured formatter, so that the tests and the reviews see formatted code.
 * @param {Record<string, any>} repo
 * @param {string} repoPath
 */
async function formatCode(repo, repoPath) {
  if (!repo.format?.length) return null;
  const files = async () => new Set(((await git.inspectRepo(repoPath)).changes ?? []).map((line) => line.slice(3)));
  const before = await files();
  for (const [command, ...args] of repo.format) {
    const result = await runCommand(command, args, { cwd: repoPath, timeoutMs: 10 * 60_000, maxOutputBytes: 1024 * 1024 });
    if (result.exitCode !== 0) {
      throw new AutoDevError(ErrorCodes.GATE_FAILED, `The formatter failed for "${repo.name}": ${[command, ...args].join(' ')}. No tests were run.`, { details: { outputTail: redactString(`${result.stdout}\n${result.stderr}`.trim().slice(-2000), { pii: true }) } });
    }
  }
  const alsoChanged = [...await files()].filter((file) => !before.has(file));
  return { commands: repo.format.length, alsoChanged: alsoChanged.slice(0, 50), ...(alsoChanged.length > 0 ? { note: 'The formatter also changed files this story had not touched. Tell the user: they would be in the pull request. The formatter should be set to format only changed files.' } : {}) };
}

/**
 * A repository that was released from the story counts again once it is prepared again.
 * @param {import('../main.js').CommandContext} ctx
 * @param {string} projectId @param {string} storyId @param {string} name
 */
async function takeBack(ctx, projectId, storyId, name) {
  if (ctx.dryRun || !loadRun(ctx.workspace, projectId, storyId).repos[name]?.released) return;
  await updateRun(ctx.workspace, projectId, storyId, (current) => {
    repoState(current, name).released = false;
    addHistory(current, 'repo-taken-back', { repo: name });
  });
}
